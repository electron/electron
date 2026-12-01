const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

// Exercise the CLI without provisioning a printer, generating types,
// building native fixtures, or launching Electron.
const { spawn } = childProcess;
const { existsSync } = fs;
fs.existsSync = (file) => file === path.resolve(__dirname, '../../../electron.d.ts') || existsSync(file);
process.env.ELECTRON_TEST_PRINTER_NAME = 'test';

childProcess.spawnSync = () => {
  throw new Error('Unexpected spec setup subprocess');
};
childProcess.spawn = (_command, args, options) => {
  assert(args.some((arg) => path.basename(arg) === 'vitest.mjs'));
  console.log(
    JSON.stringify({
      electronPath: options.env.ELECTRON_SPEC_ELECTRON_PATH,
      keepRunningInstances: options.env.ELECTRON_SPEC_KEEP_RUNNING_INSTANCES,
      skipHeaderAddons: options.env.ELECTRON_SKIP_ELECTRON_HEADER_ADDON_SPECS,
      workerArgs: options.env.ELECTRON_SPEC_WORKER_ARGS
    })
  );
  return spawn(process.execPath, ['--eval', ''], options);
};
