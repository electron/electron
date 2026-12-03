const { app, BrowserWindow } = require('electron');

// The mock portal cancels a request about a second after receiving it. A
// dialog shown by this process is answered by nobody, so the pick is still
// pending after this long.
const PICK_TIMEOUT_MS = 3000;

app.whenReady().then(async () => {
  const w = new BrowserWindow({ show: false });
  await w.loadURL('about:blank');

  // Clicks a new file input with a user gesture and resolves with how the
  // pick ended.
  const result = await w.webContents.executeJavaScript(
    `new Promise((resolve) => {
      const input = document.createElement('input');
      input.type = 'file';
      input.onchange = () => resolve('picked');
      input.oncancel = () => resolve('cancelled');
      document.body.appendChild(input);
      input.click();
      setTimeout(() => resolve('pending'), ${PICK_TIMEOUT_MS});
    })`,
    true
  );

  process.stdout.write(`pick: ${result}\n`);
  process.stdout.end();

  app.exit(0);
});
