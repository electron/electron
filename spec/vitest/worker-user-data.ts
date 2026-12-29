// Naming convention for per-worker Electron userData directories, shared
// between spec/index.js (which assigns each worker its profile directory)
// and specs that spawn nested vitest runs and remove their profiles on
// teardown.
const WORKER_USER_DATA_MARKER = '-worker-';

export function getWorkerId(env: NodeJS.ProcessEnv = process.env, pid: number = process.pid): string {
  return env.ELECTRON_SPEC_WORKER_ID || String(pid);
}

export function workerUserDataPath(baseUserData: string, workerId: string): string {
  return `${baseUserData}${WORKER_USER_DATA_MARKER}${workerId}`;
}

export function baseUserDataPath(workerUserData: string, workerId: string): string {
  const suffix = `${WORKER_USER_DATA_MARKER}${workerId}`;
  if (workerUserData.endsWith(suffix)) {
    return workerUserData.slice(0, -suffix.length);
  }
  const markerIndex = workerUserData.lastIndexOf(WORKER_USER_DATA_MARKER);
  return markerIndex === -1 ? workerUserData : workerUserData.slice(0, markerIndex);
}
