#!/usr/bin/env node
/**
 * PR Review Brief: turn pull request metadata into a review aid and publish it
 * on the pull request's Artifacts tab (Pull Request Artifacts, public preview).
 *
 * Env:
 *   GITHUB_REPOSITORY  owner/repo (Actions provides this)
 *   PR_NUMBER          pull request number
 *   GH_TOKEN           token with pull-requests: write (GITHUB_TOKEN also works)
 *   GITHUB_API_URL     optional, defaults to https://api.github.com
 *   ARTIFACT_NAME      optional, defaults to "PR Review Brief"
 *   DRY_RUN=1          write OUT_FILE (default pr-review-brief.md) and skip PUT
 */

import {writeFileSync} from 'node:fs';

const apiUrl = (process.env.GITHUB_API_URL || 'https://api.github.com').replace(/\/+$/, '');
const repository = process.env.GITHUB_REPOSITORY || '';
const pullNumber = process.env.PR_NUMBER || '';
const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN || '';
const artifactName = process.env.ARTIFACT_NAME || 'PR Review Brief';
const dryRun = process.env.DRY_RUN === '1';
const outFile = process.env.OUT_FILE || 'pr-review-brief.md';

if (!/^[^/]+\/[^/]+$/.test(repository) || !/^[1-9]\d*$/.test(pullNumber) || !token) {
  console.error('Set GITHUB_REPOSITORY, PR_NUMBER, and GH_TOKEN (or GITHUB_TOKEN).');
  process.exit(1);
}

async function request(path, {method = 'GET', body} = {}) {
  const headers = {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'herdr-jev-pr-review-brief',
  };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(apiUrl + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok) {
    const detail = (await response.text()).replace(/\s+/g, ' ').slice(0, 300);
    throw new Error(`${method} ${path} -> ${response.status} ${detail}`);
  }
  return response;
}

const getJson = async (path) => (await request(path)).json();

async function getPages(path, maxPages = 10) {
  const items = [];
  for (let page = 1; page <= maxPages; page++) {
    const separator = path.includes('?') ? '&' : '?';
    const batch = await getJson(`${path}${separator}per_page=100&page=${page}`);
    if (!Array.isArray(batch)) throw new Error('Expected an array from ' + path);
    items.push(...batch);
    if (batch.length < 100) break;
  }
  return items;
}

const escapeCell = (value) => String(value).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
const short = (sha) => String(sha).slice(0, 7);

function fileUrl(ref, filename) {
  const encoded = filename.split('/').map(encodeURIComponent).join('/');
  return `https://github.com/${repository}/blob/${ref}/${encoded}`;
}

const pull = await getJson(`/repos/${repository}/pulls/${pullNumber}`);
if (pull.state !== 'open') {
  console.log(`PR #${pullNumber} is ${pull.state}; not publishing a review brief.`);
  process.exit(0);
}

const headSha = pull.head.sha;
const files = await getPages(`/repos/${repository}/pulls/${pullNumber}/files`);
const commits = await getPages(`/repos/${repository}/pulls/${pullNumber}/commits`);

let checkRuns = [];
try {
  for (let page = 1; page <= 10; page++) {
    const data = await getJson(`/repos/${repository}/commits/${headSha}/check-runs?per_page=100&page=${page}`);
    const batch = data.check_runs || [];
    checkRuns.push(...batch);
    if (batch.length < 100) break;
  }
} catch (error) {
  console.warn(`Could not read check runs: ${error.message}`);
}

const linkedIssues = new Set();
const closingPattern = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s*:?\s*(?:#(\d+)|https?:\/\/github\.com\/[^/\s]+\/[^/\s]+\/issues\/(\d+))/gi;
for (const match of String(pull.body || '').matchAll(closingPattern)) {
  linkedIssues.add(match[1] || match[2]);
}

const byDirectory = new Map();
for (const file of files) {
  const key = file.filename.includes('/') ? file.filename.split('/')[0] + '/' : '(root)';
  const current = byDirectory.get(key) || {key, files: 0, additions: 0, deletions: 0};
  current.files += 1;
  current.additions += file.additions;
  current.deletions += file.deletions;
  byDirectory.set(key, current);
}
const directories = [...byDirectory.values()]
  .sort((a, b) => (b.additions + b.deletions) - (a.additions + a.deletions))
  .slice(0, 12);

const lines = [];
lines.push('<!-- pr-review-brief:v1 -->', '# PR Review Brief', '');
lines.push(`**[${escapeCell(pull.title)}](${pull.html_url})**`, '');
lines.push(`- Author: [${pull.user.login}](https://github.com/${pull.user.login})`);
lines.push(
  '- State: ' + (pull.draft ? 'Draft' : 'Open') +
  (pull.mergeable === true ? ' · no merge conflicts reported' : pull.mergeable === false ? ' · merge conflicts reported' : '')
);
lines.push(`- Branch: \`${pull.head.ref}\` → \`${pull.base.ref}\``);
lines.push('- Head commit: `' + headSha + '`');
lines.push('- Size: ' + pull.changed_files + ' changed file(s), +' + pull.additions + ' / −' + pull.deletions + ', ' + pull.commits + ' commit(s)');
if (pull.labels?.length) lines.push('- Labels: ' + pull.labels.map((label) => escapeCell(label.name)).join(', '));
if (linkedIssues.size) lines.push('- Closing keywords in the PR body reference: ' + [...linkedIssues].map((number) => '#' + number).join(', '));
lines.push('');

lines.push('## Where to look first', '');
if (files.length === 0) {
  lines.push('The API returned no changed files for this pull request.');
} else {
  const focus = [...files].sort((a, b) => (b.additions + b.deletions) - (a.additions + a.deletions)).slice(0, 5);
  lines.push('Largest changed files by line churn — a reading aid, not a judgement about importance:', '');
  focus.forEach((file, index) => {
    lines.push((index + 1) + '. [' + escapeCell(file.filename) + '](' + fileUrl(headSha, file.filename) + ') — +' + file.additions + ' / −' + file.deletions);
  });
}
lines.push('');

if (directories.length) {
  lines.push('## Scope by directory', '', '| Directory | Files | Additions | Deletions |', '| --- | ---: | ---: | ---: |');
  for (const directory of directories) {
    lines.push('| ' + escapeCell(directory.key) + ' | ' + directory.files + ' | +' + directory.additions + ' | −' + directory.deletions + ' |');
  }
  lines.push('');
}

lines.push('## Changed files (' + files.length + ')', '');
if (files.length) {
  const shown = [...files].sort((a, b) => (b.additions + b.deletions) - (a.additions + a.deletions)).slice(0, 30);
  lines.push('| File | Status | Additions | Deletions |', '| --- | --- | ---: | ---: |');
  for (const file of shown) {
    lines.push('| [' + escapeCell(file.filename) + '](' + fileUrl(headSha, file.filename) + ') | ' + file.status + ' | +' + file.additions + ' | −' + file.deletions + ' |');
  }
  if (files.length > shown.length) lines.push('', 'Showing the ' + shown.length + ' largest of ' + files.length + ' changed files. The PR Files changed tab has the full list.');
  lines.push('');
}

lines.push('## Commits (' + commits.length + ')', '');
if (commits.length === 0) {
  lines.push('No commits returned by the API.');
} else {
  const shown = commits.slice(-15);
  for (const commit of shown) {
    const message = String(commit.commit?.message || '').split('\n')[0].replace(/\s+/g, ' ');
    lines.push('- [`' + short(commit.sha) + '`](https://github.com/' + repository + '/commit/' + commit.sha + ') ' + escapeCell(message));
  }
  if (commits.length > shown.length) lines.push('- …and ' + (commits.length - shown.length) + ' more commit(s)');
}
lines.push('');

lines.push('## Checks at generation time', '');
if (checkRuns.length === 0) {
  lines.push('No check runs were reported for this commit when the brief was generated.');
} else {
  lines.push('| Check | Status | Conclusion |', '| --- | --- | --- |');
  for (const check of checkRuns.slice(0, 20)) {
    lines.push('| ' + escapeCell(check.name) + ' | ' + check.status + ' | ' + (check.conclusion || '—') + ' |');
  }
  if (checkRuns.length > 20) lines.push('', '…and ' + (checkRuns.length - 20) + ' more check runs.');
}
lines.push('', '---', '', 'Generated for commit `' + headSha + '` from GitHub pull request metadata. This brief is a reading aid, not a review, approval, or CI verdict.');
lines.push('');

const body = lines.join('\n');

if (dryRun) {
  writeFileSync(outFile, body);
  console.log('Wrote ' + outFile + ' (' + body.length + ' chars, ' + files.length + ' files).');
  process.exit(0);
}

const latest = await getJson('/repos/' + repository + '/pulls/' + pullNumber);
if (latest.state !== 'open' || latest.head.sha !== headSha) {
  console.log('The pull request changed while the brief was generated; not publishing. Re-run the workflow.');
  process.exit(0);
}

const artifactPath = '/repos/' + repository + '/pulls/' + pullNumber + '/artifacts/' + encodeURIComponent(artifactName);
const response = await request(artifactPath, {method: 'PUT', body: {type: 'generic', body, commit_oid: headSha}});
const artifact = await response.json();
console.log('Published "' + artifact.name + '" (artifact #' + artifact.number + ') for ' + short(headSha) + ' with HTTP ' + response.status + '.');
