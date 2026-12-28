const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { app, BrowserWindow, session } = require('electron');

const EXT_DIR = path.join(__dirname, 'extension');

function startLocalhostServer() {
  return new Promise((resolve, reject) => {
    const testHtml = fs.readFileSync(path.join(EXT_DIR, 'test.html'), 'utf8');
    const testJs = fs.readFileSync(path.join(EXT_DIR, 'test.js'), 'utf8');

    const server = http.createServer((req, res) => {
      if (req.url === '/test.js') {
        res.writeHead(200, { 'Content-Type': 'application/javascript' });
        res.end(testJs);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(testHtml);
    });

    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, url: `http://localhost:${addr.port}/test.html` });
    });
  });
}

function logResult(label, op, result) {
  if (result.ok) {
    console.log(`[${label}] ${op}: OK (id=${result.id})`);
  } else {
    console.log(
      `[${label}] ${op}: ERROR name=${result.error.name} message=${JSON.stringify(result.error.message)}`
    );
  }
}

async function runSuiteOnUrl(url, label, authenticatorOptions) {
  const win = new BrowserWindow({
    show: false,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
    },
  });

  const dbg = win.webContents.debugger;
  dbg.attach('1.3');
  await dbg.sendCommand('WebAuthn.enable');
  const { authenticatorId } = await dbg.sendCommand(
    'WebAuthn.addVirtualAuthenticator',
    { options: authenticatorOptions }
  );

  try {
    await win.loadURL(url);
    const summary = await win.webContents.executeJavaScript(
      'window.__runWebAuthnChecks()'
    );
    console.log(`\n=== ${label} ===`);
    console.log(`origin=${summary.origin} rpId=${summary.rpId}`);
    logResult(label, 'credentials.create', summary.create);
    logResult(label, 'credentials.get', summary.get);
  } finally {
    await dbg.sendCommand('WebAuthn.removeVirtualAuthenticator', {
      authenticatorId,
    }).catch(() => {});
    dbg.detach();
    win.destroy();
  }
}

app.whenReady().then(async () => {
  let server;
  try {
    const ext = await session.defaultSession.extensions.loadExtension(EXT_DIR);
    const extUrl = `chrome-extension://${ext.id}/test.html`;

    const control = await startLocalhostServer();
    server = control.server;

    const authenticators = [
      {
        name: 'internal',
        options: {
          protocol: 'ctap2',
          transport: 'internal',
          hasResidentKey: true,
          hasUserVerification: true,
          isUserVerified: true,
        },
      },
      {
        name: 'usb',
        options: {
          protocol: 'ctap2',
          transport: 'usb',
          hasResidentKey: true,
          hasUserVerification: true,
          isUserVerified: true,
        },
      },
    ];

    for (const auth of authenticators) {
      await runSuiteOnUrl(extUrl, `extension/${auth.name}`, auth.options);
      await runSuiteOnUrl(control.url, `localhost/${auth.name}`, auth.options);
    }
  } catch (err) {
    console.error('Repro runner failed:', err);
    process.exitCode = 1;
  } finally {
    if (server) server.close();
    app.quit();
  }
});
