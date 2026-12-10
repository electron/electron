import type { BrowserWindow } from 'electron/main';

import { afterAll, assert, beforeAll, describe, it, TestRunner } from 'vitest';

import * as childProcess from 'node:child_process';
import { once } from 'node:events';
import * as fs from 'node:fs/promises';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { setTimeout } from 'node:timers/promises';
import * as url from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import * as v8 from 'node:v8';

import type * as http2 from 'node:http2';
import type * as https from 'node:https';
import type * as net from 'node:net';

export const ifit = (condition: boolean) => (condition ? it : it.skip);
export const ifdescribe = (condition: boolean) => (condition ? describe : describe.skip);

export const isWayland =
  process.platform === 'linux' &&
  (process.env.XDG_SESSION_TYPE === 'wayland' ||
    !!process.env.WAYLAND_DISPLAY ||
    process.argv.includes('--ozone-platform=wayland'));

// macos-x64 CI runner VMs have no Metal-capable GPU, and SwiftShader's Vulkan
// backend fails to initialize there too, so every GPU process launch fails
// until Chromium falls back to software compositing with GL disabled. Start
// spawned apps in that end state directly so they skip the failed launches.
export const ciGpuArgs: string[] =
  process.env.CI && process.platform === 'darwin' && process.arch === 'x64' ? ['--disable-gpu'] : [];

// The worker's vitest config, handed over by spec/vitest/runner.ts. It is the
// object vi.setConfig() changes.
let specConfig: { testTimeout: number } | undefined;
export function setSpecConfig(config: { testTimeout: number }) {
  specConfig = config;
}

// How long the running test may take: its own timeout if it sets one, else
// testTimeout from spec/vitest.config.ts (ELECTRON_SPEC_TIMEOUT). Outside a
// test, e.g. while a spec file is being collected, the configured testTimeout.
export function getSpecTimeout(): number {
  const timeout = TestRunner.getCurrentTest()?.timeout ?? specConfig?.testTimeout;
  if (timeout === undefined) throw new Error('getSpecTimeout() needs the runner from spec/vitest/runner.ts');
  return timeout;
}

type CleanupFunction = (() => void) | (() => Promise<void>);
// Each cleanup comes with the error it fails with if it times out,
// created in defer() so that its stack points at the caller.
const cleanupFunctions: { cleanup: CleanupFunction; timeoutError: Error }[] = [];

// Runs every defer()-ed cleanup, newest first.
// Like a vitest hook, each one gets `timeout` ms (no limit if 0 or Infinity),
// so a cleanup that never settles fails the test instead of hanging the run.
export async function runCleanupFunctions(timeout: number) {
  // Take the whole list up front: a cleanup that throws must not leave the
  // rest behind to run (and throw) again after every later test.
  const pending = cleanupFunctions.splice(0, cleanupFunctions.length);
  const errors: unknown[] = [];
  for (const { cleanup, timeoutError } of pending) {
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<never>((_resolve, reject) => {
      if (timeout <= 0 || timeout === Infinity) return;
      timer = globalThis.setTimeout(() => {
        timeoutError.message = `defer()-ed cleanup timed out in ${timeout}ms`;
        reject(timeoutError);
      }, timeout);
    });
    try {
      await Promise.race([cleanup(), timedOut]);
    } catch (error) {
      errors.push(error);
    } finally {
      globalThis.clearTimeout(timer);
    }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, 'Several defer()-ed cleanup functions failed');
}

export function defer(f: CleanupFunction) {
  const timeoutError = new Error('defer()-ed cleanup timed out');
  Error.captureStackTrace(timeoutError, defer);
  cleanupFunctions.unshift({ cleanup: f, timeoutError });
}

class RemoteControlApp {
  process: childProcess.ChildProcess;
  port: number;

  constructor(proc: childProcess.ChildProcess, port: number) {
    this.process = proc;
    this.port = port;
  }

  remoteEval = (js: string): Promise<any> => {
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port: this.port,
          method: 'POST'
        },
        (res) => {
          const chunks = [] as Buffer[];
          res.on('data', (chunk) => {
            chunks.push(chunk);
          });
          res.on('end', () => {
            const ret = v8.deserialize(Buffer.concat(chunks));
            if (Object.hasOwn(ret, 'error')) {
              reject(new Error(`remote error: ${ret.error}\n\nTriggered at:`));
            } else {
              resolve(ret.result);
            }
          });
        }
      );
      req.on('error', reject);
      req.write(js);
      req.end();
    });
  };

  remotely = (script: Function, ...args: any[]): Promise<any> => {
    return this.remoteEval(`(${script})(...${JSON.stringify(args)})`);
  };
}

const isRetryableRmError = (error: unknown) => {
  const code = (error as NodeJS.ErrnoException)?.code;
  return code === 'EBUSY' || code === 'EPERM' || code === 'EACCES' || code === 'ENOTEMPTY';
};

export async function removeTempDir(dir: string) {
  // On Windows, child helpers (crashpad_handler, Network Service, WER) can
  // briefly keep files in userData open after the browser process exits, and
  // fs.rm's built-in maxRetries does not retry EACCES.
  for (let attempt = 0; attempt < 12; attempt++) {
    if (attempt > 0) await setTimeout(Math.min(500, 100 * attempt));
    try {
      await fs.rm(dir, { recursive: true, force: true });
      return;
    } catch (error) {
      if (!isRetryableRmError(error)) throw error;
    }
  }
}

export async function createTempDir(prefix = 'electron-spec-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  defer(() => removeTempDir(dir));
  return dir;
}

const USER_DATA_DIR_SWITCHES =
  process.platform === 'win32'
    ? ['--user-data-dir', '-user-data-dir', '/user-data-dir']
    : ['--user-data-dir', '-user-data-dir'];

function hasUserDataDirSwitch(args: string[]): boolean {
  for (const arg of args) {
    const trimmed = arg.trim();
    if (trimmed === '--') return false;
    const eq = trimmed.indexOf('=');
    const rawName = eq === -1 ? trimmed : trimmed.slice(0, eq);
    const name = process.platform === 'win32' ? rawName.toLowerCase() : rawName;
    if (USER_DATA_DIR_SWITCHES.includes(name)) return true;
  }
  return false;
}

export async function startRemoteControlApp(extraArgs: string[] = [], options?: childProcess.SpawnOptionsWithoutStdio) {
  const appPath = path.join(import.meta.dirname, '..', 'fixtures', 'apps', 'remote-control');
  // The app quits by itself after --remote-app-timeout (30s unless given) in
  // case nothing stops it. A test can run for longer than that (sanitizer
  // builds give each test 180s, and some tests set a longer timeout of their
  // own), and one still talking to the app after it quit fails with "socket
  // hang up" or hangs. Keep the app alive as long as the test may run;
  // defer() below stops it when the test is done.
  const timeoutArgs = extraArgs.some((arg) => arg.startsWith('--remote-app-timeout='))
    ? []
    : [`--remote-app-timeout=${getSpecTimeout()}`];
  // Give each child its own profile directory so concurrent workers and
  // back-to-back tests do not contend on Cookies, Local State, Crashpad, or
  // electron_debug.log. Honor an explicit --user-data-dir=<path> for tests
  // that restart the app against the same profile. createTempDir registers its
  // defer() before the process kill defer() below, so LIFO cleanup stops the
  // process before removing the directory.
  const userDataArgs = hasUserDataDirSwitch(extraArgs)
    ? []
    : [`--user-data-dir=${await createTempDir('electron-rc-')}`];
  const appProcess = childProcess.spawn(
    process.execPath,
    [appPath, ...ciGpuArgs, ...userDataArgs, ...timeoutArgs, ...extraArgs],
    options
  );
  // Register cleanup before awaiting the port so a stalled startup that trips
  // the test's timeout doesn't leak the child into the in-job retry.
  defer(async () => {
    if (appProcess.pid === undefined || appProcess.exitCode !== null || appProcess.signalCode !== null) return;
    // Ignore kill-time errors (such as Windows UV_EACCES when the child exits
    // concurrently with TerminateProcess) so teardown cannot emit an unhandled
    // 'error' event on appProcess.
    const ignoreError = () => {};
    appProcess.on('error', ignoreError);
    const exited = new Promise<void>((resolve) => appProcess.once('exit', () => resolve()));
    appProcess.kill('SIGINT');
    const sigkill = globalThis.setTimeout(() => {
      if (appProcess.exitCode === null && appProcess.signalCode === null) {
        appProcess.kill('SIGKILL');
      }
    }, 5000);
    try {
      await exited;
    } finally {
      globalThis.clearTimeout(sigkill);
      appProcess.off('error', ignoreError);
    }
  });
  appProcess.stderr.on('data', (d) => {
    process.stderr.write(d);
  });
  // Fail as soon as the app goes away before it reports its port, instead of
  // waiting for the test's timeout.
  const port = await new Promise<number>((resolve, reject) => {
    let stderr = '';
    const onStderr = (d: Buffer) => {
      stderr += d.toString();
    };
    const onStdout = (d: Buffer) => {
      const m = /Listening: (\d+)/.exec(d.toString());
      if (m && m[1] != null) {
        done();
        resolve(Number(m[1]));
      }
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      done();
      reject(
        new Error(
          `remote-control app exited (code ${code}, signal ${signal}) before reporting its port.\n\nstderr:\n${stderr}`
        )
      );
    };
    const onError = (err: Error) => {
      done();
      reject(new Error(`remote-control app failed to start: ${err.message}\n\nstderr:\n${stderr}`, { cause: err }));
    };
    const done = () => {
      appProcess.stderr.off('data', onStderr);
      appProcess.stdout.off('data', onStdout);
      appProcess.off('exit', onExit);
      appProcess.off('error', onError);
    };
    appProcess.stderr.on('data', onStderr);
    appProcess.stdout.on('data', onStdout);
    appProcess.on('exit', onExit);
    appProcess.on('error', onError);
  });
  return new RemoteControlApp(appProcess, port);
}

export interface SpawnAndWaitResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

export interface SpawnAndWaitOptions extends childProcess.SpawnOptionsWithoutStdio {
  timeout: number;
  killTimeout?: number;
  stripOutput?: boolean;
}

function formatSpawnOutput(stdout: Buffer[], stderr: Buffer[], stripOutput = false) {
  const normalize = (chunks: Buffer[]) => {
    const output = Buffer.concat(chunks).toString().trim();
    return stripOutput ? stripVTControlCharacters(output) : output;
  };

  return {
    stdout: normalize(stdout),
    stderr: normalize(stderr)
  };
}

export async function spawnAndWait(
  command: string,
  args: string[],
  options: SpawnAndWaitOptions
): Promise<SpawnAndWaitResult> {
  const { timeout, killTimeout = 5000, stripOutput, ...spawnOptions } = options;
  const child = childProcess.spawn(command, args, spawnOptions);
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  child.stdout.on('data', (chunk) => stdout.push(chunk));
  child.stderr.on('data', (chunk) => stderr.push(chunk));

  let timedOut = false;
  let killTimeoutId: NodeJS.Timeout | undefined;
  let stopReadingTimeoutId: NodeJS.Timeout | undefined;
  let stdioHeldOpen = false;
  // 'close' also waits for stdout and stderr to close, and a descendant that
  // inherited them can keep them open long after the child has exited (Windows
  // testing builds hand both to their sandboxed child processes). So once
  // timed out, stop reading them a moment after the child exits.
  const stopReadingSoon = () => {
    stopReadingTimeoutId = globalThis.setTimeout(() => {
      stdioHeldOpen = true;
      child.stdout.destroy();
      child.stderr.destroy();
    }, 1000);
  };
  const timeoutId = globalThis.setTimeout(() => {
    timedOut = true;
    child.kill();
    killTimeoutId = globalThis.setTimeout(() => {
      child.kill('SIGKILL');
    }, killTimeout);
    if (child.exitCode !== null || child.signalCode !== null) stopReadingSoon();
    else child.once('exit', stopReadingSoon);
  }, timeout);

  const [code, signal] = await new Promise<[number | null, NodeJS.Signals | null]>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code, signal) => {
      resolve([code, signal]);
    });
  }).finally(() => {
    globalThis.clearTimeout(timeoutId);
    if (killTimeoutId) globalThis.clearTimeout(killTimeoutId);
    if (stopReadingTimeoutId) globalThis.clearTimeout(stopReadingTimeoutId);
  });

  const output = formatSpawnOutput(stdout, stderr, stripOutput);
  if (timedOut) {
    const status = stdioHeldOpen
      ? `It exited with code ${code} and signal ${signal}, but its stdout or stderr stayed open.`
      : `Process closed with code ${code} and signal ${signal}.`;
    throw new Error(
      `Timed out after ${timeout}ms waiting for ${command} ${args.join(' ')} to exit. ${status}\n\nstdout:\n${output.stdout}\n\nstderr:\n${output.stderr}`
    );
  }

  return {
    code,
    signal,
    ...output
  };
}

export function waitUntil(callback: () => boolean | Promise<boolean>, opts: { rate?: number; timeout?: number } = {}) {
  const { rate = 10, timeout = 10000 } = opts;
  return (async () => {
    const ac = new AbortController();
    const signal = ac.signal;
    let checkCompleted = false;
    let timedOut = false;

    const check = async () => {
      let result;

      try {
        result = await callback();
      } catch (e) {
        ac.abort();
        throw e;
      }

      return result;
    };

    setTimeout(timeout, { signal }).then(() => {
      timedOut = true;
      checkCompleted = true;
    });

    while (checkCompleted === false) {
      const checkSatisfied = await check();
      if (checkSatisfied === true) {
        ac.abort();
        checkCompleted = true;
        return;
      } else {
        await setTimeout(rate);
      }
    }

    if (timedOut) {
      throw new Error(`waitUntil timed out after ${timeout}ms`);
    }
  })();
}

// Blocks the calling thread for |ms| without yielding to the event loop,
// so events that arrive in the meantime queue up and are handled together afterwards.
// Atomics.wait() sleeps until the shared value changes, which never happens here, or until the timeout.
export function sleepSync(ms: number) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export async function repeatedly<T>(fn: () => Promise<T>, opts?: { until?: (x: T) => boolean; timeLimit?: number }) {
  const { until = (x: T) => !!x, timeLimit = 10000 } = opts ?? {};
  const begin = Date.now();
  while (true) {
    const ret = await fn();
    if (until(ret)) {
      return ret;
    }
    if (Date.now() - begin > timeLimit) {
      throw new Error(`repeatedly timed out (limit=${timeLimit})`);
    }
  }
}

async function makeRemoteContext(opts?: any) {
  // Resolved here rather than with a top-level import so that this file stays
  // loadable in a utility process (see fixtures/api/utility-process/api-net-spec.js),
  // whose 'electron/main' has no BrowserWindow export.
  const { BrowserWindow } = await import('electron/main');
  const { webPreferences, setup, url = 'about:blank', ...rest } = opts ?? {};
  const w = new BrowserWindow({
    show: false,
    webPreferences: { nodeIntegration: true, contextIsolation: false, ...webPreferences },
    ...rest
  });
  await w.loadURL(url.toString());
  if (setup) await w.webContents.executeJavaScript(setup);
  return w;
}

const remoteContext: BrowserWindow[] = [];
export async function getRemoteContext() {
  if (remoteContext.length) {
    return remoteContext[0];
  }
  const w = await makeRemoteContext();
  defer(() => w.close());
  return w;
}

export function useRemoteContext(opts?: any) {
  beforeAll(async () => {
    remoteContext.unshift(await makeRemoteContext(opts));
  });
  afterAll(() => {
    const w = remoteContext.shift();
    w!.close();
  });
}

// See vitest-cjs.cjs: the remote function runs in a CommonJS context.
const vitestForRequire = path.join(import.meta.dirname, 'vitest-cjs.cjs');

async function runRemote(type: 'skip' | 'none' | 'only', name: string, fn: Function, args?: any[]) {
  const wrapped = async () => {
    const w = await getRemoteContext();
    const { ok, message } = await w.webContents.executeJavaScript(`(async () => {
      try {
        const { expect } = require(${JSON.stringify(vitestForRequire)})
        await (${fn})(...${JSON.stringify(args ?? [])})
        return {ok: true};
      } catch (e) {
        return {ok: false, message: e.message}
      }
    })()`);
    if (!ok) {
      assert.fail(message);
    }
  };

  let runFn: any = it;
  if (type === 'only') {
    // oxlint-disable-next-line no-only-tests/no-only-tests
    runFn = it.only;
  } else if (type === 'skip') {
    runFn = it.skip;
  }

  runFn(name, wrapped);
}

export const itremote = Object.assign(
  (name: string, fn: Function, args?: any[]) => {
    runRemote('none', name, fn, args);
  },
  {
    only: (name: string, fn: Function, args?: any[]) => {
      runRemote('only', name, fn, args);
    },
    skip: (name: string, fn: Function, args?: any[]) => {
      runRemote('skip', name, fn, args);
    }
  }
);

export async function listen(server: http.Server | https.Server | http2.Http2SecureServer) {
  const hostname = '127.0.0.1';
  await new Promise<void>((resolve) => server.listen(0, hostname, () => resolve()));
  const { port } = server.address() as net.AddressInfo;
  const protocol = server instanceof http.Server ? 'http' : 'https';
  return { port, hostname, url: url.format({ protocol, hostname, port }) };
}

export function isTestingBindingAvailable() {
  try {
    process._linkedBinding('electron_common_testing');
    return true;
  } catch {
    return false;
  }
}

export function deferKillUtilityProcess(utilityProcess: Electron.UtilityProcess) {
  defer(async () => {
    if (utilityProcess.pid) {
      const exit = once(utilityProcess, 'exit');
      utilityProcess.kill();
      await exit;
    }
  });
}

// Focuses webContents and waits until its page reports document.hasFocus().
// The browser-side 'focus' event can arrive before the renderer knows it has focus.
// Until it does, the async clipboard rejects with "Document is not focused."
// and webContents.paste() can be dropped.
// Each poll requests focus again in case it was lost.
// The wait is bounded by waitUntil's timeout,
// so a window that never gets focus fails here instead of hanging the test.
export async function focusWebContents(webContents: Electron.WebContents) {
  webContents.focus();
  await waitUntil(
    async () => {
      if (await webContents.executeJavaScript('document.hasFocus()')) return true;
      webContents.focus();
      return false;
    },
    { rate: 100 }
  );
}
