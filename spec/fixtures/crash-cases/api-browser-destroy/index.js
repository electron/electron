const { app, BrowserWindow, WebContentsView } = require('electron');

const { expect } = require('../../../lib/vitest-cjs.cjs');

function createWindow() {
  // Create the browser window.
  const mainWindow = new BrowserWindow({
    width: 800,
    height: 600,
    webPreferences: {
      nodeIntegration: true
    }
  });
  const view = new WebContentsView();
  mainWindow.contentView.addChildView(view);
  view.webContents.destroy();
  view.setBounds({ x: 0, y: 0, width: 0, height: 0 });
  const bounds = view.getBounds();
  expect(bounds).toEqual({ x: 0, y: 0, width: 0, height: 0 });
  view.setBackgroundColor('#56cc5b10');
}

app.on('ready', () => {
  createWindow();
  setTimeout(() => app.quit());
});
