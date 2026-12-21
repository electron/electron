// A vitest pool whose workers are Electron browser processes instead of Node
// child processes, so that specs run in the Electron main process exactly as
// they did under the mocha runner. Each worker is `electron spec/
// --vitest-worker`; spec/index.js does the usual pre-`ready` setup and then
// hands the process to vitest's worker runtime (spec/vitest/worker.ts), which
// talks to this side over the Node IPC channel.

import * as childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import * as path from 'node:path';

import { deserialize, serialize, WORKER_READY_MESSAGE } from './ipc-serialization.ts';

import type { PoolOptions, PoolRunnerInitializer, PoolWorker, Vitest, WorkerRequest } from 'vitest/node';

export interface ElectronPoolOptions {
  /** Path to the Electron executable that runs the specs. */
  electronPath: string;
  /** The spec app directory passed to Electron (contains package.json/index.js). */
  specDir: string;
  /** Extra command line switches for every worker (e.g. --no-sandbox in CI containers). */
  electronArgs?: string[];
  /**
   * A wrapper to launch Electron through, e.g. ['python3', 'dbus_mock.py'].
   * The Electron path and its arguments are appended.
   */
  launcher?: string[];
  /**
   * Start a worker only once every Electron process this pool started before
   * it has exited, so the worker has the machine to itself (the 'serial'
   * project).
   */
  exclusive?: boolean;
  /**
   * How long a worker may take to quit once vitest has told it to stop. After
   * half of it the worker gets SIGTERM, after all of it SIGKILL, and whatever
   * it had yet to print or report is lost. A worker already past its message
   * loop, such as one printing a sanitizer report at exit, dies at the SIGTERM,
   * so it gets only half. Defaults to 5 seconds.
   */
  quitTimeout?: number;
}

const QUIT_TIMEOUT = 5_000;
// Time for Electron to start and reach app 'ready' (sanitizer builds are slow).
const START_TIMEOUT = 3 * 60_000;
// How long to wait for a stopped worker's output pipes to drain; a process
// the worker leaked can hold them open indefinitely.
const FLUSH_TIMEOUT = 5_000;

let nextWorkerId = 1;

// Exit of every Electron worker started so far that has not exited yet. vitest
// starts stopping a finished file's worker but does not wait for it before
// giving the next file to a new one ("Runner terminations are started but not
// awaited until the end of full run"), so maxWorkers: 1 alone still lets a
// worker overlap the previous file's, and the parallel phase's, quitting
// Electron processes.
const liveWorkers = new Set<Promise<void>>();

// Track per Vitest instance whether unhandled errors have already been
// snapshotted for reporting (onCoverage / onTestRunEnd), so checkQuitExit()
// knows whether vitest.state.catchError() will still appear in the summary and
// reporters (JUnit, GitHub Actions) or must be logged directly.
interface RunState {
  runEnded: boolean;
}
type VitestWithReporters = Vitest & {
  reporters?: Array<{
    onTestRunStart?(): void;
    onCoverage?(): void;
    onTestRunEnd?(): void;
  }>;
};
const runStates = new WeakMap<NonNullable<VitestWithReporters['reporters']>, RunState>();

function getRunState(vitest: Vitest): RunState {
  const reporters = (vitest as VitestWithReporters).reporters;
  // Unknown Vitest layout: fall back to logging directly so errors are
  // never dropped silently.
  if (!Array.isArray(reporters)) return { runEnded: true };
  const existing = runStates.get(reporters);
  if (existing) return existing;
  const state: RunState = { runEnded: false };
  // Prepend so runEnded flips synchronously before any reporter's async
  // onTestRunEnd/onCoverage hook runs.
  reporters.unshift({
    onTestRunStart() {
      state.runEnded = false;
    },
    onCoverage() {
      state.runEnded = true;
    },
    onTestRunEnd() {
      state.runEnded = true;
    }
  });
  runStates.set(reporters, state);
  return state;
}

export function electronPool(poolOptions: ElectronPoolOptions): PoolRunnerInitializer {
  return {
    name: 'electron',
    createPoolWorker: (options) => new ElectronPoolWorker(options, poolOptions)
  };
}

class ElectronPoolWorker implements PoolWorker {
  name = 'electron';
  // Same as the forks pool: the worker reads specs from disk itself, so the
  // main process may serve it cached fs results.
  cacheFs = true;

  private child: childProcess.ChildProcess | undefined;
  private exited: Promise<void> | undefined;
  private stopped = false;
  // vitest has told the worker to quit (see checkQuitExit()).
  private quitRequested = false;
  // The spec files vitest last gave the worker, for checkQuitExit()'s report.
  private files: string[] = [];
  private readonly errors = new EventEmitter();
  private readonly env: Partial<NodeJS.ProcessEnv>;
  private readonly stdout: NodeJS.WritableStream;
  private readonly stderr: NodeJS.WritableStream;
  private readonly id = nextWorkerId++;
  private readonly electron: ElectronPoolOptions;
  private readonly vitest: Vitest;
  private readonly runState: RunState;

  constructor(options: PoolOptions, electron: ElectronPoolOptions) {
    this.electron = electron;
    this.vitest = options.project.vitest;
    this.runState = getRunState(this.vitest);
    this.env = options.env;
    this.stdout = options.project.vitest.logger.outputStream;
    this.stderr = options.project.vitest.logger.errorStream;
  }

  on(event: string, callback: (arg: any) => void): void {
    if (event === 'error') this.errors.on('error', callback);
    else this.proc.on(event, callback);
  }

  off(event: string, callback: (arg: any) => void): void {
    if (event === 'error') this.errors.off('error', callback);
    else this.child?.off(event, callback);
  }

  send(message: WorkerRequest): void {
    if (message.type === 'run' || message.type === 'collect') {
      this.files = message.context.files.map((file) => file.filepath);
    } else if (message.type === 'stop') {
      this.quitRequested = true;
    }
    this.proc.send(serialize(message), (error) => {
      if (error && !this.quitRequested) this.emitError(error);
    });
  }

  deserialize(data: unknown): unknown {
    return deserialize(data);
  }

  async start(): Promise<void> {
    if (this.child) return;

    if (this.electron.exclusive) {
      // stop() SIGKILLs a worker that has not quit after quitTimeout, so this
      // wait is bounded.
      await Promise.all(liveWorkers);
      // stop() may have been called while waiting (a cancelled run); starting
      // Electron now would leave it running with nobody to stop it.
      if (this.stopped) throw new Error('The Electron spec worker was stopped before it started.');
    }

    const env: NodeJS.ProcessEnv = {
      ...this.env,
      ELECTRON_SPEC_WORKER_ID: `${this.env.ELECTRON_SPEC_WORKER_ID_PREFIX ?? ''}${this.id}`
    };
    // Whatever the CLI's environment says, the workers must be real browser
    // processes.
    delete env.ELECTRON_RUN_AS_NODE;

    // Chromium truncates its --log-file on startup, so workers cannot share
    // one; give each its own next to the requested path.
    const electronArgs = (this.electron.electronArgs ?? []).map((arg) =>
      arg.startsWith('--log-file=') ? arg.replace(/(\.[^./\\]+)?$/, (ext) => `.worker-${this.id}${ext}`) : arg
    );
    const [command, ...prefix] = [
      ...(this.electron.launcher ?? []),
      this.electron.electronPath,
      this.electron.specDir,
      '--vitest-worker',
      ...electronArgs
    ];
    const child = childProcess.spawn(command, prefix, {
      cwd: path.dirname(this.electron.specDir),
      env,
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      serialization: 'json',
      // Lead a process group so that anything a spec spawned and leaked can be
      // reaped together with the worker (see stop()).
      detached: process.platform !== 'win32'
    });
    this.child = child;
    child.on('error', this.emitError);
    const exited = new Promise<void>((resolve) => {
      child.once('exit', () => resolve());
      // A child that failed to spawn never emits 'exit'.
      child.once('error', () => child.pid === undefined && resolve());
    });
    this.exited = exited;
    liveWorkers.add(exited);
    exited.then(() => liveWorkers.delete(exited));

    // The logger streams are shared by every worker; one worker ending must
    // not end them for the others.
    this.stdout.setMaxListeners(1 + this.stdout.getMaxListeners());
    this.stderr.setMaxListeners(1 + this.stderr.getMaxListeners());
    child.stdout!.pipe(this.stdout, { end: false });
    child.stderr!.pipe(this.stderr, { end: false });

    // vitest posts its 'start' request as soon as this resolves. Electron only
    // attaches the worker runtime once the app is ready, so wait for it to say
    // so rather than relying on the IPC channel buffering the request.
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        child.off('message', onMessage);
        child.off('exit', onExit);
        child.off('error', onError);
      };
      const onMessage = (message: unknown) => {
        if (message !== WORKER_READY_MESSAGE) return;
        cleanup();
        resolve();
      };
      const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
        cleanup();
        reject(new Error(`Electron spec worker exited before it was ready (code ${code}, signal ${signal})`));
      };
      const onError = (error: Error) => {
        cleanup();
        reject(error);
      };
      const timer = setTimeout(() => {
        cleanup();
        this.killGroup(child);
        reject(new Error(`Electron spec worker did not become ready within ${START_TIMEOUT / 1000}s`));
      }, START_TIMEOUT);
      child.on('message', onMessage);
      child.once('exit', onExit);
      child.once('error', onError);
    });
  }

  // Kills the worker and, outside Windows, whatever else is left in its
  // process group (a fixture app a spec leaked, say).
  private killGroup(child: childProcess.ChildProcess) {
    try {
      if (process.platform !== 'win32' && child.pid !== undefined) process.kill(-child.pid, 'SIGKILL');
      else child.kill('SIGKILL');
    } catch {
      // Nothing left, which is the normal case.
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    const child = this.child;
    if (!child) return;
    this.child = undefined;

    // The worker calls app.quit() once vitest has told it to stop; only step in
    // if that does not happen. Clamp non-finite/oversized values so setTimeout
    // cannot overflow Node's 32-bit timer limit and fire after 1ms.
    const rawQuitTimeout = this.electron.quitTimeout;
    const quitTimeout =
      rawQuitTimeout !== undefined && Number.isFinite(rawQuitTimeout) && rawQuitTimeout > 0
        ? Math.min(rawQuitTimeout, 2_147_483_647)
        : QUIT_TIMEOUT;
    const sentSignals = new Set<NodeJS.Signals>();
    const sigterm = setTimeout(() => {
      if (child.kill()) sentSignals.add('SIGTERM');
    }, quitTimeout / 2);
    const sigkill = setTimeout(() => {
      if (child.kill('SIGKILL')) sentSignals.add('SIGKILL');
    }, quitTimeout);
    await this.exited;
    clearTimeout(sigterm);
    clearTimeout(sigkill);
    // Do not let anything a spec leaked outlive the file.
    this.killGroup(child);

    // Give the pipes a moment to drain, but no more: a process that escaped
    // the group could otherwise hold them open for the rest of the run.
    let flushTimer: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.all([streamFlushed(child.stdout!), streamFlushed(child.stderr!)]),
      new Promise((resolve) => {
        flushTimer = setTimeout(resolve, FLUSH_TIMEOUT);
      })
    ]);
    clearTimeout(flushTimer);
    child.stdout!.destroy();
    child.stderr!.destroy();
    child.stdout!.unpipe(this.stdout);
    child.stderr!.unpipe(this.stderr);
    this.stdout.setMaxListeners(this.stdout.getMaxListeners() - 1);
    this.stderr.setMaxListeners(this.stderr.getMaxListeners() - 1);

    this.checkQuitExit(child, sentSignals);
  }

  // vitest stops watching for the worker's exit once it has told the worker
  // to quit, so on its own a worker that crashes or exits with an error code
  // while quitting does not fail the run. Report that here, after stdio has
  // drained so the message does not interleave with the worker's crash output.
  // A worker that stop() had to kill is not reported: see quitTimeout.
  private checkQuitExit(child: childProcess.ChildProcess, sentSignals: ReadonlySet<NodeJS.Signals>) {
    const code = child.exitCode;
    const signal = child.signalCode;
    if (!this.quitRequested || (!signal && !code)) return;
    if (
      (sentSignals.has('SIGTERM') && (signal === 'SIGTERM' || code === 128 + 15)) ||
      (sentSignals.has('SIGKILL') && signal === 'SIGKILL')
    ) {
      return;
    }
    const status = signal
      ? `signal ${signal}`
      : `exit code ${process.platform === 'win32' ? `0x${code!.toString(16)}` : code}`;
    const files = this.files.map((file) => path.relative(this.vitest.config.root, file)).join(', ');
    const error = new Error(
      `Electron spec worker ${this.id} (pid ${child.pid}) exited with ${status} while quitting` +
        (files ? ` after running ${files}` : '')
    );
    if (!this.runState.runEnded) {
      // onTestRunEnd has not snapshotted unhandled errors yet, so this error
      // will appear in the summary and reporters (JUnit, GitHub Actions).
      Object.assign(error, { VITEST_TEST_PATH: this.files[0] });
      this.vitest.state.catchError(error, 'Teardown Error');
    } else {
      // The summary has already started or been printed.
      this.vitest.logger.error(`\n${error.message}\n`);
    }
    // Fails the run however the summary turns out.
    if (!process.exitCode) process.exitCode = 1;
  }

  private readonly emitError = (error: Error): void => {
    if (!this.stopped && this.errors.listenerCount('error') > 0) this.errors.emit('error', error);
  };

  private get proc(): childProcess.ChildProcess {
    if (!this.child) {
      throw new Error('The Electron spec worker was torn down or never started.');
    }
    return this.child;
  }
}

function streamFlushed(stream: NodeJS.ReadableStream): Promise<void> {
  return new Promise((resolve) => {
    if ((stream as any).readableEnded || (stream as any).destroyed) return resolve();
    stream.once('end', () => resolve());
    stream.once('close', () => resolve());
  });
}
