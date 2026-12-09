// Snapshots issue and pull request metrics for the public, non-archived,
// non-fork repositories in the electron GitHub org and submits them to
// Datadog. Run hourly by .github/workflows/github-metrics.yml.
//
// Gauges (timestamped at run time, one series per repo and tag combination
// that has at least one item, plus zero-valued series described below):
//   electron.github.issues.open            tags: age, author_type
//   electron.github.issues.open_by_label   tags: label (an item counts once per allowlisted label)
//   electron.github.prs.open               tags: age, author_type, draft
//   electron.github.prs.open_by_label      tags: label, draft
//   electron.github.prs.awaiting_review    tags: age, author_type
//     Open, non-draft PRs with no submitted review from anyone other than the
//     PR author or a bot. GitHub's `review:none` search narrows the
//     candidates (a PR with an approval or change request already has a human
//     review), then each candidate's reviews are checked, since `review:none`
//     still matches PRs that only have comment reviews.
// So that gauges fall to 0 instead of going stale, every repo also gets a
// zero-valued series tagged only with repo for each gauge, and one per label
// for issues.open_by_label. A full cross product of every tag would be
// thousands of series.
//
// Counts for the previous full UTC hour, timestamped at the end of that hour
// so a re-run overwrites its points instead of adding to them. Datadog drops
// points more than an hour old, so a run must submit before the next hour
// starts (interval 3600):
//   electron.github.issues.opened / electron.github.issues.closed   tags: author_type
//   electron.github.prs.opened / electron.github.prs.merged         tags: author_type
// Every series is also tagged with repo (owner/name).
//
// If listing a repo, checking a repo's PR reviews or running a search still
// fails after retries, that repo or metric is skipped with a warning;
// everything else is still submitted and the script exits non-zero.
//
// Without DD_API_KEY the series are printed instead of submitted.

import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const ORG = 'electron';
const METRIC_PREFIX = 'electron.github';
const GITHUB_API = 'https://api.github.com';
const DATADOG_SERIES_URL = 'https://api.datadoghq.com/api/v2/series';
// Datadog rejects payloads over 500 KB (uncompressed); leave headroom.
const MAX_PAYLOAD_BYTES = 400 * 1024;

const GAUGE = 3;
const COUNT = 1;

// Label name → `label:` tag value. Only these labels are reported, which
// keeps tag cardinality fixed no matter what labels repos add.
const LABEL_TAGS = new Map([
  ['bug', 'bug'],
  ['bug :beetle:', 'bug'],
  ['bug/regression :leftwards_arrow_with_hook:', 'regression'],
  ['crash :boom:', 'crash'],
  ['enhancement', 'enhancement'],
  ['enhancement :sparkles:', 'enhancement'],
  ['blocked/need-info ❌', 'need-info'],
  ['blocked/need-repro', 'need-repro'],
  ['blocked/upstream ❌', 'upstream'],
  ['status/confirmed', 'confirmed']
]);

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

const MAX_RETRIES = 2;

let githubRequestCount = 0;

// Seconds to wait before retrying a rate-limited response, or undefined when
// the response is not rate limited or the wait is too long for an hourly job.
function rateLimitWait(response, body) {
  const isRateLimited =
    response.status === 429 ||
    (response.status === 403 && (response.headers.get('x-ratelimit-remaining') === '0' || /rate limit/i.test(body)));
  if (!isRateLimited) return undefined;

  let seconds = 60; // GitHub asks for at least a minute when it gives no hint
  if (response.headers.has('retry-after')) {
    seconds = Number(response.headers.get('retry-after'));
  } else if (response.headers.get('x-ratelimit-remaining') === '0') {
    seconds = Number(response.headers.get('x-ratelimit-reset')) - Date.now() / 1000 + 1;
  }
  return seconds <= 120 ? Math.max(seconds, 1) : undefined;
}

// Retries rate limits, 5xx responses and network errors up to MAX_RETRIES
// times; anything else fails immediately.
async function githubGet(url, attempt = 0) {
  githubRequestCount++;
  const headers = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28'
  };
  if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;

  const backoff = 5 * 2 ** attempt;
  let response;
  let error;
  let wait;
  try {
    response = await fetch(url, { headers });
  } catch (err) {
    error = err.message;
    wait = backoff;
  }
  if (response && !response.ok) {
    const body = await response.text();
    error = `${response.status} ${body}`;
    wait = rateLimitWait(response, body) ?? (response.status >= 500 ? backoff : undefined);
  }
  if (error) {
    if (wait !== undefined && attempt < MAX_RETRIES) {
      console.warn(`GitHub request ${url} failed (${error.slice(0, 200)}); retrying in ${Math.ceil(wait)}s`);
      await setTimeout(wait * 1000);
      return githubGet(url, attempt + 1);
    }
    throw new Error(`GitHub request ${url} failed: ${error}`);
  }

  const next = response.headers.get('link')?.match(/<([^>]+)>;\s*rel="next"/)?.[1];
  return { data: await response.json(), next };
}

// Follows `Link: rel="next"` and returns every item. `getItems` picks the
// array out of a page (search responses wrap it in `items`).
async function githubGetAll(url, getItems = (data) => data) {
  const items = [];
  while (url) {
    const { data, next } = await githubGet(url);
    items.push(...getItems(data));
    url = next;
  }
  return items;
}

async function listRepos() {
  const repos = await githubGetAll(`${GITHUB_API}/orgs/${ORG}/repos?type=public&per_page=100`);
  // Never report on private repos, even if the token can see them.
  return repos.filter((repo) => repo.visibility === 'public' && !repo.archived && !repo.fork);
}

// Search is capped at 1000 results per query, which the hourly windows and
// the awaiting-review queries stay well under. A search that times out still
// returns 200 with `incomplete_results`, so retry it once and then fail rather
// than publish an undercount.
async function searchIssues(query, retried = false) {
  const q = encodeURIComponent(`org:${ORG} ${query} is:public archived:false`);
  const url = `${GITHUB_API}/search/issues?q=${q}&per_page=100`;
  let totalCount;
  let incomplete = false;
  const items = await githubGetAll(url, (data) => {
    totalCount = data.total_count;
    incomplete ||= data.incomplete_results;
    return data.items;
  });
  if (incomplete) {
    if (retried) throw new Error(`Search "${query}" returned incomplete results twice`);
    console.warn(`Search "${query}" returned incomplete results; retrying`);
    return searchIssues(query, true);
  }
  if (totalCount > 1000) {
    console.warn(`Search "${query}" matched ${totalCount} items; only the first 1000 were counted`);
  }
  return items;
}

function isBot(user) {
  return user?.type === 'Bot' || !!user?.login.endsWith('[bot]');
}

function authorType(item) {
  if (isBot(item.user)) return 'bot';
  if (['OWNER', 'MEMBER', 'COLLABORATOR'].includes(item.author_association)) return 'member';
  return 'external';
}

function ageBucket(item, now) {
  const days = (now - Date.parse(item.created_at)) / DAY_MS;
  if (days < 7) return 'lt7d';
  if (days < 30) return '7d-30d';
  if (days < 90) return '30d-90d';
  return 'gt90d';
}

function labelTags(item) {
  return new Set(item.labels.map(({ name }) => LABEL_TAGS.get(name)).filter(Boolean));
}

// Accumulates item counts keyed by metric name and tag set. Only tag
// combinations that were added (with at least one item, or as an explicit
// zero) become series.
class Counter {
  counts = new Map();

  add(metric, tags, increment = 1) {
    const key = JSON.stringify([metric, tags]);
    this.counts.set(key, (this.counts.get(key) ?? 0) + increment);
  }

  addZero(metric, tags) {
    this.add(metric, tags, 0);
  }

  toSeries(type, timestamp, interval) {
    return [...this.counts].map(([key, value]) => {
      const [metric, tags] = JSON.parse(key);
      return {
        metric: `${METRIC_PREFIX}.${metric}`,
        type,
        points: [{ timestamp, value }],
        tags,
        ...(interval && { interval })
      };
    });
  }
}

function repoFromItem(item) {
  return item.repository_url.slice(`${GITHUB_API}/repos/`.length);
}

async function collectOpenItems(repo, gauges, now) {
  // The issues endpoint returns both issues and pull requests. Fetch every
  // page before touching `gauges` so a failure leaves no partial counts.
  const items =
    repo.open_issues_count === 0
      ? []
      : await githubGetAll(`${GITHUB_API}/repos/${repo.full_name}/issues?state=open&per_page=100`);
  const repoTag = `repo:${repo.full_name}`;
  for (const metric of ['issues.open', 'prs.open', 'prs.open_by_label']) {
    gauges.addZero(metric, [repoTag]);
  }
  for (const label of new Set(LABEL_TAGS.values())) {
    gauges.addZero('issues.open_by_label', [repoTag, `label:${label}`]);
  }
  for (const item of items) {
    const isPR = !!item.pull_request;
    const kind = isPR ? 'prs' : 'issues';
    const draftTags = isPR ? [`draft:${!!item.draft}`] : [];
    gauges.add(`${kind}.open`, [
      repoTag,
      `age:${ageBucket(item, now)}`,
      `author_type:${authorType(item)}`,
      ...draftTags
    ]);
    for (const label of labelTags(item)) {
      gauges.add(`${kind}.open_by_label`, [repoTag, `label:${label}`, ...draftTags]);
    }
  }
}

async function main() {
  const now = Date.now();
  const timestamp = Math.floor(now / 1000);

  const repos = await listRepos();
  const repoNames = new Set(repos.map((repo) => repo.full_name));
  console.log(`Found ${repos.length} public repos in ${ORG}`);

  // Runs one collection step, turning a failure into a warning so the rest of
  // the run's metrics are still submitted.
  const failures = [];
  const tryCollect = async (name, collect) => {
    try {
      await collect();
    } catch (err) {
      failures.push(name);
      console.warn(`::warning title=GitHub Metrics::Skipped ${name}: ${err.message}`);
    }
  };

  const gauges = new Counter();
  for (const repo of repos) {
    await tryCollect(`open items for ${repo.full_name}`, () => collectOpenItems(repo, gauges, now));
  }

  // Search results can include forks; keep only the repos listed above.
  const searchInRepos = async (query) => {
    const items = await searchIssues(query);
    return items.filter((item) => repoNames.has(repoFromItem(item)));
  };

  // The previous full UTC hour, so consecutive hourly runs never overlap.
  const windowEnd = Math.floor(now / HOUR_MS) * HOUR_MS;
  const windowStart = windowEnd - HOUR_MS;
  const isoSeconds = (ms) => new Date(ms).toISOString().replace(/\.\d+Z$/, 'Z');
  const range = `${isoSeconds(windowStart)}..${isoSeconds(windowEnd - 1000)}`;

  const counts = new Counter();
  const hourlyQueries = [
    ['issues.opened', `is:issue created:${range}`],
    ['issues.closed', `is:issue closed:${range}`],
    ['prs.opened', `is:pr created:${range}`],
    ['prs.merged', `is:pr merged:${range}`]
  ];

  // Search requests run one at a time to stay clear of GitHub's secondary
  // rate limits on the search API.
  await tryCollect('prs.awaiting_review', async () => {
    const candidatesByRepo = new Map(repos.map((repo) => [repo.full_name, []]));
    for (const item of await searchInRepos('is:pr is:open draft:false review:none')) {
      candidatesByRepo.get(repoFromItem(item)).push(item);
    }
    for (const [repoName, candidates] of candidatesByRepo) {
      await tryCollect(`awaiting-review PRs for ${repoName}`, async () => {
        const unreviewed = [];
        for (const item of candidates) {
          const reviews = await githubGetAll(
            `${GITHUB_API}/repos/${repoName}/pulls/${item.number}/reviews?per_page=100`
          );
          const reviewed = reviews.some(
            ({ user, state }) => state !== 'PENDING' && user && user.login !== item.user?.login && !isBot(user)
          );
          if (!reviewed) unreviewed.push(item);
        }
        gauges.addZero('prs.awaiting_review', [`repo:${repoName}`]);
        for (const item of unreviewed) {
          gauges.add('prs.awaiting_review', [
            `repo:${repoName}`,
            `age:${ageBucket(item, now)}`,
            `author_type:${authorType(item)}`
          ]);
        }
      });
    }
  });
  for (const [metric, query] of hourlyQueries) {
    await tryCollect(metric, async () => {
      for (const item of await searchInRepos(query)) {
        counts.add(metric, [`repo:${repoFromItem(item)}`, `author_type:${authorType(item)}`]);
      }
    });
  }

  // Stamped at the window's end so a re-run in the same hour overwrites the
  // earlier points rather than adding to them.
  const series = [
    ...gauges.toSeries(GAUGE, timestamp),
    ...counts.toSeries(COUNT, Math.floor(windowEnd / 1000), HOUR_MS / 1000)
  ];
  console.log(`Collected ${series.length} series using ${githubRequestCount} GitHub API requests`);

  if (!process.env.DD_API_KEY) {
    console.log('DD_API_KEY is not set, printing series instead of submitting them');
    console.log(JSON.stringify(series, null, 2));
  } else {
    await uploadSeriesToDatadog(series);
  }

  if (failures.length > 0) {
    throw new Error(`Skipped ${failures.length} collection step(s): ${failures.join(', ')}`);
  }
}

async function uploadSeriesToDatadog(series) {
  const batches = [[]];
  let batchBytes = 0;
  for (const entry of series) {
    const entryBytes = Buffer.byteLength(JSON.stringify(entry)) + 1;
    if (batchBytes + entryBytes > MAX_PAYLOAD_BYTES && batches.at(-1).length > 0) {
      batches.push([]);
      batchBytes = 0;
    }
    batches.at(-1).push(entry);
    batchBytes += entryBytes;
  }

  for (const batch of batches) {
    const response = await fetch(DATADOG_SERIES_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'DD-API-KEY': process.env.DD_API_KEY
      },
      body: JSON.stringify({ series: batch })
    });
    if (!response.ok) {
      throw new Error(`Datadog submission failed: ${response.status} ${await response.text()}`);
    }
  }
  console.log(`Submitted ${series.length} series to Datadog in ${batches.length} request(s)`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`ERROR: ${err.message}`);
    process.exit(1);
  });
}
