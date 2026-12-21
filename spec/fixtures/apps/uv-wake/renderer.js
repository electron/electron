const { ipcRenderer } = require('electron');

const cp = require('node:child_process');
const path = require('node:path');

const { measure, wireOtherProcess } = require(path.join(__dirname, 'ops.js'));

wireOtherProcess(ipcRenderer, (...args) => ipcRenderer.send(...args));

// Cancellable Blink timer, which does not touch the uv loop.
const after = (ms, fn) => {
  const id = window.setTimeout(fn, ms);
  return () => window.clearTimeout(id);
};

const browserTimers = new Map();
ipcRenderer.on('uv-wake:timer-start', (_e, id, ms) => {
  browserTimers.set(
    id,
    window.setTimeout(() => {
      browserTimers.delete(id);
      ipcRenderer.send('uv-wake:timer-fire', id);
    }, ms)
  );
});
ipcRenderer.on('uv-wake:timer-cancel', (_e, id) => {
  window.clearTimeout(browserTimers.get(id));
  browserTimers.delete(id);
});

const triggers = {
  uv: (fn) => setImmediate(fn),
  task: (fn) => after(20, fn),
  microtask: (fn) => after(20, () => Promise.resolve().then(fn)),
  raf: (fn) => {
    let rafId = 0;
    const cancelTimer = after(20, () => {
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        fn();
      });
    });
    return () => {
      cancelTimer();
      if (rafId) cancelAnimationFrame(rafId);
    };
  },
  'input-event': (fn) => {
    const onKeyDown = () => fn();
    document.addEventListener('keydown', onKeyDown, { once: true });
    ipcRenderer.send('uv-wake:send-key');
    return () => document.removeEventListener('keydown', onKeyDown);
  }
};

ipcRenderer.on('uv-wake:run', (_e, id, context, opName, watchdogMs) => {
  measure(triggers[context], opName, after, watchdogMs).then((value) => {
    ipcRenderer.send('uv-wake:result', id, value);
  });
});

ipcRenderer.on('uv-wake:spawn', (_e, cmd, args) => {
  cp.spawn(cmd, args, { stdio: 'ignore' }).on('error', () => {
    ipcRenderer.send('uv-wake:spawn-error');
  });
});
