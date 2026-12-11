'use strict';

// Minimal Electron fixture spawned by script/generate-renderer-code-cache-profile.mjs
// under NODE_DEBUG_NATIVE=CODE_CACHE. Emits process._rawDebug markers on stderr
// around the Node-enabled renderer's lifetime so the caller collects only
// built-ins compiled inside the renderer process (startup + common workload).
const { app, BrowserWindow } = require('electron');

const path = require('node:path');

app.on('window-all-closed', () => {});

const BEGIN_MARKER = 'RENDERER_CODE_CACHE_PROFILE_BEGIN';
const READY_MARKER = 'RENDERER_CODE_CACHE_PROFILE_RENDERER_READY';
const END_MARKER = 'RENDERER_CODE_CACHE_PROFILE_END';

const WORKLOAD_PATH = path.join(__dirname, 'workload.js');

async function main() {
  await app.whenReady();

  // Warm up main-process BrowserWindow creation with a sandboxed window (no
  // Node.js environment) so any lazy main-process Node built-in loads happen
  // before BEGIN_MARKER.
  const warmup = new BrowserWindow({
    show: false,
    webPreferences: {
      sandbox: true,
      nodeIntegration: false,
      contextIsolation: true
    }
  });
  await warmup.loadURL('data:text/html,<title>warmup</title>');
  warmup.destroy();

  // Marker before spawning the Node-enabled renderer captures all ~145 Node
  // built-ins compiled during renderer bootstrap as well as the workload.
  process._rawDebug(BEGIN_MARKER);

  const win = new BrowserWindow({
    show: false,
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false,
      sandbox: false
    }
  });
  await win.loadURL('data:text/html,<title>renderer-code-cache-profile</title>');
  await win.webContents.executeJavaScript(`(async () => {
    process._rawDebug(${JSON.stringify(READY_MARKER)});
    await require(${JSON.stringify(WORKLOAD_PATH)})();
    process._rawDebug(${JSON.stringify(END_MARKER)});
  })()`);
  win.destroy();
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => {
    app.exit(process.exitCode || 0);
  });
