#!/usr/bin/env node

import { execSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { compareVersions, getChromiumVersionFromDEPS } from './lib/utils.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ELECTRON_DIR = resolve(__dirname, '..');

const CL_REGEX =
  /https:\/\/chromium-review\.googlesource\.com\/c\/(chromium\/src|devtools\/devtools-frontend|v8\/v8)\/\+\/(\d+)(#\S+)?/g;
const ROLLER_BRANCH_PATTERN = /^roller\/chromium\/(.+)$/;
const MERGE_MSG_REGEX = /^Merge (?:remote-tracking )?branch '([^']+)'(?: of \S+)?(?: into (.+))?$/;
const DEPS_BUMP_MSG_REGEX = /^chore: bump chromium in DEPS to (\S+)$/;
const PATCHES_UPDATE_MSG = 'chore: update patches';
const LIBCXX_FILENAMES_UPDATE_MSG = 'chore: update libc++ filenames';
const LIBCXX_FILENAMES_FILE = 'filenames.libcxx.gni';
const SISO_REVISION_UPDATE_MSG = 'chore: update siso revision';
const SISO_REVISION_FILE = 'build/siso_revision';

function getCLLabel(cl) {
  const [owner, repo] = cl.fullRepo.split('/');
  return `${owner === 'chromium' ? '' : `${repo} `}CL ${cl.clNumber}`;
}

function getCurrentBranch() {
  // In CI, use `GITHUB_HEAD_REF` since we checkout the PR branch in detached HEAD state
  if (process.env.GITHUB_HEAD_REF) {
    return process.env.GITHUB_HEAD_REF;
  }

  try {
    return execSync('git rev-parse --abbrev-ref HEAD', {
      cwd: ELECTRON_DIR,
      encoding: 'utf8'
    }).trim();
  } catch {
    console.error('Could not determine current git branch');
    process.exit(1);
  }
}

function getCommitsSinceMergeBase(mergeBase) {
  try {
    const output = execSync(`git log --format=%H%n%B%n---COMMIT_END--- ${mergeBase}..HEAD`, {
      cwd: ELECTRON_DIR,
      encoding: 'utf8'
    });

    const commits = [];
    const parts = output.split('---COMMIT_END---');

    for (const part of parts) {
      const trimmed = part.trim();
      if (!trimmed) continue;

      const lines = trimmed.split('\n');
      const sha = lines[0];
      const message = lines.slice(1).join('\n');

      if (sha && message) {
        commits.push({ sha, message });
      }
    }

    return commits;
  } catch {
    return [];
  }
}

function getChangedFilesForCommit(sha) {
  try {
    return execSync(`git diff-tree --no-commit-id --name-only -r ${sha}`, {
      cwd: ELECTRON_DIR,
      encoding: 'utf8'
    })
      .trim()
      .split('\n')
      .filter(Boolean);
  } catch {
    return null;
  }
}

function getCommitParents(sha) {
  try {
    const output = execSync(`git rev-list --parents -n 1 ${sha}`, {
      cwd: ELECTRON_DIR,
      encoding: 'utf8'
    }).trim();
    // Output format: "<commit> [<parent1> <parent2> ...]"
    return output.split(/\s+/).slice(1).filter(Boolean);
  } catch {
    return [];
  }
}

function getMergeCombinedDiff(sha) {
  try {
    // A dense combined diff (--cc) only shows hunks that differ from *all*
    // parents, so a clean merge (no conflict resolution or "evil merge"
    // changes of its own) produces empty output.
    return execSync(`git diff-tree --cc -r --no-commit-id ${sha}`, {
      cwd: ELECTRON_DIR,
      encoding: 'utf8',
      maxBuffer: 100 * 1024 * 1024
    });
  } catch {
    return null;
  }
}

function getCommitDiffForFile(sha, filename) {
  try {
    return execSync(`git show --format= ${sha} -- ${filename}`, {
      cwd: ELECTRON_DIR,
      encoding: 'utf8'
    });
  } catch {
    return null;
  }
}

function getChromiumVersionForCommit(sha) {
  try {
    const depsContent = execSync(`git show ${sha}:DEPS`, {
      cwd: ELECTRON_DIR,
      encoding: 'utf8'
    });
    return getChromiumVersionFromDEPS(depsContent);
  } catch {
    return null;
  }
}

function getParentChromiumVersion(sha) {
  try {
    const depsContent = execSync(`git show ${sha}^:DEPS`, {
      cwd: ELECTRON_DIR,
      encoding: 'utf8'
    });
    return getChromiumVersionFromDEPS(depsContent);
  } catch {
    return null;
  }
}

const FETCH_MAX_ATTEMPTS = 4;
const FETCH_BASE_DELAY_MS = 1000;

// Gerrit and Chromium Dash occasionally return transient errors when hit with
// many requests in a row, so retry on 429, 5xx, or a network error with
// exponential backoff (1s, 2s, 4s). Other responses are returned immediately.
async function fetchWithRetry(url) {
  for (let attempt = 1; ; attempt++) {
    const isLastAttempt = attempt >= FETCH_MAX_ATTEMPTS;
    try {
      const response = await fetch(url);
      const isRetryable = response.status === 429 || response.status >= 500;
      if (!isRetryable || isLastAttempt) {
        return response;
      }
    } catch (error) {
      if (isLastAttempt) throw error;
    }

    await new Promise((resolve) => setTimeout(resolve, FETCH_BASE_DELAY_MS * 2 ** (attempt - 1)));
  }
}

async function fetchChromiumDashCommit(commitSha, repo) {
  const url = `https://chromiumdash.appspot.com/fetch_commit?commit=${commitSha}&repo=${repo}`;
  const response = await fetchWithRetry(url);

  if (!response.ok) {
    return { httpStatus: response.status };
  }

  try {
    return await response.json();
  } catch {
    return null;
  }
}

// Upstream fixes are often cherry-picked back to the release branch a roller
// is tracking, so the original CL lands outside the roll range while its
// cherry-pick lands inside it. Chromium Dash lists those cherry-picks in the
// commit's `relations`; return the first one whose earliest version is in range.
async function findInRangeCherryPick(dashDetails, commitSha, repo, isInRange) {
  const cherryPicks = (dashDetails.relations ?? []).filter((rel) => rel.relation_type === 'CHERRY_PICK');

  for (const relation of cherryPicks) {
    // Take whichever side of the relation isn't the commit we started from
    const relatedSha = relation.from_commit === commitSha ? relation.to_commit : relation.from_commit;
    if (!relatedSha || relatedSha === commitSha) continue;

    const relatedDetails = await fetchChromiumDashCommit(relatedSha, repo);
    if (relatedDetails?.earliest && isInRange(relatedDetails.earliest)) {
      return { commitSha: relatedSha, earliest: relatedDetails.earliest };
    }
  }

  return null;
}

async function getGerritPatchDetails(clUrl) {
  const parsedUrl = new URL(clUrl);
  const match = /^\/c\/(.+?)\/\+\/(\d+)/.exec(parsedUrl.pathname);
  if (!match) {
    return null;
  }

  const [, repo, number] = match;
  const changeId = `${repo}~${number}`;
  const url = `https://chromium-review.googlesource.com/changes/${encodeURIComponent(changeId)}?o=CURRENT_REVISION`;
  const response = await fetchWithRetry(url);

  if (!response.ok) {
    return { httpStatus: response.status };
  }

  try {
    // Gerrit returns JSON with a magic prefix
    const text = await response.text();
    const jsonText = text.startsWith(")]}'") ? text.substring(4) : text;
    const data = JSON.parse(jsonText);

    // Get the current revision's commit SHA
    const currentRevision = data.current_revision;
    return {
      commitSha: currentRevision,
      project: data.project,
      subject: data.subject
    };
  } catch {
    return null;
  }
}

async function main() {
  const currentBranch = getCurrentBranch();

  // Check if we're on a roller/chromium/* branch
  const branchMatch = ROLLER_BRANCH_PATTERN.exec(currentBranch);
  if (!branchMatch) {
    console.log(`Not on a roller/chromium/* branch (current: ${currentBranch}), skipping lint.`);
    process.exit(0);
  }

  const targetBranch = branchMatch[1];
  console.log(`Linting roller branch: ${currentBranch} (target: ${targetBranch})`);

  // Get the merge base with the target branch
  let mergeBase;
  try {
    mergeBase = execSync(`git merge-base HEAD origin/${targetBranch}`, {
      cwd: ELECTRON_DIR,
      encoding: 'utf8'
    }).trim();
  } catch {
    console.error(`Could not determine merge base with origin/${targetBranch}`);
    process.exit(1);
  }

  // Get version range
  const baseVersion = getChromiumVersionForCommit(mergeBase);
  const depsContent = await fs.readFile(resolve(ELECTRON_DIR, 'DEPS'), 'utf8');
  const newVersion = getChromiumVersionFromDEPS(depsContent);

  if (!baseVersion || !newVersion) {
    console.error('Could not determine Chromium version range');
    console.error(`  Base version: ${baseVersion ?? 'unknown'}`);
    console.error(`  New version: ${newVersion ?? 'unknown'}`);
    process.exit(1);
  }

  console.log(`Chromium version range: ${baseVersion} -> ${newVersion}`);

  // Get all commits since merge base
  const commits = getCommitsSinceMergeBase(mergeBase);
  console.log(`Found ${commits.length} commits to check`);

  let hasErrors = false;
  const checkedCLs = new Map(); // Cache CL check results

  // Collect all commit titles for fixup validation
  const commitTitles = new Set(commits.map((c) => c.message.split('\n')[0]));

  for (const commit of commits) {
    const shortSha = commit.sha.substring(0, 7);
    const firstLine = commit.message.split('\n')[0];

    // Check for Skip-Lint trailer
    const skipLintMatch = /^Skip-Lint:\s*(.+)$/m.exec(commit.message);
    if (skipLintMatch) {
      console.log(`\nSkipping commit ${shortSha}: ${firstLine}`);
      console.log(`  ⏭️  Reason: ${skipLintMatch[1]}`);
      continue;
    }

    console.log(`\nChecking commit ${shortSha}: ${firstLine}`);

    // Validate fixup commits reference an existing commit title
    if (firstLine.startsWith('fixup! ')) {
      const targetTitle = firstLine.slice('fixup! '.length);
      if (!commitTitles.has(targetTitle)) {
        console.error(`  ❌ fixup! commit does not match any other commit title`);
        console.error(`     Target: "${targetTitle}"`);
        hasErrors = true;
      }
      continue;
    }

    // Validate merge commits (e.g. "Merge branch 'main' into roller/chromium/main")
    const mergeMatch = MERGE_MSG_REGEX.exec(firstLine);
    const parents = getCommitParents(commit.sha);
    const isMergeCommit = parents.length > 1;

    if (mergeMatch || isMergeCommit) {
      let commitValid = true;

      if (!isMergeCommit) {
        console.error(`  ❌ Commit message looks like a merge but the commit has a single parent`);
        hasErrors = true;
        commitValid = false;
      } else if (!mergeMatch) {
        console.error(`  ❌ Merge commit message does not match the expected format`);
        console.error(`     Expected: "Merge branch '${targetBranch}' into ${currentBranch}"`);
        console.error(`     Got:      "${firstLine}"`);
        hasErrors = true;
        commitValid = false;
      } else {
        // The merged-in branch must be the base (target) branch
        const mergedBranch = mergeMatch[1].replace(/^origin\//, '');
        if (mergedBranch !== targetBranch) {
          console.error(
            `  ❌ Merge commit merges in '${mergeMatch[1]}' but expected the base branch '${targetBranch}'`
          );
          hasErrors = true;
          commitValid = false;
        }
      }

      // Must be an "empty" merge — only merging in the base branch, with no
      // direct changes of its own (no conflict resolution or evil-merge edits)
      // If merge conflicts were resolved, the commit should stat that with `Skip-Lint`
      if (isMergeCommit) {
        const combinedDiff = getMergeCombinedDiff(commit.sha);
        if (combinedDiff === null) {
          console.error(`  ❌ Could not determine the combined diff for merge commit`);
          hasErrors = true;
          commitValid = false;
        } else if (combinedDiff.trim().length > 0) {
          const files = [...combinedDiff.matchAll(/^diff --(?:cc|combined) (.+)$/gm)].map((m) => m[1]);
          const filesDesc = files.length > 0 ? files.join(', ') : 'unknown';
          console.error(`  ❌ Merge commit is not empty — it introduces direct changes to: ${filesDesc}`);
          console.error(`     If this is intentional use Skip-Lint in the commit message to explain`);
          hasErrors = true;
          commitValid = false;
        }
      }

      if (commitValid) {
        console.log(`  ✅ Merge commit is valid`);
      }
      continue;
    }

    // Validate Chromium version bump commits
    const parentVersion = getParentChromiumVersion(commit.sha);
    const commitVersion = getChromiumVersionForCommit(commit.sha);
    const depsVersionChanged = parentVersion && commitVersion && parentVersion !== commitVersion;
    const bumpMsgMatch = DEPS_BUMP_MSG_REGEX.exec(firstLine);

    if (depsVersionChanged) {
      const changedFiles = getChangedFilesForCommit(commit.sha);

      // Must be the only change in the commit
      if (!changedFiles || changedFiles.length !== 1 || changedFiles[0] !== 'DEPS') {
        const filesDesc = changedFiles ? changedFiles.join(', ') : 'unknown';
        console.error(`  ❌ Commit changes chromium_version in DEPS but also modifies other files: ${filesDesc}`);
        hasErrors = true;
      }

      // Commit message must match the expected pattern
      if (!bumpMsgMatch) {
        console.error(`  ❌ Commit changes chromium_version in DEPS but message does not match expected format`);
        console.error(`     Expected: "chore: bump chromium in DEPS to ${commitVersion}"`);
        console.error(`     Got:      "${firstLine}"`);
        hasErrors = true;
      } else if (bumpMsgMatch[1] !== commitVersion) {
        console.error(`  ❌ Chromium version in commit message does not match DEPS`);
        console.error(`     Message version: ${bumpMsgMatch[1]}`);
        console.error(`     DEPS version:    ${commitVersion}`);
        hasErrors = true;
      } else {
        console.log(`  ✅ DEPS bump commit to ${commitVersion} is valid`);
      }

      continue;
    }

    if (bumpMsgMatch && !depsVersionChanged) {
      console.error(`  ❌ Commit message says it bumps chromium in DEPS but chromium_version was not changed`);
      hasErrors = true;
      continue;
    }

    // Validate "chore: update patches" commits
    if (firstLine === PATCHES_UPDATE_MSG) {
      let commitValid = true;

      const changedFiles = getChangedFilesForCommit(commit.sha);
      if (!changedFiles || changedFiles.length === 0) {
        console.error(`  ❌ Could not determine changed files for "${PATCHES_UPDATE_MSG}" commit`);
        hasErrors = true;
        continue;
      }

      // Must only contain non-content changes to files under patches/
      // Mirrors the logic in build-tools `e patches --commit-updates`
      for (const filename of changedFiles) {
        if (!filename.startsWith('patches/')) {
          console.error(`  ❌ "${PATCHES_UPDATE_MSG}" commit modifies non-patch file: ${filename}`);
          hasErrors = true;
          commitValid = false;
          continue;
        }

        const fileDiff = getCommitDiffForFile(commit.sha, filename);
        if (fileDiff === null) {
          console.error(`  ❌ Could not get diff for ${filename}`);
          hasErrors = true;
          commitValid = false;
          continue;
        }

        const changedLines = fileDiff.matchAll(/^[-+].*$/gm);
        for (const line of changedLines) {
          // Allowed non-content changes: diff metadata (`--- `/`+++ ` file
          // headers, `index `, `@@ ` hunk headers) and context line changes
          // (`^[-+] `), which only reflect upstream drift around the patched
          // region, not changes to what the patch itself adds or removes.
          if (!line[0].match(/^[-+]( |(--|\+\+|index|@@) )/)) {
            console.error(`  ❌ "${PATCHES_UPDATE_MSG}" commit contains content changes in ${filename}`);
            hasErrors = true;
            commitValid = false;
            break;
          }
        }
      }

      if (commitValid) {
        console.log(`  ✅ "${PATCHES_UPDATE_MSG}" commit is valid`);
      }
      continue;
    }

    // Validate "chore: update libc++ filenames" commits
    if (firstLine === LIBCXX_FILENAMES_UPDATE_MSG) {
      const changedFiles = getChangedFilesForCommit(commit.sha);

      if (!changedFiles || changedFiles.length !== 1 || changedFiles[0] !== LIBCXX_FILENAMES_FILE) {
        const filesDesc = changedFiles ? changedFiles.join(', ') : 'unknown';
        console.error(
          `  ❌ "${LIBCXX_FILENAMES_UPDATE_MSG}" commit must only modify ${LIBCXX_FILENAMES_FILE}, but changes: ${filesDesc}`
        );
        hasErrors = true;
      } else {
        console.log(`  ✅ "${LIBCXX_FILENAMES_UPDATE_MSG}" commit is valid`);
      }

      continue;
    }

    // Validate "chore: update siso revision" commits
    if (firstLine === SISO_REVISION_UPDATE_MSG) {
      const changedFiles = getChangedFilesForCommit(commit.sha);

      if (!changedFiles || changedFiles.length !== 1 || changedFiles[0] !== SISO_REVISION_FILE) {
        const filesDesc = changedFiles ? changedFiles.join(', ') : 'unknown';
        console.error(
          `  ❌ "${SISO_REVISION_UPDATE_MSG}" commit must only modify ${SISO_REVISION_FILE}, but changes: ${filesDesc}`
        );
        hasErrors = true;
      } else {
        console.log(`  ✅ "${SISO_REVISION_UPDATE_MSG}" commit is valid`);
      }

      continue;
    }

    const cls = [...commit.message.matchAll(CL_REGEX)].map((match) => ({
      url: match[0],
      fullRepo: match[1],
      clNumber: match[2],
      fragment: match[3] ?? null
    }));

    if (cls.length === 0) {
      console.error(`  ❌ Commit does not match any allowed pattern and references no CLs`);
      console.error(
        `     Allowed: fixup! commit, merge commit, "chore: bump chromium in DEPS to <version>", "${PATCHES_UPDATE_MSG}", "${LIBCXX_FILENAMES_UPDATE_MSG}", "${SISO_REVISION_UPDATE_MSG}", or a commit referencing one or more CLs`
      );
      hasErrors = true;
      continue;
    }

    for (const cl of cls) {
      const repo = cl.fullRepo.split('/')[0];
      const clLabel = getCLLabel(cl);

      // Skip CLs annotated with #nolint
      if (cl.fragment === '#nolint') {
        console.log(`  ⏭️  ${clLabel}: skipped (#nolint)`);
        continue;
      }

      // Check cache first (use URL as key to distinguish same CL number across repos)
      if (checkedCLs.has(cl.url)) {
        const cached = checkedCLs.get(cl.url);
        if (cached.valid) {
          console.log(`  ✅ ${clLabel}: (already validated)`);
        } else {
          console.error(`  ❌ ${clLabel}: ${cached.error}`);
          hasErrors = true;
        }
        continue;
      }

      // Fetch Gerrit details to get commit SHA
      const gerritDetails = await getGerritPatchDetails(cl.url);

      if (!gerritDetails || gerritDetails.httpStatus) {
        const status = gerritDetails?.httpStatus ? ` (HTTP ${gerritDetails.httpStatus})` : '';
        const error = `Could not fetch CL details from Gerrit${status}`;
        checkedCLs.set(cl.url, { valid: false, error });
        console.error(`  ❌ ${clLabel}: ${error}`);
        hasErrors = true;
        continue;
      }

      // Fetch from Chromium Dash to get the earliest version
      const dashDetails = await fetchChromiumDashCommit(gerritDetails.commitSha, repo);

      if (!dashDetails || dashDetails.httpStatus) {
        const status = dashDetails?.httpStatus ? ` (HTTP ${dashDetails.httpStatus})` : '';
        const error = `Could not fetch commit details from Chromium Dash${status}`;
        checkedCLs.set(cl.url, { valid: false, error });
        console.error(`  ❌ ${clLabel}: ${error}`);
        hasErrors = true;
        continue;
      }

      const clEarliestVersion = dashDetails.earliest;

      if (!clEarliestVersion) {
        const error = 'CL has no earliest version (may not be merged yet)';
        checkedCLs.set(cl.url, { valid: false, error });
        console.error(`  ❌ ${clLabel}: ${error}`);
        hasErrors = true;
        continue;
      }

      // CL should have landed after the base version and at or before the new version
      const isInRange = (version) =>
        compareVersions(version, baseVersion) > 0 && compareVersions(version, newVersion) <= 0;

      if (!isInRange(clEarliestVersion)) {
        const cherryPick = await findInRangeCherryPick(dashDetails, gerritDetails.commitSha, repo, isInRange);

        if (!cherryPick) {
          const error = `CL earliest version ${clEarliestVersion} is outside roller range (${baseVersion} -> ${newVersion})`;
          checkedCLs.set(cl.url, { valid: false, error });
          console.error(`  ❌ ${clLabel}: ${error}`);
          hasErrors = true;
          continue;
        }

        checkedCLs.set(cl.url, { valid: true, subject: gerritDetails.subject });
        console.log(
          `  ✅ ${clLabel}: version ${clEarliestVersion} is outside range, but cherry-pick ${cherryPick.commitSha.substring(0, 7)} (version ${cherryPick.earliest}) is within range`
        );
        continue;
      }

      checkedCLs.set(cl.url, { valid: true, subject: gerritDetails.subject });
      console.log(`  ✅ ${clLabel}: version ${clEarliestVersion} is within range`);
    }

    // If exactly one CL is referenced (excluding #nolint), the commit title
    // must be the CL number followed by the CL subject.
    const enforceableCLs = cls.filter((cl) => cl.fragment !== '#nolint');
    if (enforceableCLs.length === 1) {
      const cl = enforceableCLs[0];
      const clLabel = getCLLabel(cl);
      const cached = checkedCLs.get(cl.url);
      const clSubject = cached?.subject;
      if (clSubject) {
        const expectedTitle = `${cl.clNumber}: ${clSubject}`;
        if (firstLine !== expectedTitle) {
          console.error(`  ❌ Commit title does not match the expected format for referenced ${clLabel}`);
          console.error(`     Expected: "${expectedTitle}"`);
          console.error(`     Got:      "${firstLine}"`);
          hasErrors = true;
        } else {
          console.log(`  ✅ Commit title matches ${clLabel} subject`);
        }
      }
    }
  }

  console.log(hasErrors ? '\n❌ Lint failed' : '\n✅ Lint passed');
  if (hasErrors) {
    console.log('  NOTE: Add "Skip-Lint: <reason>" to a commit message to skip linting that commit.');
  }
  // TODO(dsanders11): Remove the exit code guard once we're confident Claude follows the guidelines
  process.exit(hasErrors && process.env.CI ? 1 : 0);
}

if ((await fs.realpath(process.argv[1])) === fileURLToPath(import.meta.url)) {
  main()
    .then(() => {
      process.exit(0);
    })
    .catch((err) => {
      console.error(`ERROR: ${err.message}`);
      process.exit(1);
    });
}
