const { app, BrowserWindow } = require('electron');

// The first instance stays open. The spec reads the startup ID of its window
// and then ends it.
if (app.requestSingleInstanceLock()) {
  app.whenReady().then(() => {
    const w = new BrowserWindow({ width: 300, height: 200 });
    app.on('second-instance', () => w.focus());
    console.log(`window ${w.getNativeWindowHandle().readUInt32LE()}`);
  });
} else {
  app.exit(1);
}
