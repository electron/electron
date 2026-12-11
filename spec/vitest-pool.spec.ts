import { describe, expect, it } from 'vitest';

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { defer, getSpecTimeout, ifit, spawnAndWait } from './lib/spec-helpers.ts';

const fixture = path.join(import.meta.dirname, 'fixtures', 'apps', 'vitest-pool');
const vitestCli = path.join(import.meta.dirname, 'node_modules', 'vitest', 'vitest.mjs');

// The configured testTimeout, which sanitizer builds raise. The fixture's run
// uses it as well. Fall back to 30s if timeouts are disabled (0 / Infinity).
const rawSpecTimeout = getSpecTimeout();
const specTimeout = rawSpecTimeout > 0 && Number.isFinite(rawSpecTimeout) ? rawSpecTimeout : 30_000;
// Startup of vitest and of up to two Electron workers, two short test files,
// and quitting.
const runTimeout = 2 * specTimeout;
const killTimeout = 5_000;
// A short quit timeout for the fixture's pool: SIGTERM after half of it, with
// at least 1s left for Electron to handle SIGTERM and exit before SIGKILL.
const shortQuitTimeout = Math.max(2_000, Math.round(specTimeout / 15));

// Runs the given files of spec/fixtures/apps/vitest-pool in a vitest run of
// their own with the Electron pool, and returns how that run ended.
async function runFixture(files: string[], env: Record<string, string> = {}) {
  // The Node.js running the spec suite's vitest (set in spec/vitest.config.ts):
  // vitest's native dependencies may not load in Electron as Node.js.
  const nodePath = process.env.ELECTRON_SPEC_NODE_PATH;
  if (!nodePath) throw new Error('ELECTRON_SPEC_NODE_PATH is not set');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'electron-vitest-pool-spec-'));
  let finished = false;
  defer(() => {
    try {
      if (finished) return;
      for (const file of fs.readdirSync(tmpDir)) {
        const pid = Number(/^worker-(\d+)\.pid$/.exec(file)?.[1]);
        if (!pid) continue;
        try {
          process.kill(process.platform === 'win32' ? pid : -pid, 'SIGKILL');
        } catch {
          // Already gone.
        }
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5 });
    }
  });
  // Strip outer vitest worker variables and stale fixture flags from env.
  const childEnv: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(childEnv)) {
    if (
      key === 'VITEST' ||
      key === 'VITEST_MODE' ||
      key === 'VITEST_WORKER_ID' ||
      key === 'VITEST_POOL_ID' ||
      key === 'ELECTRON_SPEC_WORKER_ID' ||
      key.startsWith('ELECTRON_SPEC_FIXTURE_')
    ) {
      delete childEnv[key];
    }
  }
  const result = await spawnAndWait(
    nodePath,
    [vitestCli, 'run', '--config', path.join(fixture, 'vitest.config.ts'), ...files],
    {
      cwd: fixture,
      env: {
        ...childEnv,
        ...env,
        ELECTRON_SPEC_FIXTURE_TMP_DIR: tmpDir,
        ELECTRON_SPEC_FIXTURE_TIMEOUT: String(specTimeout)
      },
      timeout: runTimeout,
      killTimeout,
      stripOutput: true
    }
  );
  finished = true;
  return result;
}

function count(text: string, pattern: RegExp) {
  return text.match(new RegExp(pattern, 'g'))?.length ?? 0;
}

// Behaviour of the vitest pool in spec/vitest/electron-pool.ts.
describe('vitest Electron pool', () => {
  const timeout = runTimeout + killTimeout + 5_000;
  const quitError = /exited with exit code (0x)?1 while quitting after running quit\.fixture\.ts/;

  it('passes a run whose worker quits cleanly', { timeout }, async () => {
    const { code, stdout, stderr } = await runFixture(['quit.fixture.ts']);
    const output = `${stdout}\n${stderr}`;
    expect(output).toMatch(/Tests {2}1 passed/);
    expect(output).not.toMatch(/while quitting/);
    expect(code, output).toBe(0);
  });

  it('fails a run whose last worker exits with an error code while quitting', { timeout }, async () => {
    const { code, stdout, stderr } = await runFixture(['quit.fixture.ts'], {
      ELECTRON_SPEC_FIXTURE_EXIT_WHILE_QUITTING: '1'
    });
    const output = `${stdout}\n${stderr}`;
    expect(output).toMatch(/Tests {2}1 passed/);
    expect(count(output, quitError), output).toBe(1);
    expect(code, output).toBe(1);
  });

  it('lists the error in the summary when another file is still running', { timeout }, async () => {
    const { code, stdout, stderr } = await runFixture(['quit.fixture.ts', 'wait.fixture.ts'], {
      ELECTRON_SPEC_FIXTURE_EXIT_WHILE_QUITTING: '1',
      ELECTRON_SPEC_FIXTURE_WAIT: '1'
    });
    const output = `${stdout}\n${stderr}`;
    expect(output).toMatch(/Tests {2}2 passed/);
    expect(output).toMatch(/Teardown Error/);
    expect(output).toMatch(/originated in "quit\.fixture\.ts"/);
    expect(count(output, quitError), output).toBe(1);
    expect(code, output).toBe(1);
  });

  // On Windows the pool's kill is TerminateProcess, which no worker outlives.
  ifit(process.platform !== 'win32')(
    'fails a run whose worker exits with an error code after the pool sent SIGTERM',
    { timeout },
    async () => {
      const { code, stdout, stderr } = await runFixture(['quit.fixture.ts'], {
        ELECTRON_SPEC_FIXTURE_EXIT_AFTER_SIGTERM: '1',
        ELECTRON_SPEC_FIXTURE_QUIT_TIMEOUT: String(shortQuitTimeout)
      });
      const output = `${stdout}\n${stderr}`;
      expect(output).toMatch(/Tests {2}1 passed/);
      expect(count(output, quitError), output).toBe(1);
      expect(code, output).toBe(1);
    }
  );
});
