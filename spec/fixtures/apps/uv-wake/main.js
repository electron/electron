// Measures how long uv-backed operations take to complete when they are
// started from an otherwise idle process, per process type and per kind of
// JS entry that starts them. Prints a JSON array of
// { proc, context, op, budget, samples } where each sample is the latency in
// ms beyond the op's own delay, or a string describing a failure.
const { app, BrowserWindow, globalShortcut, ipcMain } = require('electron');

const fs = require('node:fs');
const path = require('node:path');

const { ops, measure, wireOtherProcess, cleanup } = require('./ops.js');

const arg = (name, fallback) => app.commandLine.getSwitchValue(name) || fallback;
const iterations = Number(arg('iterations', 3));
const watchdogMs = Number(arg('watchdog', 1000));
const outPath = arg('out', null);
const only = arg('only', null);
const procs = arg('procs', 'browser,renderer').split(',');
// Run the renderer cases from a preload in an isolated world instead of from
// the page's main world.
const isolated = app.commandLine.hasSwitch('isolated');

const rendererContexts = ['uv', 'task', 'microtask', 'raf', 'input-event'];

let w;
let nextId = 0;
const waiting = new Map();
const blinkTimers = new Map();
let pendingShortcut = null;
let pendingShortcutAbort = null;

ipcMain.on('uv-wake:result', (_e, id, value) => {
  waiting.get(id)?.(value);
  waiting.delete(id);
});
ipcMain.on('uv-wake:spawn-error', () => {
  const abort = pendingShortcutAbort;
  pendingShortcut = null;
  pendingShortcutAbort = null;
  abort?.();
});
ipcMain.on('uv-wake:timer-fire', (_e, id) => {
  const fn = blinkTimers.get(id);
  blinkTimers.delete(id);
  fn?.();
});
// Each process touches the other's watched file, or connects to the other's
// port, on request, so the requester's loop is not woken by the asking.
wireOtherProcess(ipcMain, (...args) => w.webContents.send(...args));

ipcMain.on('uv-wake:send-key', () => {
  w.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'A' });
  w.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'A' });
});

// Cancellable delay served by Blink in the renderer, so waiting on it does
// not itself give the browser's uv loop a reason to run.
const after = (ms, fn) => {
  const id = nextId++;
  blinkTimers.set(id, fn);
  w.webContents.send('uv-wake:timer-start', id, ms);
  return () => {
    if (blinkTimers.delete(id)) w.webContents.send('uv-wake:timer-cancel', id);
  };
};
const blinkDelay = (ms) => new Promise((resolve) => after(ms, resolve));

// Testing builds only.
const testing = (() => {
  try {
    return process._linkedBinding('electron_common_testing');
  } catch {
    return null;
  }
})();

const browserTriggers = {
  uv: (fn) => setImmediate(fn),
  task: (fn) => after(20, fn),
  microtask: (fn) => after(20, () => Promise.resolve().then(fn)),
  // A task run by a nested run loop entered from JavaScript, like an IPC
  // handled while a synchronous dialog is open.
  'nested-loop': (fn) => {
    if (!testing) return false;
    const cancel = after(20, fn);
    testing.runNestedLoopForTesting(watchdogMs + 200);
    return cancel;
  },
  // Work started by a JavaScript frame that then enters a nested run loop
  // itself, like a timer set right before a synchronous dialog.
  'started-then-nested': (fn, _abort, isSettled) => {
    if (!testing) return false;
    fn();
    if (!isSettled()) testing.runNestedLoopForTesting(watchdogMs + 200);
  },
  // JavaScript called from a platform event source rather than a task: the
  // way Electron emits its own events (tray, menu, window), and the way a
  // native module calls a stored function from its own OS callback.
  'native-event': (fn) => {
    if (!testing) return false;
    testing.invokeFromNativeSourceForTesting(fn, true);
  },
  'native-addon-call': (fn) => {
    if (!testing) return false;
    testing.invokeFromNativeSourceForTesting(fn, false);
  },
  // A native event while a nested run loop entered from JavaScript is open.
  'native-event-in-nested-loop': (fn) => {
    if (!testing) return false;
    testing.invokeFromNativeSourceForTesting(fn, true);
    testing.runNestedLoopForTesting(watchdogMs + 200);
  },
  // A gin callback run from the platform's key event dispatch. The key is
  // injected by a tool spawned from the renderer so that this process's loop
  // stays idle; yields no-trigger where that tool is unavailable.
  'native-shortcut': (fn, abort) => {
    pendingShortcut = fn;
    pendingShortcutAbort = abort;
    w.webContents.send('uv-wake:spawn', process.env.UV_WAKE_XDOTOOL || 'xdotool', ['key', 'F9']);
    return () => {
      if (pendingShortcut === fn) pendingShortcut = null;
      if (pendingShortcutAbort === abort) pendingShortcutAbort = null;
    };
  }
};

const meta = { platform: process.platform, isolated };

function runInBrowser(context, opName) {
  const op = ops[opName];
  // Node.js holds ticks and promise reactions while another of its callbacks is
  // on the stack, a bare call from native code runs no checkpoint at all, and
  // a handle that needs a loop run to reach the kernel, started from a native
  // event while JavaScript blocks in a nested loop, waits for that loop to end
  // (docs/breaking-changes.md).
  const nested = ['nested-loop', 'started-then-nested', 'native-event-in-nested-loop'].includes(context);
  const bareCall = context === 'native-addon-call' || context === 'native-shortcut';
  if (
    (nested && op.deferred) ||
    (bareCall && op.continuation) ||
    (context === 'native-event-in-nested-loop' && op.registers)
  ) {
    return Promise.resolve('skipped');
  }
  return measure(
    browserTriggers[context],
    opName,
    after,
    watchdogMs,
    nested ? () => testing?.quitNestedLoopForTesting() : null
  );
}

function runInRenderer(context, opName) {
  return new Promise((resolve) => {
    const id = nextId++;
    waiting.set(id, resolve);
    w.webContents.send('uv-wake:run', id, context, opName, watchdogMs);
  });
}

async function main() {
  await app.whenReady();
  const webPreferences = isolated
    ? {
        sandbox: false,
        contextIsolation: true,
        preload: path.join(__dirname, 'renderer.js'),
        backgroundThrottling: false
      }
    : { nodeIntegration: true, contextIsolation: false, backgroundThrottling: false };
  w = new BrowserWindow({ width: 300, height: 200, x: 0, y: 0, webPreferences });
  await w.loadFile(path.join(__dirname, 'index.html'));
  globalShortcut.register('F9', () => {
    const fn = pendingShortcut;
    pendingShortcut = null;
    pendingShortcutAbort = null;
    fn?.();
  });

  const results = [];
  const opNames = Object.keys(ops);
  const unavailableContexts = new Set();

  for (const [proc, contexts] of [
    ['browser', Object.keys(browserTriggers)],
    ['renderer', rendererContexts]
  ]) {
    if (!procs.includes(proc)) continue;
    for (const context of contexts) {
      const ctxKey = `${proc}:${context}`;
      for (const op of opNames) {
        if (only && !`${ctxKey}:${op}`.includes(only)) continue;
        const samples = [];
        if (unavailableContexts.has(ctxKey)) {
          samples.push('no-trigger');
        } else {
          for (let i = 0; i < iterations; i++) {
            const sample = proc === 'browser' ? await runInBrowser(context, op) : await runInRenderer(context, op);
            samples.push(typeof sample === 'number' ? Math.round(sample * 10) / 10 : sample);
            if (sample === 'no-trigger') {
              unavailableContexts.add(ctxKey);
              break;
            }
            if (sample === 'skipped') break;
            // Let the loop go quiet again before the next sample.
            await blinkDelay(20);
          }
        }
        const entry = { proc, context, op, budget: ops[op].budget, samples };
        results.push(entry);
        if (process.env.UV_WAKE_VERBOSE) console.error(JSON.stringify(entry));
      }
    }
  }

  const json = JSON.stringify({ meta, cases: results }, null, outPath ? 2 : 0);
  if (outPath) fs.writeFileSync(outPath, json);
  else fs.writeSync(1, json + '\n');
}

main()
  .then(
    () => 0,
    (err) => {
      console.error(err);
      return 1;
    }
  )
  .then((code) => {
    globalShortcut.unregisterAll();
    cleanup();
    app.exit(code);
  });
