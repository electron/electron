// Snapshots issue and pull request metrics for the public, non-archived,
// non-fork repositories in the electron and electron-userland GitHub orgs and
// submits them to Datadog. Run hourly by .github/workflows/github-metrics.yml.
//
// Gauges (timestamped at run time, one series per repo and tag combination
// that has at least one item):
//   electron.github.issues.open            tags: age, author_type
//   electron.github.issues.open_by_label   tags: label (an item counts once per allowlisted label)
//   electron.github.prs.open               tags: age, author_type, draft
//   electron.github.prs.open_by_label      tags: label, draft
//   electron.github.prs.awaiting_review    tags: age, author_type (open, non-draft, no reviews yet)
// Counts for the previous full UTC hour (interval 3600):
//   electron.github.issues.opened / electron.github.issues.closed   tags: author_type
//   electron.github.prs.opened / electron.github.prs.merged         tags: author_type
// Every series is also tagged with org and repo (owner/name).
//
// Without DD_API_KEY the series are printed instead of submitted.

import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const ORGS = ['electron', 'electron-userland'];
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

let githubRequestCount = 0;

// Seconds to wait before retrying a rate-limited response, or undefined when
// the response is not rate limited or the wait is too long for an hourly job.
function rateLimitWait(response, body) {
  const isRateLimited =
    response.status === 429 ||
    (response.status === 403 &&
      (response.headers.get('x-ratelimit-remaining') === '0' || /rate limit/i.test(body)));
  if (!isRateLimited) return undefined;

  let seconds = 60; // GitHub asks for at least a minute when it gives no hint
  if (response.headers.has('retry-after')) {
    seconds = Number(response.headers.get('retry-after'));
  } else if (response.headers.get('x-ratelimit-remaining') === '0') {
    seconds = Number(response.headers.get('x-ratelimit-reset')) - Date.now() / 1000 + 1;
  }
  return seconds <= 120 ? Math.max(seconds, 1) : undefined;
}

async function githubGet(url, retried = false) {
  githubRequestCount++;
  const headers = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28'
  };
  if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;

  const response = await fetch(url, { headers });
  if (!response.ok) {
    const body = await response.text();
    const wait = rateLimitWait(response, body);
    if (wait !== undefined && !retried) {
      console.warn(`GitHub rate limited ${url}; retrying once in ${Math.ceil(wait)}s`);
      await setTimeout(wait * 1000);
      return githubGet(url, true);
    }
    throw new Error(`GitHub request ${url} failed: ${response.status} ${body}`);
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

async function listRepos(org) {
  const repos = await githubGetAll(`${GITHUB_API}/orgs/${org}/repos?type=public&per_page=100`);
  // Never report on private repos, even if the token can see them.
  return repos.filter((repo) => repo.visibility === 'public' && !repo.archived && !repo.fork);
}

// Search is capped at 1000 results per query, which the hourly windows and
// the awaiting-review queries stay well under.
async function searchIssues(query) {
  const q = encodeURIComponent(`${query} is:public archived:false`);
  const url = `${GITHUB_API}/search/issues?q=${q}&per_page=100`;
  let totalCount;
  const items = await githubGetAll(url, (data) => {
    totalCount = data.total_count;
    return data.items;
  });
  if (totalCount > 1000) {
    console.warn(`Search "${query}" matched ${totalCount} items; only the first 1000 were counted`);
  }
  return items;
}

function authorType(item) {
  if (item.user?.type === 'Bot') return 'bot';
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

// Accumulates item counts keyed by metric name and tag set, so only tag
// combinations with at least one item become series.
class Counter {
  counts = new Map();

  add(metric, tags) {
    const key = JSON.stringify([metric, tags]);
    this.counts.set(key, (this.counts.get(key) ?? 0) + 1);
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

function repoTags(repoFullName) {
  return [`org:${repoFullName.split('/')[0]}`, `repo:${repoFullName}`];
}

function repoFromItem(item) {
  return item.repository_url.slice(`${GITHUB_API}/repos/`.length);
}

async function collectOpenItems(repo, gauges, now) {
  if (repo.open_issues_count === 0) return;

  // The issues endpoint returns both issues and pull requests.
  const items = await githubGetAll(`${GITHUB_API}/repos/${repo.full_name}/issues?state=open&per_page=100`);
  const base = repoTags(repo.full_name);
  for (const item of items) {
    const isPR = !!item.pull_request;
    const kind = isPR ? 'prs' : 'issues';
    const draftTags = isPR ? [`draft:${!!item.draft}`] : [];
    gauges.add(`${kind}.open`, [
      ...base,
      `age:${ageBucket(item, now)}`,
      `author_type:${authorType(item)}`,
      ...draftTags
    ]);
    for (const label of labelTags(item)) {
      gauges.add(`${kind}.open_by_label`, [...base, `label:${label}`, ...draftTags]);
    }
  }
}

async function main() {
  const now = Date.now();
  const timestamp = Math.floor(now / 1000);

  const repos = (await Promise.all(ORGS.map(listRepos))).flat();
  const repoNames = new Set(repos.map((repo) => repo.full_name));
  console.log(`Found ${repos.length} public repos in ${ORGS.join(', ')}`);

  const gauges = new Counter();
  for (const repo of repos) {
    await collectOpenItems(repo, gauges, now);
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
  for (const org of ORGS) {
    for (const item of await searchInRepos(`org:${org} is:pr is:open draft:false review:none`)) {
      gauges.add('prs.awaiting_review', [
        ...repoTags(repoFromItem(item)),
        `age:${ageBucket(item, now)}`,
        `author_type:${authorType(item)}`
      ]);
    }
    for (const [metric, query] of hourlyQueries) {
      for (const item of await searchInRepos(`org:${org} ${query}`)) {
        counts.add(metric, [...repoTags(repoFromItem(item)), `author_type:${authorType(item)}`]);
      }
    }
  }

  const series = [
    ...gauges.toSeries(GAUGE, timestamp),
    ...counts.toSeries(COUNT, Math.floor(windowStart / 1000), HOUR_MS / 1000)
  ];
  console.log(`Collected ${series.length} series using ${githubRequestCount} GitHub API requests`);

  if (!process.env.DD_API_KEY) {
    console.log('DD_API_KEY is not set, printing series instead of submitting them');
    console.log(JSON.stringify(series, null, 2));
    return;
  }

  await uploadSeriesToDatadog(series);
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
