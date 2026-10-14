import { app } from 'electron/main';

import * as fs from 'node:fs';
import * as path from 'node:path';

// A minimal spec worker app for spec/vitest-pool.spec.ts: the Electron pool
// starts it, and it hands itself to vitest's worker runtime once ready, as
// spec/index.js does.

// The pool makes each worker lead its own process group, out of reach of the
// outer run's cleanup, so record it for spec/vitest-pool.spec.ts to kill if
// this run times out. A worker that quits removes its record, so that the spec
// never signals its pid after the system may have reused it.
const tmpDir = process.env.ELECTRON_SPEC_FIXTURE_TMP_DIR;
// Keep each worker's profile isolated inside tmpDir so concurrent fixture
// workers do not contend on the host's default userData directory.
app.setPath('userData', path.join(tmpDir, `user-data-${process.pid}`));

const pidFile = path.join(tmpDir, `worker-${process.pid}.pid`);
fs.writeFileSync(pidFile, '');
process.on('exit', () => fs.rmSync(pidFile, { force: true }));

app
  .whenReady()
  .then(() => import('../../../vitest/worker.ts'))
  .catch((err) => {
    console.error(err);
    fs.rmSync(pidFile, { force: true });
    app.exit(1);
  });
