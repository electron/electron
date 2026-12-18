# Writing specs

## Unhandled rejections and async listeners

- Vitest fails the run on any unhandled promise rejection in the main process.
  Always `await` promises returned by `executeJavaScript()`, `loadURL()` /
  `loadFile()` (when inside an `async` helper), `remotely()`, and `once()`.
- When a test intentionally aborts, closes, or crashes a window or remote app
  while a call such as `executeJavaScript()` or `remotely()` is in flight,
  either assert on the rejection (`await expect(p).rejects.toThrow(...)`) or
  explicitly attach `.catch(() => {})` before triggering teardown. If asserting
  later with `expect(promise).rejects`, attach the expectation before awaiting
  the action that causes the rejection.
- Never pass an `async` callback to an EventEmitter `.on()` / `.once()` or
  `setTimeout()`. A rejection or failed `expect()` inside it is not awaited by
  the emitter and becomes an unhandled rejection; `await once(emitter, event)`
  in the test body instead.

## Child processes and stdio

- Never call `expect()` inside a stream or event listener (`'data'`, `'message'`,
  `'exit'`). A failing assertion there is an uncaught exception, not a test
  failure: the spec runner exits with no summary and no JUnit file, and the whole
  shard goes red with nothing to point at. Collect what you need in the listener,
  and assert in the test body after `await`ing whatever you are waiting for.
- Wait for the output you expect, not for `'exit'`. A chunk the child wrote
  just before exiting can still be in the pipe when `'exit'` fires and only be
  delivered afterwards. Accumulate output until the expected pattern appears
  (see `outputUntil` in `api-utility-process.spec.ts`), then assert on it.
- Don't assert on the first chunk from a pipe. stdout and stderr race, and a
  stray warning on stderr (a `net/dns` config warning, a GPU message) can land
  before the line you want. Match a pattern against the accumulated output.
- Register every forked child with `deferKillUtilityProcess` (or `defer` a kill
  for `child_process` children) right after creating it. If the expected output
  never arrives the test fails on its timeout and the code path that would
  have killed the child is never reached; the global `afterEach` then reaps it.
  A leaked child holds its ports (`--inspect=<port>`) and breaks the in-job
  retry of the same test.
- Only kill a child that is still running (`child.pid` is set). Killing and then
  `await once(child, 'exit')` on a child that already exited hangs until the
  test times out.

## Several spec files run at once

- The runner starts several Electron processes and gives each one spec file at
  a time, so other windows, from other processes, exist while a test runs.
  A test that needs OS-level focus, reads or writes the system clipboard,
  captures the screen, registers global shortcuts, moves the real mouse, or
  talks to the mocked D-Bus services must be inside a suite declared with
  `describe(title, { tags: ['serial'] }, fn)` (or `it(title, { tags:
  ['serial'] }, fn)`); those run afterwards, one file at a time, with nothing
  else on screen.
- Each process has its own `userData` directory; do not assume the default
  path, ask `app.getPath('userData')`. `startRemoteControlApp()` likewise gives
  each child its own temporary `--user-data-dir`; tests that restart it to
  check persistence across launches must pass an explicit
  `--user-data-dir=<path>` (via `createTempDir()`) so the restarts share one
  profile.

## Garbage collection and C++ heap (`cppgc`)

- Prefer `collectGarbage()` from `spec/lib/heapsnapshot-helpers.js` (or
  `await v8Util.requestGarbageCollectionForTesting({ execution: 'async' })`)
  over `setTimeout(0)` + synchronous `v8Util.requestGarbageCollectionForTesting()`.
- Only use synchronous version when a test specifically requires collection to
  happen within the current task before yielding to the event loop (or on a Node
  worker thread where no Chromium `SequencedTaskRunner` is bound).
