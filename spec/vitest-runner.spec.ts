import { app } from 'electron/main';

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  defer,
  getSpecTimeout,
  ifit,
  removeTempDir,
  runCleanupFunctions,
  spawnAndWait,
  startRemoteControlApp
} from './lib/spec-helpers.ts';

// Behaviour that spec/vitest/runner.ts and spec/vitest/worker.ts add to vitest.
describe('spec runner', () => {
  describe('when afterEach hooks and defer()-ed cleanup throw', () => {
    const ran: string[] = [];
    let reported: string[] | undefined;

    afterEach(() => {
      ran.push('outer afterEach');
    });

    describe('in a nested suite', () => {
      afterEach(() => {
        ran.push('first afterEach');
        throw new Error('afterEach failure');
      });
      afterEach(() => {
        ran.push('second afterEach');
      });

      it.fails('fails the test', { retry: 0 }, ({ onTestFailed }) => {
        onTestFailed(({ task }) => {
          reported = task.result?.errors?.map((error) => error.message);
        });
        defer(() => {
          ran.push('first deferred');
        });
        defer(() => {
          ran.push('second deferred');
          throw new Error('second cleanup failure');
        });
        defer(() => {
          ran.push('third deferred');
          throw new Error('third cleanup failure');
        });
      });
    });

    // Reads what the test above left behind, so it must run after it.
    it('still runs every later cleanup and hook, and reports every error', () => {
      expect(ran).toEqual([
        'third deferred',
        'second deferred',
        'first deferred',
        'first afterEach',
        'second afterEach',
        'outer afterEach'
      ]);
      expect(reported).toEqual(['third cleanup failure', 'second cleanup failure', 'afterEach failure']);
    });
  });

  describe('when a defer()-ed cleanup outlasts the hook timeout', () => {
    const ran: string[] = [];
    let reported: string[] | undefined;

    // A short hook timeout keeps this fast; defer()-ed cleanup reads it when it runs.
    beforeAll(() => {
      vi.setConfig({ hookTimeout: 100 });
    });
    afterAll(() => {
      vi.resetConfig();
    });

    afterEach(() => {
      ran.push('afterEach');
    });

    it.fails('fails the test with a timeout', { retry: 0 }, ({ onTestFailed }) => {
      onTestFailed(({ task }) => {
        reported = task.result?.errors?.map((error) => error.message);
      });
      defer(() => {
        ran.push('first deferred');
      });
      defer(() => {
        ran.push('second deferred');
        // Settles well after the 100 ms hook timeout,
        // so a runner without the timeout fails this test instead of hanging.
        return new Promise<void>((resolve) => setTimeout(resolve, 5000));
      });
    });

    // Reads what the test above left behind, so it must run after it.
    it('still runs every later cleanup and hook', () => {
      expect(ran).toEqual(['second deferred', 'first deferred', 'afterEach']);
      expect(reported).toEqual(['defer()-ed cleanup timed out in 100ms']);
    });
  });

  describe('when a test leaves an unhandled rejection', { retry: 0 }, () => {
    ifit(!!process.env.ELECTRON_SPEC_TRIGGER_UNHANDLED_REJECTION)('triggers an unhandled rejection', async () => {
      Promise.reject(new Error('unhandled rejection sentinel'));
      await new Promise((resolve) => setImmediate(resolve));
    });

    ifit(!process.env.ELECTRON_SPEC_TRIGGER_UNHANDLED_REJECTION)('fails the run with an unhandled error', async () => {
      const vitestMjs = path.join(import.meta.dirname, 'node_modules', 'vitest', 'vitest.mjs');
      const vitestConfig = path.join(import.meta.dirname, 'vitest.config.ts');
      const workerPrefix = `nested-${process.pid}-`;
      const userData = app.getPath('userData');
      const userDataParent = path.dirname(userData);
      const outerSuffix = `-worker-${process.env.ELECTRON_SPEC_WORKER_ID || process.pid}`;
      const userDataBase = path.basename(userData);
      const appDirName = userDataBase.endsWith(outerSuffix)
        ? userDataBase.slice(0, -outerSuffix.length)
        : userDataBase.replace(/-worker-.*$/, '');
      const nestedDirPrefix = `${appDirName}-worker-${workerPrefix}`;
      defer(async () => {
        const entries = await fs.promises.readdir(userDataParent).catch(() => [] as string[]);
        await Promise.all(
          entries
            .filter((name) => name.startsWith(nestedDirPrefix))
            .map((name) => removeTempDir(path.join(userDataParent, name)))
        );
      });
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        ELECTRON_SPEC_ELECTRON_PATH: process.execPath,
        ELECTRON_SPEC_KEEP_RUNNING_INSTANCES: '1',
        ELECTRON_SPEC_TRIGGER_UNHANDLED_REJECTION: '1',
        ELECTRON_SPEC_WORKERS: '1',
        ELECTRON_SPEC_WORKER_ID_PREFIX: workerPrefix
      };
      delete env.CI;
      delete env.GITHUB_ACTIONS;
      delete env.ELECTRON_SPEC_JUNIT_FILE;
      // Avoid contending on --log-file with the outer run.
      if (env.ELECTRON_SPEC_WORKER_ARGS) {
        env.ELECTRON_SPEC_WORKER_ARGS = env.ELECTRON_SPEC_WORKER_ARGS.split(' ')
          .filter((arg) => !arg.startsWith('--log-file='))
          .join(' ');
      }

      const { code, stdout, stderr } = await spawnAndWait(
        process.execPath,
        [
          vitestMjs,
          'run',
          '--config',
          vitestConfig,
          '--project',
          'parallel',
          'vitest-runner.spec.ts',
          '-t',
          'triggers an unhandled rejection'
        ],
        { cwd: path.dirname(import.meta.dirname), env, timeout: Math.max(1000, getSpecTimeout() - 2000) }
      );

      const output = `${stdout}\n${stderr}`;
      expect(code).not.toBe(0);
      expect(output).toContain('Unhandled Rejection');
      expect(output).toContain('unhandled rejection sentinel');
    });
  });

  describe('startRemoteControlApp', { retry: 0 }, () => {
    it('isolates userData per child and cleans up on teardown', async () => {
      const [rc1, rc2] = await Promise.all([startRemoteControlApp(), startRemoteControlApp()]);
      const getUserData = () => require('electron').app.getPath('userData');
      const [dir1, dir2] = await Promise.all([rc1.remotely(getUserData), rc2.remotely(getUserData)]);

      expect(dir1).not.toBe(dir2);
      expect(dir1).not.toBe(app.getPath('userData'));
      expect(dir2).not.toBe(app.getPath('userData'));
      expect(fs.existsSync(dir1)).toBe(true);
      expect(fs.existsSync(dir2)).toBe(true);

      await runCleanupFunctions(getSpecTimeout());

      expect(rc1.process.exitCode !== null || rc1.process.signalCode !== null).toBe(true);
      expect(rc2.process.exitCode !== null || rc2.process.signalCode !== null).toBe(true);
      expect(fs.existsSync(dir1)).toBe(false);
      expect(fs.existsSync(dir2)).toBe(false);
    });

    it('honors an explicit --user-data-dir without removing it on teardown', async () => {
      const customDir = fs.realpathSync(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'electron-rc-custom-')));
      try {
        const rc = await startRemoteControlApp([`--user-data-dir=${customDir}`]);
        const remoteDir = await rc.remotely(() => require('electron').app.getPath('userData'));
        expect(remoteDir).toBe(customDir);

        await runCleanupFunctions(getSpecTimeout());

        expect(rc.process.exitCode !== null || rc.process.signalCode !== null).toBe(true);
        expect(fs.existsSync(customDir)).toBe(true);
      } finally {
        try {
          await runCleanupFunctions(getSpecTimeout());
        } finally {
          await removeTempDir(customDir);
        }
      }
    });
  });
});
