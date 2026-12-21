import { describe, expect, it } from 'vitest';

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { ciGpuArgs, defer, getSpecTimeout, isTestingBindingAvailable, spawnAndWait } from './lib/spec-helpers.ts';

const fixture = path.resolve(import.meta.dirname, 'fixtures', 'apps', 'uv-wake');

type Case = { proc: string; context: string; op: string; budget: number; samples: (number | string)[] };

const optionalContexts = new Set([
  'native-shortcut',
  ...(isTestingBindingAvailable()
    ? []
    : ['nested-loop', 'started-then-nested', 'native-event', 'native-addon-call', 'native-event-in-nested-loop'])
]);

async function runMatrix(args: string[] = []): Promise<Case[]> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uv-wake-spec-'));
  defer(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const out = path.join(tmpDir, 'results.json');
  const { code, stdout, stderr } = await spawnAndWait(
    process.execPath,
    [...ciGpuArgs, fixture, `--out=${out}`, `--iterations=${process.env.UV_WAKE_ITERATIONS || 3}`, ...args],
    { timeout: getSpecTimeout() - 10_000 }
  );
  expect(code, `stdout:\n${stdout}\nstderr:\n${stderr}`).toBe(0);
  const { cases } = JSON.parse(fs.readFileSync(out, 'utf8'));
  expect(cases).not.toHaveLength(0);
  return cases;
}

// Cases whose trigger the platform could not produce report 'no-trigger', and
// ops that cannot complete inside a nested loop report 'skipped'; neither fails.
function late(cases: Case[]) {
  return cases
    .filter((c) => c.samples[0] !== 'no-trigger' && c.samples[0] !== 'skipped')
    .filter((c) => c.samples.some((s) => typeof s !== 'number' || s > c.budget))
    .map((c) => `${c.proc} ${c.context} -> ${c.op}: [${c.samples.join(', ')}] (budget ${c.budget} ms)`);
}

function assertAllTriggeredAndOnTime(cases: Case[]) {
  const untriggered = cases
    .filter((c) => !optionalContexts.has(c.context) && c.samples[0] === 'no-trigger')
    .map((c) => `${c.proc} ${c.context} -> ${c.op}`);
  expect(untriggered, `untriggered:\n${untriggered.join('\n')}`).toEqual([]);

  const failures = late(cases);
  expect(failures, failures.join('\n')).toEqual([]);
}

// Node's loop only runs when Electron's embed thread notices it has work. These
// start uv-backed operations from every kind of JS entry an otherwise idle
// process has and check each completes about as fast as it would in Node.
describe('uv loop integration', { tags: ['serial'], timeout: 5 * 60 * 1000 }, () => {
  it('completes uv work started from an idle browser process and nodeIntegration renderer on time', async () => {
    assertAllTriggeredAndOnTime(await runMatrix());
  });

  it('completes uv work started from an idle isolated-world preload on time', async () => {
    assertAllTriggeredAndOnTime(await runMatrix(['--procs=renderer', '--isolated']));
  });
});
