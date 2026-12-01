const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const { syncBuiltinESMExports } = require('node:module');
const os = require('node:os');
const path = require('node:path');
const { describe, it } = require('node:test');

const runnerPath = path.resolve(__dirname, '..', 'spec-runner.js');
const stubPath = path.join(__dirname, 'fixtures', 'stub-spec-runner.js');

function runSpecRunner(args, cwd) {
  const env = { ...process.env };
  delete env.ELECTRON_SPEC_KEEP_RUNNING_INSTANCES;
  return childProcess.spawnSync(process.execPath, ['--require', stubPath, runnerPath, ...args], {
    cwd,
    encoding: 'utf8',
    env
  });
}

describe('spec-runner --electronPath', () => {
  it('passes a relative executable path with spaces to Vitest as an absolute path', (t) => {
    const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'electron-spec-runner-')));
    t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
    const filename = 'ci Electron.exe';
    const executable = path.join(cwd, filename);
    fs.writeFileSync(executable, '', { mode: 0o755 });

    const result = runSpecRunner(['--electronPath', filename], cwd);

    assert.equal(result.status, 0, result.stderr);
    const invocation = result.stdout.split('\n').find((line) => line.startsWith('{'));
    assert.deepEqual(JSON.parse(invocation), {
      electronPath: executable,
      keepRunningInstances: '1',
      skipHeaderAddons: '1',
      workerArgs: ''
    });
  });

  it('leaves processes running when only their arguments match the Electron path', async (t) => {
    const { setup } = await import('../../spec/vitest/global-setup.js');
    const env = process.env;
    const platform = process.platform;
    const executable = '/ci-build/Electron';
    process.env = {
      ...env,
      ELECTRON_SPEC_ELECTRON_PATH: executable,
      ELECTRON_SPEC_KEEP_RUNNING_INSTANCES: '1'
    };
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    // Simulate pgrep finding a process that received the executable path as an argument.
    const lookup = t.mock.method(childProcess, 'spawnSync', () => ({ stdout: `${process.pid + 1}\n` }));
    const kill = t.mock.method(process, 'kill', () => {});
    syncBuiltinESMExports();
    t.after(() => {
      process.env = env;
      Object.defineProperty(process, 'platform', { value: platform });
      t.mock.restoreAll();
      syncBuiltinESMExports();
    });

    setup({ vitest: { logger: { log() {} } } });

    assert.equal(kill.mock.callCount(), 0);
    assert.equal(lookup.mock.callCount(), 0);
  });

  it('requires an executable path value', () => {
    const result = runSpecRunner(['--electronPath']);

    assert.equal(result.status, 1);
    assert.match(result.stderr, /--electronPath requires a single path/);
  });

  it('rejects a directory', () => {
    const result = runSpecRunner(['--electronPath', __dirname]);

    assert.equal(result.status, 1);
    assert.match(result.stderr, /--electronPath must point to an executable file/);
  });

  it('rejects a missing executable', () => {
    const missingPath = path.join(runnerPath, 'electron');
    const result = runSpecRunner(['--electronPath', missingPath]);

    assert.equal(result.status, 1);
    assert.match(result.stderr, /--electronPath must point to an executable file/);
  });

  it('rejects combining an executable path with a release version', () => {
    const result = runSpecRunner(['--electronPath', process.execPath, '--electronVersion', 'latest']);

    assert.equal(result.status, 1);
    assert.match(result.stdout, /--electronPath and --electronVersion cannot be used together/);
  });
});
