const { app, BrowserWindow } = require('electron');

const path = require('node:path');
const { setTimeout } = require('node:timers/promises');

app.whenReady().then(async () => {
  const w = new BrowserWindow({ show: false });
  await w.loadFile(path.join(__dirname, '..', '..', 'pages', 'datalist-text.html'));
  w.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Tab' });

  for (const keyCode of 'clap') {
    w.webContents.sendInputEvent({ type: 'char', keyCode });
    await setTimeout(100);
  }

  w.close();
});

app.on('window-all-closed', () => {
  app.quit();
});
