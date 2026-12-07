// Compares the targets of one interleaved benchmark run (see run.mts).
//
// For every metric it takes one sample per round and target (the median of
// that round's repetitions), then compares the candidate against the baseline
// with Welch's t-test and the Mann-Whitney U test. A change is flagged only when both tests give p < alpha AND the
// medians differ by at least --min-change.
//
// Writes <results>/comparison.json and a Markdown table (to
// $GITHUB_STEP_SUMMARY when set), and uploads to Datadog when DD_API_KEY is
// set and --dry-run is not passed:
//   electron.perf.<metric>        median per target
//   electron.perf.delta.<metric>  relative change in percent per comparison
//   electron.perf.regression      1 when a metric is flagged as a regression
//                                 in a comparison, else 0
//   electron.perf.improvement     1 when it is flagged as an improvement
//
// With --history (one job of the Benchmarks History workflow, where the
// candidate is one Electron major's latest release and the baseline the
// anchor version), it sends only:
//   electron.perf.history.<metric>        the candidate's median
//   electron.perf.history.ratio.<metric>  candidate median / anchor median
//
// Usage:
//   node script/benchmarks/compare.mts --results <dir> [--min-change 0.1]
//     [--alpha 0.05] [--dry-run] [--fail-on-regression]
//     [--history [--history-run-id <id>]]
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { compareSamples, median, type SampleComparison } from './lib/stats.mts';

import type { Invocation, RunMetadata, TargetInfo } from './lib/types.mts';

// samples[metric][targetId] = one value per round.
export type Samples = Record<string, Record<string, number[]>>;

export interface Rejected {
  round: number;
  suite: string;
  target: string;
  reason: string;
}

interface ComparisonDefinition {
  name: string;
  reference: string;
  candidate: string;
  title: string;
}

export interface MetricComparison extends SampleComparison {
  metric: string;
  lowerIsBetter: boolean;
}

export interface Comparison extends ComparisonDefinition {
  metrics: MetricComparison[];
  // Metrics only one of the two targets has results for, and which one.
  unmatched?: { metric: string; target: string }[];
}

// Suites run through crossbench's `loading` benchmark with generated page
// configs (see lib/configs.mts); each reports one value per repetition.
const PAGE_SUITES = ['loading', 'trace', 'file_loading'];

// Measures read from crossbench's performance.entries probe, which merges
// every repetition of a story into <story>/performance.entries.json. The app
// shell page (lib/app-shell.mts) marks app-ready once its full first view is
// in the DOM, and keeps its LCP as the app-lcp mark.
const PERFORMANCE_ENTRIES: Record<string, Record<string, string>> = {
  loading: {
    fcp: 'paint/first-contentful-paint/startTime',
    load_event_end: 'navigation/loadEventEnd',
    app_ready: 'mark/app-ready/startTime',
    lcp: 'mark/app-lcp/startTime'
  },
  file_loading: { files_loaded_ms: 'mark/files-loaded/startTime' }
};

const PRESS_RESULTS: Record<string, { file: string; keys: string[] }> = {
  speedometer: { file: 'speedometer_3.1.json', keys: ['Score'] },
  jetstream: { file: 'jetstream_2.2.json', keys: ['Total/Score'] }
};

const COMPARISONS: ComparisonDefinition[] = [
  { name: 'vs_baseline', reference: 'baseline', candidate: 'candidate', title: 'Candidate vs baseline' }
];

const readJson = (file: string): any => JSON.parse(fs.readFileSync(file, 'utf8'));

// Values of `data[key].values`, as written by crossbench's metrics merger.
const valuesOf = (entry: any): number[] => (Array.isArray(entry?.values) ? entry.values.filter(Number.isFinite) : []);

// Reads a JSON result file, or undefined when there is none. crossbench may
// have been killed while writing one in a run that failed, so when `failed`
// is set a file that doesn't parse also reads as undefined (and is listed in
// `unreadable`): its story ends up with no values instead of the whole
// comparison aborting. A successful run's files must parse.
function resultReader(failed: boolean, unreadable: string[]) {
  return (file: string): any => {
    if (!fs.existsSync(file)) return undefined;
    try {
      return readJson(file);
    } catch (error) {
      if (!failed) throw error;
      unreadable.push(file);
      return undefined;
    }
  };
}

// Returns { metrics: { metric: number }, incomplete: [description] } for one
// crossbench invocation. A measure with fewer (or more) values than the
// expected repetitions is dropped, so a run where some repetitions failed or
// timed out can't bias the round's median.
// Memory is only measured on Linux (crossbench's meminfo probe reads /proc).
function collectInvocation(
  resultDir: string,
  suite: string,
  expectedCount: number | undefined,
  failed = false,
  memory = process.platform === 'linux'
): { metrics: Record<string, number>; incomplete: string[] } {
  const metrics: Record<string, number> = {};
  const incomplete: string[] = [];
  const unreadable: string[] = [];
  const read = resultReader(failed, unreadable);
  const result = () => {
    for (const file of unreadable) incomplete.push(`${path.relative(resultDir, file)} (unreadable)`);
    return { metrics, incomplete };
  };
  const complete = (name: string, values: number[]) => {
    if (values.length === 0) return false;
    if (expectedCount === undefined || values.length === expectedCount) return true;
    incomplete.push(`${name} (${values.length}/${expectedCount} values)`);
    return false;
  };
  if (!fs.existsSync(resultDir)) return { metrics, incomplete };

  if (PRESS_RESULTS[suite]) {
    for (const browser of Object.values<any>(read(path.join(resultDir, PRESS_RESULTS[suite].file)) ?? {})) {
      const key = PRESS_RESULTS[suite].keys.find((k) => valuesOf(browser.data?.[k]).length > 0);
      const values = key ? valuesOf(browser.data[key]) : [];
      if (complete(`${suite}.score`, values)) metrics[`${suite}.score`] = median(values);
    }
    return result();
  }

  // Each invocation runs one browser, so there is one <browser>/stories dir.
  for (const browserDir of fs.readdirSync(resultDir)) {
    const storiesDir = path.join(resultDir, browserDir, 'stories');
    if (!fs.existsSync(storiesDir) || !fs.statSync(storiesDir).isDirectory()) continue;
    for (const story of fs.readdirSync(storiesDir)) {
      const storyDir = path.join(storiesDir, story);
      if (!fs.statSync(storyDir).isDirectory()) continue;
      // A story crossbench reported errors for is left out even when every
      // repetition has a value: the values may not mean what they should. An
      // unreadable errors file counts as errors.
      const errorsFile = path.join(storyDir, 'cb.errors.json');
      const errors = read(errorsFile);
      if ((Array.isArray(errors) && errors.length > 0) || (errors === undefined && fs.existsSync(errorsFile))) {
        incomplete.push(`${suite}.${story} (crossbench reported errors)`);
        continue;
      }
      for (const [measure, values] of Object.entries(storyMeasures(suite, story, storyDir, read, memory))) {
        const metric = `${suite}.${story}.${measure}`;
        if (values.length === 0) incomplete.push(`${metric} (no values)`);
        else if (complete(metric, values)) metrics[metric] = median(values);
      }
    }
  }

  // Alarm on the cost of each custom-protocol strategy relative to file://
  // in the same round, not only on absolute times.
  if (suite === 'file_loading') {
    for (const [metric, value] of Object.entries(metrics)) {
      const [, story] = metric.split('.');
      const kind = story.split('_').pop();
      const reference = metrics[`file_loading.file_${kind}.files_loaded_ms`];
      if (!story.startsWith('file_') && reference > 0) {
        metrics[`file_loading.${story}.ratio_to_file`] = value / reference;
      }
    }
  }
  return result();
}

// Stories of one failed page-suite invocation with at least one complete
// measure. run.mts --best-effort stops running the stories that have none.
export function storiesWithResults(resultDir: string, suite: string, expectedCount: number | undefined): Set<string> {
  const { metrics } = collectInvocation(resultDir, suite, expectedCount, true);
  return new Set(Object.keys(metrics).map((metric) => metric.split('.')[1]));
}

// The run directories of one story, one per repetition, in order:
// <story>/<repetition>/<cache temperature>/.
function runDirs(storyDir: string): string[] {
  const dirs: string[] = [];
  const repetitions = fs
    .readdirSync(storyDir)
    .filter((entry) => /^\d+$/.test(entry))
    .sort((a, b) => Number(a) - Number(b));
  for (const repetition of repetitions) {
    const repetitionDir = path.join(storyDir, repetition);
    for (const temperature of fs.readdirSync(repetitionDir).sort()) {
      const runDir = path.join(repetitionDir, temperature);
      if (fs.statSync(runDir).isDirectory()) dirs.push(runDir);
    }
  }
  return dirs;
}

const isNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

// The nearest-rank percentile of a sorted list.
const percentile = (sorted: number[], p: number) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];

// Process type of one meminfo entry: the --type switch, 'browser' for the
// main process, or undefined for processes that are not part of the browser
// (the shell crossbench's meminfo script runs in matches its own pgrep).
function processType(cmdline: string): string | undefined {
  const program = path.basename(cmdline.trim().split(/\s+/)[0] ?? '');
  if (/^(ba|da)?sh$/.test(program)) return undefined;
  const type = /--type=(\S+)/.exec(cmdline)?.[1];
  if (type) return type;
  return program.includes('crashpad') ? 'crashpad' : 'browser';
}

// PSS in MiB per process type from one meminfo dump (smaps_rollup values
// are in kB). A type with no PSS is left out, not reported as 0: on some
// versions (Electron 35 to 41) the GPU and renderer processes keep the
// zygote's command line, so they can't be attributed, and a 0 would read as
// a 100% improvement. The missing measure is listed as incomplete.
export function memoryMeasures(dump: any): Record<string, number> {
  const kb: Record<string, number> = { total: 0, browser: 0, renderer: 0, gpu: 0 };
  for (const process of dump?.processes ?? []) {
    const type = processType(String(process.name ?? ''));
    if (!type || !isNumber(process.pss_total)) continue;
    kb.total += process.pss_total;
    if (type === 'browser') kb.browser += process.pss_total;
    else if (type === 'renderer') kb.renderer += process.pss_total;
    else if (type === 'gpu-process') kb.gpu += process.pss_total;
  }
  return Object.fromEntries(
    Object.entries(kb)
      .filter(([, value]) => value > 0)
      .map(([type, value]) => [`${type}_pss_mib`, value / 1024])
  );
}

const MEMORY_MEASURES = ['total_pss_mib', 'browser_pss_mib', 'renderer_pss_mib', 'gpu_pss_mib'];

// Measures each story of a page suite reports. A story that reports none of
// them (for example after a Chromium roll renamed a trace event) is listed as
// incomplete instead of disappearing from the results.
function expectedMeasures(suite: string, story: string, memory: boolean): string[] {
  if (suite === 'trace') return story === 'resize' ? ['resize_median_ms', 'resize_p90_ms'] : ['fcp', 'lcp'];
  const measures = Object.keys(PERFORMANCE_ENTRIES[suite] ?? {});
  return memory && suite === 'loading' && story === 'first_load' ? [...measures, ...MEMORY_MEASURES] : measures;
}

// Values per measure (one per repetition) for one story of a page suite.
function storyMeasures(
  suite: string,
  story: string,
  storyDir: string,
  read: (file: string) => any,
  memory: boolean
): Record<string, number[]> {
  const measures: Record<string, number[]> = Object.fromEntries(
    expectedMeasures(suite, story, memory).map((measure) => [measure, []])
  );
  const add = (measure: string, value: unknown) => {
    if (isNumber(value) && measures[measure]) measures[measure].push(value);
  };

  const entries = PERFORMANCE_ENTRIES[suite];
  if (entries) {
    const data = read(path.join(storyDir, 'performance.entries.json'));
    for (const [measure, key] of Object.entries(entries)) {
      for (const value of valuesOf(data?.[key])) add(measure, value);
    }
  }

  for (const runDir of runDirs(storyDir)) {
    if (suite === 'loading') {
      // One dump per run, from the `meminfo` action at the end of the story.
      const meminfoDir = path.join(runDir, 'meminfo');
      const dumps = fs.existsSync(meminfoDir) ? fs.readdirSync(meminfoDir).filter((f) => f.endsWith('.json')) : [];
      if (dumps.length === 1) {
        for (const [measure, value] of Object.entries(memoryMeasures(read(path.join(meminfoDir, dumps[0]))))) {
          add(measure, value);
        }
      }
    } else if (suite === 'trace') {
      const tpDir = path.join(runDir, 'trace_processor');
      if (story === 'resize') {
        const rows: any[] = read(path.join(tpDir, 'resize.json')) ?? [];
        const latencies = rows
          .map((row) => row.resize_ms)
          .filter(isNumber)
          .sort((a, b) => a - b);
        if (latencies.length > 0) {
          add('resize_median_ms', median(latencies));
          add('resize_p90_ms', percentile(latencies, 0.9));
        }
      } else {
        const [row] = read(path.join(tpDir, 'page_load.json')) ?? [];
        add('fcp', row?.fcp);
        add('lcp', row?.lcp);
      }
    }
  }
  return measures;
}

// Repetitions one invocation should report per measure. run.mts records it;
// older metadata only has the loading suites' --repeat.
function expectedCountOf(invocation: Invocation, metadata: RunMetadata): number | undefined {
  if (Number.isInteger(invocation.repetitions)) return invocation.repetitions;
  if (PAGE_SUITES.includes(invocation.suite)) return metadata.repeat;
  return undefined;
}

// samples[metric][targetId] = one value per round. Only invocations that
// exited with 0 contribute (in a --best-effort run, failed ones too, so the
// stories that did complete are kept), and only measures with every
// repetition present. rejected lists what was left out and why.
export function collectSamples(resultsDir: string, metadata: RunMetadata): { samples: Samples; rejected: Rejected[] } {
  const samples: Samples = {};
  const rejected: Rejected[] = [];
  for (const invocation of metadata.invocations) {
    const { round, suite, target } = invocation;
    const failed = invocation.exitCode !== 0;
    if (failed && !metadata.bestEffort) {
      rejected.push({ round, suite, target, reason: `crossbench exited with ${invocation.exitCode}` });
      continue;
    }
    const { metrics, incomplete } = collectInvocation(
      path.join(resultsDir, invocation.dir),
      suite,
      expectedCountOf(invocation, metadata),
      failed,
      metadata.platform === 'linux'
    );
    const reasons: string[] = [];
    if (failed) reasons.push(`crossbench exited with ${invocation.exitCode}, complete stories kept`);
    if (incomplete.length) reasons.push(`incomplete: ${incomplete.join(', ')}`);
    if (reasons.length) rejected.push({ round, suite, target, reason: reasons.join('; ') });
    for (const [metric, value] of Object.entries(metrics)) {
      samples[metric] ??= {};
      (samples[metric][target] ??= []).push(value);
    }
  }
  return { samples, rejected };
}

const lowerIsBetter = (metric: string) => !metric.endsWith('.score');

// Reasons the results can't be trusted as a whole: no samples at all, or a
// comparison without a single comparable metric.
export function findProblems(samples: Samples, comparisons: Comparison[], targets: TargetInfo[]): string[] {
  const problems: string[] = [];
  if (Object.keys(samples).length === 0) problems.push('no usable benchmark results');
  const ids = new Set(targets.map((target) => target.id));
  for (const { name, reference, candidate } of COMPARISONS) {
    const comparison = comparisons.find((c) => c.name === name);
    if (!comparison) {
      problems.push(`${name}: missing target ${ids.has(reference) ? candidate : reference}`);
    } else if (comparison.metrics.length === 0) {
      problems.push(`${name}: no metric has results for both ${reference} and ${candidate}`);
    }
  }
  return problems;
}

export function compareTargets(
  samples: Samples,
  targets: TargetInfo[],
  { alpha, minChange }: { alpha: number; minChange: number }
): Comparison[] {
  const ids = new Set(targets.map((target) => target.id));
  return COMPARISONS.filter((c) => ids.has(c.reference) && ids.has(c.candidate)).map((comparison) => ({
    ...comparison,
    unmatched: Object.keys(samples)
      .sort()
      .flatMap((metric) => {
        const [reference, candidate] = [samples[metric][comparison.reference], samples[metric][comparison.candidate]];
        if (!reference === !candidate) return [];
        return [{ metric, target: reference ? comparison.reference : comparison.candidate }];
      }),
    metrics: Object.keys(samples)
      .sort()
      .filter((metric) => samples[metric][comparison.reference] && samples[metric][comparison.candidate])
      .map((metric) => ({
        metric,
        lowerIsBetter: lowerIsBetter(metric),
        ...compareSamples(samples[metric][comparison.reference], samples[metric][comparison.candidate], {
          lowerIsBetter: lowerIsBetter(metric),
          alpha,
          minChange
        })
      }))
  }));
}

const describeTarget = (target: TargetInfo) =>
  `Electron ${target.electronVersion} (Chromium ${target.chromiumVersion})`;

function formatValue(metric: string, value: number) {
  if (!Number.isFinite(value)) return 'n/a';
  if (metric.endsWith('.ratio_to_file')) return `${value.toFixed(2)}x`;
  if (metric.endsWith('.score')) return value.toFixed(2);
  if (metric.endsWith('_mib')) return `${value.toFixed(1)} MiB`;
  return `${value.toFixed(1)} ms`;
}

const formatP = (p: number) => (Number.isFinite(p) ? (p < 0.001 ? '<0.001' : p.toFixed(3)) : 'n/a');
const formatChange = (change: number) =>
  Number.isFinite(change) ? `${change >= 0 ? '+' : ''}${(change * 100).toFixed(1)}%` : 'n/a';
const VERDICT_LABELS: Record<string, string> = {
  regression: ':red_circle: regression',
  improvement: ':green_circle: improvement'
};

interface SummaryOptions {
  metadata: RunMetadata;
  comparisons: Comparison[];
  rejected: Rejected[];
  problems?: string[];
  alpha: number;
  minChange: number;
  history?: boolean;
}

export function markdownSummary({
  metadata,
  comparisons,
  rejected,
  problems = [],
  alpha,
  minChange,
  history = false
}: SummaryOptions) {
  const targets = Object.fromEntries(metadata.targets.map((target) => [target.id, target]));
  const lines = [
    history
      ? `## Electron benchmarks history: Electron ${majorOf(targets.candidate?.electronVersion ?? '?')}`
      : '## Electron benchmarks',
    '',
    `${metadata.rounds} interleaved rounds on ${metadata.cpuModel} (${metadata.cpuCount} CPUs, ${metadata.runnerName}${metadata.vmSize ? `, ${metadata.vmSize}` : ''}), crossbench ${metadata.crossbenchRevision.slice(0, 12)}.`,
    `Flagged when Welch's t-test and Mann-Whitney U both give p < ${alpha} and the medians differ by at least ${(minChange * 100).toFixed(0)}%. Thresholds are not calibrated yet.`,
    ''
  ];
  if (history) {
    lines.push(
      'History run: the reference is the anchor version. Compare majors by their ratio to the anchor, not by raw values, which come from different hosts.',
      ''
    );
  }
  if (metadata.skippedSuites?.length) {
    lines.push(
      `:warning: Skipped suites (the candidate failed them in the first two rounds): ${metadata.skippedSuites.join(', ')}`,
      ''
    );
  }
  if (metadata.skippedStories?.length) {
    lines.push(
      `:warning: Skipped stories (no complete results from the candidate in the first two rounds): ${metadata.skippedStories.join(', ')}`,
      ''
    );
  }
  for (const problem of problems) lines.push(`:x: ${problem}`, '');
  if (rejected.length) {
    lines.push(
      `:warning: Left out of the comparison: ${rejected.map((r) => `${r.suite}/${r.target} round ${r.round + 1} (${r.reason})`).join('; ')}`,
      ''
    );
  }
  for (const comparison of comparisons) {
    lines.push(
      `### ${comparison.title}`,
      '',
      `Reference: ${describeTarget(targets[comparison.reference])}<br>Candidate: ${describeTarget(targets[comparison.candidate])}`,
      ''
    );
    if (comparison.unmatched?.length) {
      lines.push(
        `:warning: Not compared, measured for one target only: ${comparison.unmatched.map((u) => `${u.metric} (${u.target} only)`).join(', ')}`,
        ''
      );
    }
    lines.push(
      '| Metric | Reference | Candidate | Change | p (Welch) | p (MWU) | n | Verdict |',
      '| --- | --: | --: | --: | --: | --: | --: | --- |'
    );
    for (const m of comparison.metrics) {
      lines.push(
        `| ${m.metric} | ${formatValue(m.metric, m.referenceMedian)} | ${formatValue(m.metric, m.candidateMedian)} | ${formatChange(m.relativeChange)} | ${formatP(m.welchP)} | ${formatP(m.mannWhitneyP)} | ${m.referenceCount}/${m.candidateCount} | ${VERDICT_LABELS[m.verdict] ?? m.verdict} |`
      );
    }
    lines.push('');
  }
  return lines.join('\n');
}

// Datadog tags allow lowercase alphanumerics and _ - : . /
const tag = (key: string, value: unknown) =>
  `${key}:${String(value)
    .toLowerCase()
    .replace(/[^a-z0-9_.:/-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 150)}`;

// Points are stamped at upload time, as script/build-stats.mjs does: the v2
// series intake rejects points more than an hour old, and a run cut off by a
// timeout or cancellation can be hours past its start.
interface Series {
  metric: string;
  type: number;
  unit?: string;
  points: { timestamp: number; value: number }[];
  tags: string[];
}

export function datadogSeries(
  { metadata, samples, comparisons }: { metadata: RunMetadata; samples: Samples; comparisons: Comparison[] },
  now = Date.now()
): Series[] {
  const timestamp = Math.round(now / 1000);
  const targets = Object.fromEntries(metadata.targets.map((target) => [target.id, target]));
  const common = [tag('platform', metadata.platform), tag('arch', metadata.arch), tag('cpu_model', metadata.cpuModel)];
  const series: Series[] = [];

  for (const [metric, byTarget] of Object.entries(samples)) {
    for (const [id, values] of Object.entries(byTarget)) {
      const target = targets[id];
      series.push({
        metric: `electron.perf.${metric}`,
        type: 3, // GAUGE
        points: [{ timestamp, value: median(values) }],
        tags: [
          ...common,
          tag('benchmark', metric.split('.')[0]),
          tag('target', id),
          tag('electron_version', target.electronVersion),
          tag('chromium_version', target.chromiumVersion)
        ]
      });
    }
  }

  for (const comparison of comparisons) {
    const candidate = targets[comparison.candidate];
    const reference = targets[comparison.reference];
    for (const m of comparison.metrics) {
      if (!Number.isFinite(m.relativeChange)) continue;
      series.push({
        metric: `electron.perf.delta.${m.metric}`,
        type: 3, // GAUGE
        unit: 'percent',
        points: [{ timestamp, value: m.relativeChange * 100 }],
        tags: [
          ...common,
          tag('benchmark', m.metric.split('.')[0]),
          tag('comparison', comparison.name),
          tag('electron_version', candidate.electronVersion),
          tag('chromium_version', candidate.chromiumVersion),
          tag('reference_version', reference.electronVersion),
          tag('verdict', m.verdict)
        ]
      });
    }
  }

  // One 0/1 gauge per metric and comparison for each verdict, so a monitor
  // can alert on `max:electron.perf.regression{*} by {metric,comparison}`.
  // Every evaluated metric reports, flagged or not, so the monitor sees the
  // flag clear on the next run. The tags are kept to low-cardinality values.
  for (const comparison of comparisons) {
    const candidate = targets[comparison.candidate];
    const reference = targets[comparison.reference];
    for (const m of comparison.metrics) {
      for (const verdict of ['regression', 'improvement'] as const) {
        series.push({
          metric: `electron.perf.${verdict}`,
          type: 3, // GAUGE
          points: [{ timestamp, value: m.verdict === verdict ? 1 : 0 }],
          tags: [
            tag('platform', metadata.platform),
            tag('arch', metadata.arch),
            tag('metric', m.metric),
            tag('benchmark', m.metric.split('.')[0]),
            tag('comparison', comparison.name),
            tag('electron_version', candidate.electronVersion),
            tag('baseline_version', reference.electronVersion)
          ]
        });
      }
    }
  }
  return series;
}

const majorOf = (version: string) => version.split('.')[0];

// Series for one job of a version-ladder (history) run: the candidate is the
// latest release of one Electron major and the baseline is the anchor, run
// interleaved on the same runner. Raw values from different jobs ran on
// different hosts and are not comparable; the ratio to the anchor, measured
// in the same job, is. Values that are not positive (for example a PSS that
// could not be attributed to a process type) are left out, since their ratio
// means nothing.
export function historySeries(
  { metadata, comparisons, historyRunId }: { metadata: RunMetadata; comparisons: Comparison[]; historyRunId: string },
  now = Date.now()
): Series[] {
  const timestamp = Math.round(now / 1000);
  const targets = Object.fromEntries(metadata.targets.map((target) => [target.id, target]));
  const series: Series[] = [];
  for (const comparison of comparisons) {
    const candidate = targets[comparison.candidate];
    const anchor = targets[comparison.reference];
    const tags = [
      tag('platform', metadata.platform),
      tag('arch', metadata.arch),
      tag('cpu_model', metadata.cpuModel),
      tag('electron_major', majorOf(candidate.electronVersion)),
      tag('electron_version', candidate.electronVersion),
      tag('chromium_version', candidate.chromiumVersion),
      tag('anchor_version', anchor.electronVersion),
      tag('history_run_id', historyRunId)
    ];
    for (const m of comparison.metrics) {
      if (!(m.candidateMedian > 0 && Number.isFinite(m.candidateMedian))) continue;
      const metricTags = [...tags, tag('benchmark', m.metric.split('.')[0])];
      series.push({
        metric: `electron.perf.history.${m.metric}`,
        type: 3, // GAUGE
        points: [{ timestamp, value: m.candidateMedian }],
        tags: metricTags
      });
      if (!(m.referenceMedian > 0 && Number.isFinite(m.referenceMedian))) continue;
      series.push({
        metric: `electron.perf.history.ratio.${m.metric}`,
        type: 3, // GAUGE
        points: [{ timestamp, value: m.candidateMedian / m.referenceMedian }],
        tags: metricTags
      });
    }
  }
  return series;
}

async function uploadSeriesToDatadog(series: Series[]) {
  // Same endpoint and auth as script/build-stats.mjs.
  const response = await fetch('https://api.datadoghq.com/api/v2/series', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'DD-API-KEY': process.env.DD_API_KEY ?? ''
    },
    body: JSON.stringify({ series })
  });
  if (!response.ok) throw new Error(`Datadog upload failed: ${response.status} ${await response.text()}`);
}

async function main() {
  const { values: args } = parseArgs({
    options: {
      results: { type: 'string' },
      'min-change': { type: 'string', default: '0.1' },
      alpha: { type: 'string', default: '0.05' },
      'dry-run': { type: 'boolean', default: false },
      'fail-on-regression': { type: 'boolean', default: false },
      history: { type: 'boolean', default: false },
      'history-run-id': { type: 'string', default: process.env.GITHUB_RUN_ID ?? 'local' }
    }
  });
  if (!args.results) throw new Error('--results is required');
  const alpha = parseFloat(args.alpha);
  const minChange = parseFloat(args['min-change']);
  const resultsDir = path.resolve(args.results);
  const metadata: RunMetadata = readJson(path.join(resultsDir, 'metadata.json'));

  const { samples, rejected } = collectSamples(resultsDir, metadata);
  for (const r of rejected) {
    console.warn(`[compare] leaving out ${r.suite}/${r.target} round ${r.round + 1}: ${r.reason}`);
  }
  const comparisons = compareTargets(samples, metadata.targets, { alpha, minChange });
  const problems = findProblems(samples, comparisons, metadata.targets);
  fs.writeFileSync(
    path.join(resultsDir, 'comparison.json'),
    JSON.stringify({ alpha, minChange, metadata, samples, comparisons, rejected, problems }, null, 2)
  );

  const summary = markdownSummary({
    metadata,
    comparisons,
    rejected,
    problems,
    alpha,
    minChange,
    history: args.history
  });
  fs.writeFileSync(path.join(resultsDir, 'summary.md'), summary);
  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
  } else {
    console.log(summary);
  }

  const series = args.history
    ? historySeries({ metadata, comparisons, historyRunId: args['history-run-id'] })
    : datadogSeries({ metadata, samples, comparisons });
  if (args['dry-run']) {
    console.log(`[compare] dry run: would upload ${series.length} series to Datadog`);
    console.log(JSON.stringify({ series }, null, 2));
  } else if (process.env.DD_API_KEY) {
    await uploadSeriesToDatadog(series);
    console.log(`[compare] uploaded ${series.length} series to Datadog`);
  } else {
    console.log('[compare] DD_API_KEY is not set; skipping the Datadog upload');
  }

  const regressions = comparisons.flatMap((c) =>
    c.metrics.filter((m) => m.verdict === 'regression').map((m) => `${c.name} ${m.metric}`)
  );
  if (regressions.length) {
    const prefix = process.env.GITHUB_ACTIONS ? '::warning title=Benchmark regression::' : '';
    console.log(`${prefix}${regressions.length} regressions: ${regressions.join(', ')}`);
    if (args['fail-on-regression']) process.exitCode = 1;
  }

  if (problems.length) {
    const prefix = process.env.GITHUB_ACTIONS ? '::error title=Benchmark results::' : 'ERROR: ';
    for (const problem of problems) console.error(`${prefix}${problem}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => {
    console.error(`ERROR: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}
