import { defineConfig } from 'vitest/config';

import * as fs from 'node:fs';
import * as path from 'node:path';

import { electronPool } from '../../../vitest/electron-pool.ts';

import type { PoolRunnerInitializer } from 'vitest/node';

// A vitest run of its own, started by spec/vitest-pool.spec.ts on the Node.js
// that runs the spec suite's vitest, with workers on the same Electron.
const root = import.meta.dirname;
const electronPath = process.env.ELECTRON_SPEC_ELECTRON_PATH;
const tmpDir = process.env.ELECTRON_SPEC_FIXTURE_TMP_DIR;
// The outer run's testTimeout.
const timeout = Number(process.env.ELECTRON_SPEC_FIXTURE_TIMEOUT);
if (!electronPath || !tmpDir || !timeout) {
  throw new Error(
    'Run by spec/vitest-pool.spec.ts, which sets ELECTRON_SPEC_ELECTRON_PATH, ELECTRON_SPEC_FIXTURE_TMP_DIR and ELECTRON_SPEC_FIXTURE_TIMEOUT'
  );
}
// As in spec/vitest.config.ts, unless the spec asks for a shorter one.
const quitTimeout = Number(process.env.ELECTRON_SPEC_FIXTURE_QUIT_TIMEOUT) || Math.max(5_000, timeout / 6);
// Forward worker flags (e.g. --no-sandbox in CI containers) without colliding
// with the outer run's --log-file.
const electronArgs = process.env.ELECTRON_SPEC_WORKER_ARGS
  ? process.env.ELECTRON_SPEC_WORKER_ARGS.split(' ').filter((arg) => arg && !arg.startsWith('--log-file='))
  : [];
if (
  process.env.CI &&
  process.platform === 'darwin' &&
  process.arch === 'x64' &&
  !electronArgs.includes('--disable-gpu')
) {
  electronArgs.push('--disable-gpu');
}

// The Electron pool, which also tells wait.fixture.ts once this vitest has
// finished stopping a worker (including checkQuitExit()).
const pool = electronPool({ electronPath, specDir: root, electronArgs, quitTimeout });
const poolWithExitMarker: PoolRunnerInitializer = {
  name: pool.name,
  createPoolWorker(options) {
    const worker = pool.createPoolWorker(options);
    const stop = worker.stop.bind(worker);
    worker.stop = async () => {
      try {
        await stop();
      } finally {
        try {
          fs.writeFileSync(path.join(tmpDir, 'worker-exited'), '');
        } catch {
          // tmpDir may already be removed if the outer spec timed out.
        }
      }
    };
    return worker;
  }
};

export default defineConfig({
  // Keep vitest's results cache out of the source tree.
  cacheDir: path.join(tmpDir, 'cache'),
  test: {
    root,
    include: ['*.fixture.ts'],
    experimental: {
      viteModuleRunner: false,
      nodeLoader: false
    },
    pool: poolWithExitMarker,
    // wait.fixture.ts runs beside quit.fixture.ts.
    maxWorkers: 2,
    testTimeout: timeout,
    teardownTimeout: Math.max(30_000, quitTimeout + 10_000),
    // Also stops vitest adding its GitHub Actions reporter on CI, which would
    // annotate the PR with this run's expected failure.
    reporters: ['default']
  }
});
