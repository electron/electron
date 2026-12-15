// Operations whose completion depends on Electron driving the uv loop. Each
// calls done() (or fail()) from the callback that completes it; `expect` is the
// built-in delay to subtract from the measured latency and `budget` the slack
// allowed on top of it. `deferred` ops go through a promise reaction or
// process.nextTick, which Node.js holds back while another callback is still
// on the stack, e.g. inside a nested run loop; `continuation` ops start their
// uv work from a promise reaction, which a bound callback's caller only runs
// at the next task.
const cp = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const timers = require('node:timers');
const timersP = require('node:timers/promises');
const { MessageChannel } = require('node:worker_threads');
const zlib = require('node:zlib');

// One scratch directory per app run, shared with the renderer through env.
if (process.type === 'browser') {
  process.env.UV_WAKE_TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'uv-wake-'));
}
const watched = path.join(process.env.UV_WAKE_TMP, `watched-${process.type}`);
fs.writeFileSync(watched, '0');

// A live, referenced JavaScript timer far in the future, as any application
// has, so that each timer op below re-arms Node's already-active uv timer
// earlier rather than starting it, and only the deadline comparison sees it.
timers.setInterval(() => {}, 60_000);

// The other process touches the watched file or connects to a port on
// request, so that starting an op never wakes this process's loop itself.
let other = { touch: () => {}, stopTouch: () => {}, connect: () => {} };

const ops = {
  'timers.setTimeout': { expect: 50, run: (done) => timers.setTimeout(done, 50) },
  'timers/promises.setTimeout': { expect: 50, deferred: true, run: (done) => timersP.setTimeout(50).then(done) },
  // Unwrapped, so only a check after the microtask checkpoint notices it.
  'timers/promises.setTimeout from a promise continuation': {
    expect: 50,
    deferred: true,
    continuation: true,
    run: (done) => Promise.resolve().then(() => timersP.setTimeout(50).then(done))
  },
  setImmediate: { run: (done) => setImmediate(done) },
  'timers/promises.setImmediate': { deferred: true, run: (done) => timersP.setImmediate().then(done) },
  'process.nextTick': { deferred: true, run: (done) => process.nextTick(done) },
  'fs.readFile': { run: (done, fail) => fs.readFile(__filename, (e) => (e ? fail(e) : done())) },
  'fs.promises.readFile': { deferred: true, run: (done, fail) => fs.promises.readFile(__filename).then(done, fail) },
  // The other process writes the file, repeatedly, since kqueue (and Linux's
  // first inotify watch) only report writes made after the loop has registered
  // the watcher; so this measures how soon the watcher reached the kernel.
  // Windows IOCP binds the directory handle synchronously. registers: see main.js.
  'fs.watch': {
    registers: process.platform !== 'win32',
    run: (done, fail) => {
      const w = fs.watch(watched, () => done());
      w.on('error', fail);
      other.touch(watched);
      return () => {
        w.close();
        other.stopTouch(watched);
      };
    }
  },
  'crypto.pbkdf2': { run: (done, fail) => crypto.pbkdf2('pw', 'salt', 1, 16, 'sha256', (e) => (e ? fail(e) : done())) },
  // Completes through stream events, which are queued with process.nextTick.
  'zlib.deflate': { deferred: true, run: (done, fail) => zlib.deflate('x', (e) => (e ? fail(e) : done())) },
  // End-to-end Node.js net.Server listen (internally calls process.nextTick
  // for 'listening'); native uv_listen below tests an unwrapped socket watcher.
  'net.listen': {
    run: (done, fail) => {
      const server = net.createServer((sock) => {
        sock.destroy();
        done();
      });
      server.on('error', fail);
      // Without a host, listen() binds synchronously and address() is set.
      server.listen(0);
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        server.close();
        fail(new Error('net.listen did not bind a port'));
        return;
      }
      other.connect(addr.port);
      return () => server.close();
    }
  },
  'worker_threads.MessageChannel': {
    run: (done) => {
      const { port1, port2 } = new MessageChannel();
      port2.once('message', () => done());
      port1.postMessage(1);
      return () => {
        port1.close();
        port2.close();
      };
    }
  },
  'child_process.exit': {
    budget: 500,
    run: (done, fail) => {
      const child =
        process.platform === 'win32'
          ? cp.spawn('cmd.exe', ['/c', 'exit', '0'], { stdio: 'ignore' })
          : cp.spawn('/bin/sh', ['-c', 'exit 0'], { stdio: 'ignore' });
      child.on('error', fail);
      child.on('exit', () => done());
    }
  }
};

// Testing builds only: a raw uv timer started by native code from a Chromium
// task, with no JavaScript on the stack when it is started.
try {
  const testing = process._linkedBinding('electron_common_testing');
  ops['native uv_timer_start from a task'] = { expect: 20, run: (done) => testing.startUvTimerFromTask(20, done) };
  // uv_listen() straight from the calling frame; the other process connects.
  ops['native uv_listen'] = { registers: true, run: (done) => other.connect(testing.startUvListen(done)) };
} catch {}

for (const op of Object.values(ops)) {
  op.expect ??= 0;
  op.budget ??= 100;
}

const activeTouches = new Map();

function stopTouch(file) {
  const timer = activeTouches.get(file);
  if (timer) {
    timers.clearInterval(timer);
    activeTouches.delete(file);
  }
}

// Writes straight away and then every 10 ms for half a second (or until
// stopped / the directory is gone) using libuv timers, which each process's
// own loop serves on time.
function touchRepeatedly(file) {
  stopTouch(file);
  let n = 0;
  const touch = () => {
    try {
      fs.writeFileSync(file, String(n));
    } catch {
      n = 50;
    }
    if (n++ >= 50) stopTouch(file);
  };
  const timer = timers.setInterval(touch, 10);
  activeTouches.set(file, timer);
  touch();
}

function wireOtherProcess(ipc, send) {
  ipc.on('uv-wake:touch', (_e, file) => touchRepeatedly(file));
  ipc.on('uv-wake:stop-touch', (_e, file) => stopTouch(file));
  ipc.on('uv-wake:connect', (_e, port) => {
    net.connect(port, '127.0.0.1').on('error', () => {});
  });
  other = {
    touch: (file) => send('uv-wake:touch', file),
    stopTouch: (file) => send('uv-wake:stop-touch', file),
    connect: (port) => send('uv-wake:connect', port)
  };
}

// Runs one op behind |trigger| and resolves with latency in ms beyond
// op.expect, 'no-trigger', 'timeout', or 'error: ...'. |after(ms, fn)|
// schedules a cancellable Blink timer and returns its cancel callback.
function measure(trigger, opName, after, watchdogMs, onSettle) {
  const op = ops[opName];
  return new Promise((resolve) => {
    let triggered = false;
    let settled = false;
    let cancelNotTriggered = () => {};
    let cancelOpTimeout = () => {};
    let cancelTrigger = null;
    let cancelOp = null;

    const finish = (value) => {
      if (settled) return;
      triggered = true;
      settled = true;
      cancelNotTriggered();
      cancelOpTimeout();
      cancelTrigger?.();
      cancelOp?.();
      onSettle?.();
      resolve(value);
    };

    cancelNotTriggered = after(watchdogMs, () => finish('no-trigger'));

    const cleanup = trigger(
      () => {
        if (triggered) return;
        triggered = true;
        cancelNotTriggered();
        const t0 = performance.now();
        cancelOpTimeout = after(watchdogMs, () => {
          // Kick the loop so a stuck op has a chance to drain, but do not wait.
          process.activateUvLoop();
          finish('timeout');
        });
        try {
          const opCleanup = op.run(
            () => finish(performance.now() - t0 - op.expect),
            (err) => finish(`error: ${err && err.message}`)
          );
          if (typeof opCleanup === 'function') {
            if (settled) opCleanup();
            else cancelOp = opCleanup;
          }
        } catch (err) {
          finish(`error: ${err && err.message}`);
        }
      },
      () => finish('no-trigger'),
      () => settled
    );
    if (cleanup === false) {
      finish('no-trigger');
    } else if (typeof cleanup === 'function') {
      if (settled) cleanup();
      else cancelTrigger = cleanup;
    }
  });
}

module.exports = {
  ops,
  measure,
  wireOtherProcess,
  cleanup: () => {
    for (const file of [...activeTouches.keys()]) stopTouch(file);
    fs.rmSync(process.env.UV_WAKE_TMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
};
