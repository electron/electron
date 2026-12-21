const { app, BrowserWindow } = require('electron');

const path = require('node:path');

// Starts a file pick as the first dialog of the app and prints how it ended.
//
//   --pick-with=input|picker    what starts the pick (default: input)
//   --pending-after=<ms>        report 'pending' if the pick has not ended by
//                               then; without it, wait for the pick to end
//   --late-required-version=<n> append --xdg-portal-required-version=<n> once
//                               the app is ready, instead of at launch

const picks = {
  input: `new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.onchange = () => resolve('picked');
    input.oncancel = () => resolve('cancelled');
    document.body.appendChild(input);
    input.click();
  })`,
  picker: `showOpenFilePicker().then(
    () => 'picked',
    (error) => error.name === 'AbortError' ? 'cancelled' : 'failed with ' + error.name
  )`
};

app.whenReady().then(async () => {
  const lateRequiredVersion = app.commandLine.getSwitchValue('late-required-version');
  if (lateRequiredVersion) {
    app.commandLine.appendSwitch('xdg-portal-required-version', lateRequiredVersion);
  }

  const w = new BrowserWindow({ show: false });
  await w.loadFile(path.join(__dirname, 'index.html'));

  const pick = picks[app.commandLine.getSwitchValue('pick-with') || 'input'];
  const results = [w.webContents.executeJavaScript(pick, true)];

  // The mock portal answers a request about a second after receiving it. A
  // dialog shown by this process is answered by nobody.
  const pendingAfter = app.commandLine.getSwitchValue('pending-after');
  if (pendingAfter) {
    results.push(new Promise((resolve) => setTimeout(() => resolve('pending'), Number(pendingAfter))));
  }

  process.stdout.write(`pick: ${await Promise.race(results)}\n`);
  process.stdout.end();

  app.exit(0);
});
