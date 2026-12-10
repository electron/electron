#!/usr/bin/env node

import * as childProcess from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseArgs } from 'node:util';

import { ELECTRON_DIR, getAbsoluteElectronExec } from './lib/utils.js';

const FIXTURE_MAIN = path.resolve(import.meta.dirname, 'renderer-code-cache-profile', 'main.js');
const DEFAULT_OUT = path.resolve(ELECTRON_DIR, 'build', 'renderer_code_cache_builtins.txt');

const BEGIN_MARKER = 'RENDERER_CODE_CACHE_PROFILE_BEGIN';
const READY_MARKER = 'RENDERER_CODE_CACHE_PROFILE_RENDERER_READY';
const END_MARKER = 'RENDERER_CODE_CACHE_PROFILE_END';
const MAX_STDERR_BYTES = 64 * 1024 * 1024;
const PROFILE_TIMEOUT_MS = 120_000;

const HEADER = [
  '# Node.js built-in module IDs precompiled into the renderer V8 code cache.',
  '#',
  '# Used only by the renderer code-cache flavor (Node-enabled renderers and',
  '# Node-enabled web workers). Sandboxed renderers have no Node environment,',
  '# and browser/utility/ELECTRON_RUN_AS_NODE processes on snapshot builds use',
  '# the embedded Node startup snapshot instead.',
  '#',
  '# Omitting a built-in from this list only costs first-use compile time in a',
  '# Node-enabled renderer (no correctness impact). Listing a non-existent or',
  '# duplicate ID fails the build so renames/removals in Node updates are caught.',
  '#',
  '# Regenerate with:',
  '#   node script/generate-renderer-code-cache-profile.mjs --electron <path/to/electron>',
  ''
].join('\n');

function usage() {
  console.error(
    'Usage: node script/generate-renderer-code-cache-profile.mjs [--electron <path>] [--out <path>] [--check]'
  );
}

function isCacheableNodeBuiltin(id) {
  return !id.startsWith('internal/electron/js2c/') && !id.startsWith('internal/deps/');
}

function asciiCompare(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function parseProfileStderr(stderr) {
  const startupIds = new Set();
  const workloadIds = new Set();
  let phase = 'before';

  for (const rawLine of stderr.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === BEGIN_MARKER && phase === 'before') {
      phase = 'startup';
      continue;
    }
    if (line === READY_MARKER && phase === 'startup') {
      phase = 'workload';
      continue;
    }
    if (line === END_MARKER && phase === 'workload') {
      phase = 'after';
      break;
    }
    if (phase !== 'startup' && phase !== 'workload') continue;

    const match = /^Compiling (\S+) (?:with|without) code cache\b/.exec(line);
    if (!match) continue;
    const id = match[1];
    if (!isCacheableNodeBuiltin(id)) continue;
    if (phase === 'startup') {
      startupIds.add(id);
    } else {
      workloadIds.add(id);
    }
  }

  return { startupIds, workloadIds, completed: phase === 'after' };
}

const STRIPPED_ENV_VARS = new Set([
  'ELECTRON_NO_ASAR',
  'ELECTRON_RUN_AS_NODE',
  'NODE_DEBUG',
  'NODE_EXTRA_CA_CERTS',
  'NODE_OPTIONS',
  'NODE_USE_ENV_PROXY',
  'NODE_V8_COVERAGE'
]);

async function spawnHeadless(electronPath) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'electron-cc-profile-'));
  let child;
  let groupKilled = false;
  let cleanExit = false;
  try {
    const stdoutFd = fs.openSync(path.join(tmpDir, 'stdout.txt'), 'w');
    const env = { ...process.env };
    for (const key of Object.keys(env)) {
      if (STRIPPED_ENV_VARS.has(key.toUpperCase())) {
        delete env[key];
      }
    }
    env.NODE_DEBUG_NATIVE = 'CODE_CACHE';

    const electronArgs = [`--user-data-dir=${path.join(tmpDir, 'user-data')}`, FIXTURE_MAIN];
    if (process.platform === 'linux') {
      electronArgs.unshift('--no-sandbox');
    }

    let cmd = electronPath;
    let args = electronArgs;

    // On Linux without an active X11 display, run under xvfb-run so the fixture
    // works headlessly without a display server.
    if (process.platform === 'linux' && !env.DISPLAY) {
      delete env.WAYLAND_DISPLAY;
      delete env.WAYLAND_SOCKET;
      env.XDG_SESSION_TYPE = 'x11';
      env.TMPDIR = tmpDir;
      cmd = 'xvfb-run';
      args = ['-a', '-s', '-screen 0 1280x1024x24 -noreset', electronPath, ...electronArgs];
    }

    // Redirect stdout to a temporary file so Node exercises its FILE-backed
    // stdio path (internal/fs/sync_write_stream) regardless of the caller's
    // terminal or CI log setup, while stderr stays piped for CODE_CACHE output.
    // Spawn in a dedicated process group so timeout/signal cleanup reaps Xvfb
    // and all Electron child processes together instead of orphaning them.
    try {
      child = childProcess.spawn(cmd, args, {
        detached: true,
        env,
        stdio: ['ignore', stdoutFd, 'pipe']
      });
    } finally {
      fs.closeSync(stdoutFd);
    }

    let destroyTimer = null;
    const killGroup = () => {
      if (!groupKilled && child.pid) {
        groupKilled = true;
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {}
      }
      if (!destroyTimer && !child.stderr.destroyed) {
        destroyTimer = setTimeout(() => child.stderr.destroy(), 200);
        destroyTimer.unref();
      }
    };

    const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'];
    let receivedSignal = null;
    const onSignal = (sig) => {
      receivedSignal = sig;
      killGroup();
    };
    for (const sig of SIGNALS) {
      process.once(sig, onSignal);
    }

    const stderrChunks = [];
    let stderrBytes = 0;
    let error = null;

    child.stderr.on('error', () => {});
    child.stderr.on('data', (chunk) => {
      stderrBytes += chunk.length;
      if (stderrBytes <= MAX_STDERR_BYTES) {
        stderrChunks.push(chunk);
      } else if (!error) {
        error = new Error(`Fixture stderr exceeded ${MAX_STDERR_BYTES} bytes`);
        killGroup();
      }
    });

    child.once('exit', (exitCode, exitSignal) => {
      if (exitCode !== 0 || exitSignal) {
        killGroup();
      }
    });

    const timer = setTimeout(() => {
      if (!error) {
        error = new Error(`Fixture timed out after ${PROFILE_TIMEOUT_MS}ms`);
      }
      killGroup();
    }, PROFILE_TIMEOUT_MS);

    try {
      const { code, signal } = await new Promise((resolve) => {
        child.once('error', (err) => {
          if (!error) error = err;
          resolve({ code: null, signal: null });
        });
        child.once('close', (exitCode, exitSignal) => {
          resolve({ code: exitCode, signal: exitSignal });
        });
      });
      cleanExit = code === 0 && !signal && !error && !receivedSignal;
      return {
        status: code,
        signal,
        receivedSignal,
        error,
        stderr: Buffer.concat(stderrChunks).toString('utf8')
      };
    } finally {
      clearTimeout(timer);
      if (destroyTimer) clearTimeout(destroyTimer);
      for (const sig of SIGNALS) {
        process.off(sig, onSignal);
      }
    }
  } finally {
    if (!cleanExit && !groupKilled && child?.pid) {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {}
    }
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

function resolveElectronPath(rawPath) {
  if (rawPath === '') {
    console.error('Error: --electron <path> must not be empty.');
    process.exit(1);
  }
  let resolved = rawPath !== undefined ? path.resolve(rawPath) : getAbsoluteElectronExec();
  if (process.platform === 'darwin' && resolved.endsWith('.app')) {
    resolved = path.join(resolved, 'Contents', 'MacOS', 'Electron');
  }
  let stat;
  try {
    stat = fs.statSync(resolved);
  } catch {
    console.error(`Error: Electron binary not found: ${resolved}`);
    process.exit(1);
  }
  if (!stat.isFile()) {
    console.error(`Error: Electron binary path is not a regular file: ${resolved}`);
    process.exit(1);
  }
  return resolved;
}

async function main() {
  const { values } = parseArgs({
    options: {
      electron: { type: 'string' },
      out: { type: 'string', default: DEFAULT_OUT },
      check: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false }
    },
    strict: true
  });

  if (values.help) {
    usage();
    process.exit(0);
  }

  if (process.platform === 'win32') {
    console.error(
      'Error: renderer stderr is not inherited by Chromium child processes on Windows, ' +
        'so NODE_DEBUG_NATIVE=CODE_CACHE output cannot be captured from the renderer there.\n' +
        'Run this script on Linux or macOS.'
    );
    process.exit(1);
  }

  if (!values.out) {
    console.error('Error: --out <path> must not be empty.');
    process.exit(1);
  }

  const electronPath = resolveElectronPath(values.electron);
  const result = await spawnHeadless(electronPath);
  if (result.receivedSignal) {
    process.exit(128 + (os.constants.signals[result.receivedSignal] || 1));
  }
  if (result.error) {
    console.error(`Error running Electron fixture: ${result.error.message}`);
    if (result.stderr) console.error(result.stderr.slice(-4000));
    process.exit(1);
  }
  if (result.status !== 0) {
    console.error(`Fixture exited with status ${result.status} (signal ${result.signal})`);
    if (result.stderr) console.error(result.stderr.slice(-4000));
    process.exit(1);
  }

  const { startupIds, workloadIds, completed } = parseProfileStderr(result.stderr);
  if (!completed) {
    console.error('Error: fixture did not emit expected profile markers in order.');
    if (result.stderr) console.error(result.stderr.slice(-4000));
    process.exit(1);
  }

  if (startupIds.size < 50) {
    console.error(`Error: expected at least 50 startup built-ins, only captured ${startupIds.size}.`);
    process.exit(1);
  }

  const workloadOnlyCount = Array.from(workloadIds).filter((id) => !startupIds.has(id)).length;
  const allIds = new Set([...startupIds, ...workloadIds]);
  const sortedIds = Array.from(allIds).sort(asciiCompare);
  const content = HEADER + sortedIds.join('\n') + '\n';

  const outPath = path.resolve(values.out);
  if (values.check) {
    const existing = fs.existsSync(outPath) ? fs.readFileSync(outPath, 'utf8') : '';
    if (existing !== content) {
      console.error(`Profile is out of date: ${outPath}`);
      process.exit(1);
    }
    console.log(
      `Profile up to date (${sortedIds.length} built-ins: ${startupIds.size} startup, ` +
        `${workloadOnlyCount} workload-only).`
    );
    return;
  }

  fs.writeFileSync(outPath, content, 'utf8');
  console.log(
    `Wrote ${sortedIds.length} built-ins (${startupIds.size} startup, ${workloadOnlyCount} workload-only) ` +
      `to ${outPath}`
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
