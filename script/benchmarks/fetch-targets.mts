// Resolves, downloads and verifies the builds a benchmark run compares, and
// writes one crossbench browser config per target plus targets.json.
//
// Targets:
//   candidate  Electron build under test (default: the latest nightly)
//   baseline   Electron build it is compared against (default: the nightly
//              before the candidate, or the previous release on the
//              candidate's major line)
//
// Electron versions and their Chromium versions come from @electron/fiddle-core
// (releases.electronjs.org), and the Electron and chromedriver zips are
// downloaded and checked against the release's SHASUMS256.txt by
// @electron/fiddle-core and @electron/get. Builds are for the host platform
// and architecture.
//
// Usage:
//   node script/benchmarks/fetch-targets.mts --out <dir>
//     [--candidate <version>] [--baseline <version>]
//     [--max-candidate-age-hours <n>]
//   node script/benchmarks/fetch-targets.mts --out <dir>
//     --candidate-dir <dir> --baseline-dir <dir>
//     [--candidate-label <text>] [--baseline-label <text>]
//
// Versions are Electron versions without the leading "v", e.g. 45.1.0,
// 46.0.0-beta.2 or 47.0.0-nightly.20261028. --candidate-dir and
// --baseline-dir instead take unreleased builds from CI: each is a directory
// holding the dist.zip and chromedriver.zip of one workflow run's
// generated_artifacts_<platform>_<arch> artifact.
import {
  BaseVersions,
  compareVersions,
  ElectronVersions,
  Installer,
  SemVer,
  type Versions
} from '@electron/fiddle-core';
import { downloadArtifact } from '@electron/get';

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import type { Target, TargetsFile } from './lib/types.mts';

const isNightly = (version: string) => version.includes('-nightly.');

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

function unzip(zip: string, dir: string) {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  if (process.platform === 'win32') {
    // Windows' own bsdtar reads zips; the GNU tar a Git Bash step finds first can't.
    const tar = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');
    execFileSync(tar, ['-xf', zip, '-C', dir], { stdio: 'inherit' });
  } else {
    execFileSync('unzip', ['-q', '-o', zip, '-d', dir], { stdio: 'inherit' });
  }
}

const exe = (name: string) => (process.platform === 'win32' ? `${name}.exe` : name);

// Electron's chromedriver is built from the same Chromium, and reports its version.
function chromiumVersionOf(driver: string, label: string): string {
  const output = execFileSync(driver, ['--version'], { encoding: 'utf8' });
  const version = output.match(/ChromeDriver (\d+\.\d+\.\d+\.\d+)/)?.[1];
  if (!version) throw new Error(`Cannot determine the Chromium version of ${label}: ${output}`);
  return version;
}

// Nightlies sorted oldest to newest. fiddle-core sorts in branch order, and
// within one major line nightlies come before the line's other prereleases.
const nightliesOf = (versions: Versions) => versions.versions.filter((ver) => ver.prerelease[0] === 'nightly');

export function latestNightly(versions: Versions): string {
  const latest = nightliesOf(versions).at(-1);
  if (!latest) throw new Error('No nightlies found in releases.json');
  return latest.version;
}

// The nightly published before `version`. Also works for a nightly newer than
// the release list.
export function previousNightly(versions: Versions, version: string): string {
  const candidate = new SemVer(version);
  const older = nightliesOf(versions).filter((ver) => compareVersions(ver, candidate) < 0);
  if (!older.length) throw new Error(`Cannot find the nightly before ${version}`);
  return older[older.length - 1].version;
}

// The newest non-nightly release on the candidate's major line that is older
// than it by semver, so both run the same Chromium milestone. A stable X.0.0
// is compared against the last X.0.0 prerelease; the first prerelease of a
// major line has no default baseline.
export function previousRelease(versions: Versions, version: string): string {
  const candidate = new SemVer(version);
  const older = versions
    .inMajor(candidate.major)
    .filter((ver) => !isNightly(ver.version) && compareVersions(ver, candidate) < 0);
  if (!older.length) {
    throw new Error(`No ${candidate.major}.x release before ${version}; pass a baseline version explicitly`);
  }
  return older[older.length - 1].version;
}

// Hours since the start (UTC) of the day `version` was released. Nightlies are
// dated by day only, so a nightly from today is always less than 24 hours old.
export function releaseAgeHours(versions: Versions, version: string, now = Date.now()): number | undefined {
  const date = versions.getReleaseInfo(version)?.date;
  if (!date) return undefined;
  return (now - Date.parse(`${date}T00:00:00Z`)) / 3_600_000;
}

// When the GitHub release of a nightly in electron/nightlies was published, in
// milliseconds since the epoch.
export async function nightlyPublishedAt(version: string, fetchImpl: typeof fetch = fetch): Promise<number> {
  const headers: Record<string, string> = {
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28'
  };
  if (process.env.GITHUB_TOKEN) headers.authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  const response = await fetchImpl(`https://api.github.com/repos/electron/nightlies/releases/tags/v${version}`, {
    headers
  });
  if (!response.ok) throw new Error(`GitHub returned ${response.status} for the v${version} release`);
  const { published_at: publishedAt } = (await response.json()) as { published_at?: string | null };
  const time = Date.parse(publishedAt ?? '');
  if (Number.isNaN(time)) throw new Error(`the v${version} release has no publish time`);
  return time;
}

// Hours since the nightly `version` was published. Falls back to its release
// date (see releaseAgeHours) when GitHub cannot be asked.
export async function nightlyAgeHours(
  versions: Versions,
  version: string,
  now = Date.now(),
  fetchImpl: typeof fetch = fetch
): Promise<number | undefined> {
  try {
    const publishedAt = await nightlyPublishedAt(version, fetchImpl);
    console.log(`[fetch-targets] ${version} was published at ${new Date(publishedAt).toISOString()}`);
    return (now - publishedAt) / 3_600_000;
  } catch (error) {
    console.warn(
      `[fetch-targets] could not read when ${version} was published (${errorMessage(error)}); using its release date`
    );
    return releaseAgeHours(versions, version, now);
  }
}

interface ResolveArgs {
  candidate?: string;
  baseline?: string;
  maxCandidateAgeHours?: number;
}

export async function resolveVersions(
  versions: Versions,
  args: ResolveArgs,
  now = Date.now(),
  fetchImpl: typeof fetch = fetch
): Promise<{ candidate: string; baseline: string } | { skip: string }> {
  let { candidate, baseline } = args;
  if (!candidate || candidate === 'latest-nightly') {
    candidate = latestNightly(versions);
    console.log(`[fetch-targets] latest nightly: ${candidate} (released ${versions.getReleaseInfo(candidate)?.date})`);
    if (args.maxCandidateAgeHours !== undefined) {
      const age = await nightlyAgeHours(versions, candidate, now, fetchImpl);
      if (age !== undefined && age > args.maxCandidateAgeHours) {
        return { skip: `the latest nightly is ${Math.round(age)} hours old` };
      }
    }
  }
  if (!baseline || baseline === 'previous') {
    baseline = isNightly(candidate) ? previousNightly(versions, candidate) : previousRelease(versions, candidate);
  }
  return { candidate, baseline };
}

async function loadVersions(cacheDir: string, needed: boolean): Promise<Versions> {
  try {
    return await ElectronVersions.create({
      paths: { versionsCache: path.join(cacheDir, 'releases.json') },
      ignoreCache: true
    });
  } catch (error) {
    if (needed) throw error;
    // Both versions were given. The Chromium versions can still be read from
    // chromedriver.
    console.warn(`[fetch-targets] could not read releases.json (${errorMessage(error)})`);
    return new BaseVersions([]);
  }
}

async function fetchElectron(id: string, version: string, versions: Versions, outDir: string): Promise<Target> {
  const dir = path.join(outDir, id);
  fs.rmSync(dir, { recursive: true, force: true });
  // One Installer per target: an Installer keeps a single installed version.
  const installer = new Installer({
    electronDownloads: path.join(outDir, 'downloads'),
    electronInstall: path.join(dir, 'electron')
  });
  const binary = await installer.install(version);
  console.log(`[fetch-targets] installed Electron ${version}`);

  const driverZip = await downloadArtifact({
    version,
    artifactName: 'chromedriver',
    platform: process.platform,
    arch: process.arch
  });
  console.log(`[fetch-targets] verified chromedriver ${version}`);
  unzip(driverZip, path.join(dir, 'chromedriver'));
  const driver = path.join(dir, 'chromedriver', exe('chromedriver'));

  // A version that releases.json doesn't list yet falls back to chromedriver.
  const chromiumVersion = versions.getReleaseInfo(version)?.chrome ?? chromiumVersionOf(driver, version);
  return { id, electronVersion: version, chromiumVersion, binary, driver };
}

// An unreleased build from CI: `buildDir` holds the dist.zip and
// chromedriver.zip of a generated_artifacts_<platform>_<arch> artifact. Its
// version is the dist's version file, plus `label` to tell two builds of the
// same version apart.
export function fetchCiBuild(id: string, buildDir: string, label: string | undefined, outDir: string): Target {
  const dir = path.join(outDir, id);
  fs.rmSync(dir, { recursive: true, force: true });
  unzip(path.join(buildDir, 'dist.zip'), path.join(dir, 'electron'));
  unzip(path.join(buildDir, 'chromedriver.zip'), path.join(dir, 'chromedriver'));
  const binary = path.join(
    dir,
    'electron',
    process.platform === 'darwin' ? 'Electron.app/Contents/MacOS/Electron' : exe('electron')
  );
  const driver = path.join(dir, 'chromedriver', exe('chromedriver'));
  const version = fs.readFileSync(path.join(dir, 'electron', 'version'), 'utf8').trim();
  const electronVersion = label ? `${version} (${label})` : version;
  console.log(`[fetch-targets] unpacked ${electronVersion} from ${buildDir}`);
  return { id, electronVersion, chromiumVersion: chromiumVersionOf(driver, electronVersion), binary, driver };
}

// crossbench cannot detect Electron from its path or parse `electron
// --version`, so the type and Chromium version are given explicitly, the
// driver is Electron's own chromedriver, and the harness app is passed with
// --app. Runs must use --headless (see README.md).
export function browserConfig(target: Target, harnessApp: string) {
  return {
    browsers: {
      [target.id]: {
        path: target.binary,
        type: 'chromium',
        version: target.chromiumVersion,
        driver: target.driver,
        flags: ['--no-sandbox', `--app=${harnessApp}`]
      }
    }
  };
}

function writeTargets(targets: Target[], harnessApp: string, outDir: string) {
  for (const target of targets) {
    target.browserConfig = path.join(outDir, `${target.id}.browser.json`);
    fs.writeFileSync(target.browserConfig, JSON.stringify(browserConfig(target, harnessApp), null, 2));
  }
  const targetsFile: TargetsFile = { platform: process.platform, arch: process.arch, targets };
  fs.writeFileSync(path.join(outDir, 'targets.json'), JSON.stringify(targetsFile, null, 2));
  for (const target of targets) {
    console.log(`[fetch-targets] ${target.id}: ${target.electronVersion} (Chromium ${target.chromiumVersion})`);
  }
}

async function main() {
  const { values: args } = parseArgs({
    options: {
      out: { type: 'string' },
      candidate: { type: 'string' },
      baseline: { type: 'string' },
      'harness-app': { type: 'string', default: path.join(import.meta.dirname, 'harness-app') },
      // Scheduled runs skip a nightly published longer ago than this, so each
      // nightly is normally benchmarked once; a nightly published within an
      // hour before a run can be benchmarked twice.
      'max-candidate-age-hours': { type: 'string' },
      'candidate-dir': { type: 'string' },
      'baseline-dir': { type: 'string' },
      'candidate-label': { type: 'string' },
      'baseline-label': { type: 'string' }
    }
  });
  if (!args.out) throw new Error('--out is required');
  const fromCi = args['candidate-dir'] !== undefined || args['baseline-dir'] !== undefined;
  if (fromCi && !(args['candidate-dir'] && args['baseline-dir'])) {
    throw new Error('--candidate-dir and --baseline-dir must be given together');
  }
  for (const value of [args.candidate, args.baseline]) {
    if (value && !/^[\w.-]+$/.test(value)) throw new Error(`Invalid version: ${JSON.stringify(value)}`);
  }

  const outDir = path.resolve(args.out);
  fs.mkdirSync(outDir, { recursive: true });
  if (fromCi) {
    const targets = [
      fetchCiBuild('candidate', path.resolve(args['candidate-dir']!), args['candidate-label'], outDir),
      fetchCiBuild('baseline', path.resolve(args['baseline-dir']!), args['baseline-label'], outDir)
    ];
    writeTargets(targets, path.resolve(args['harness-app']), outDir);
    return;
  }
  const explicit = (value?: string) => !!value && value !== 'latest-nightly' && value !== 'previous';
  const versions = await loadVersions(outDir, !(explicit(args.candidate) && explicit(args.baseline)));
  const resolved = await resolveVersions(versions, {
    candidate: args.candidate,
    baseline: args.baseline,
    maxCandidateAgeHours:
      args['max-candidate-age-hours'] === undefined ? undefined : parseFloat(args['max-candidate-age-hours'])
  });
  if ('skip' in resolved) {
    console.log(`[fetch-targets] nothing to do: ${resolved.skip}`);
    if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, 'skip=true\n');
    return;
  }
  const { candidate, baseline } = resolved;
  console.log(`[fetch-targets] candidate ${candidate}, baseline ${baseline}`);

  const targets: Target[] = [];
  for (const [id, version] of [
    ['candidate', candidate],
    ['baseline', baseline]
  ]) {
    targets.push(await fetchElectron(id, version, versions, outDir));
  }
  fs.rmSync(path.join(outDir, 'downloads'), { recursive: true, force: true });
  writeTargets(targets, path.resolve(args['harness-app']), outDir);
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => {
    console.error(`ERROR: ${errorMessage(error)}`);
    process.exit(1);
  });
}
