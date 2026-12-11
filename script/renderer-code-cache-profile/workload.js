'use strict';

// Representative Node-enabled renderer workload used to gather the set of
// commonly used Node.js built-ins for build/renderer_code_cache_builtins.txt.
const childProcess = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');

const EXTRA_COMMON_MODULES = [
  'node:fs/promises',
  'node:original-fs',
  'node:original-fs/promises',
  'node:events',
  'node:util',
  'node:url',
  'node:stream',
  'node:stream/promises',
  'node:https',
  'node:net',
  'node:tls',
  'node:dns',
  'node:worker_threads',
  'node:readline',
  'node:string_decoder',
  'node:buffer',
  'node:querystring',
  'node:assert',
  'node:timers/promises',
  'node:perf_hooks',
  'node:async_hooks',
  'node:v8',
  'node:vm',
  'node:module',
  'node:process',
  'node:tty',
  'node:diagnostics_channel',
  'node:util/types',
  'node:stream/web'
];

for (const mod of EXTRA_COMMON_MODULES) {
  require(mod);
}

async function run() {
  await fs.promises.readFile(__filename);
  await new Promise((resolve, reject) => {
    const stream = fs.createReadStream(__filename);
    stream.resume();
    stream.on('end', resolve);
    stream.on('error', reject);
  });
  process.stdout.write('');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'electron-cc-profile-'));
  fs.rmdirSync(tmpDir);

  crypto.randomUUID();
  crypto.createHash('sha256').update('x').digest('hex');
  zlib.gzipSync('hello');

  // Platform-neutral subprocess check: run Electron itself in Node mode with
  // NODE_DEBUG_NATIVE stripped and stdio ignored so the child process does not
  // emit CODE_CACHE lines into the renderer's profile stream.
  const childEnv = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
  delete childEnv.NODE_DEBUG_NATIVE;
  childProcess.execFileSync(process.execPath, ['-e', ''], {
    env: childEnv,
    stdio: 'ignore',
    timeout: 15_000
  });

  const server = http.createServer((_req, res) => res.end('ok'));
  await new Promise((resolve, reject) => {
    const onError = (err) => reject(err);
    server.once('error', onError);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', onError);
      resolve();
    });
  });
  try {
    const { port } = server.address();
    await new Promise((resolve, reject) => {
      const req = http.get(`http://127.0.0.1:${port}/`, (res) => {
        res.resume();
        res.on('end', resolve);
        res.on('error', reject);
      });
      req.on('error', reject);
    });
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

module.exports = run;
