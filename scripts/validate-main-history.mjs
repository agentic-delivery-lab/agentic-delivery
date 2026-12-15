// agentic-primitive: {"id":"main-history-validator","kind":"validator","enforcement":"deterministic","adrs":["ADR-0004"],"domains":["agentic-delivery-governance"]}
import { execFile } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export class MainHistoryValidationError extends Error {
  constructor(message, exitCode = 1) {
    super(message);
    this.name = 'MainHistoryValidationError';
    this.exitCode = exitCode;
  }
}

async function git(repositoryRoot, args) {
  return execFileAsync('git', ['-C', repositoryRoot, ...args], {
    encoding: 'utf8',
    windowsHide: true,
  });
}

async function listAssociatedPullRequests(commitSha, {
  env = process.env,
  fetchImpl = globalThis.fetch,
} = {}) {
  const repository = env.GITHUB_REPOSITORY;
  const token = env.GH_TOKEN || env.GITHUB_TOKEN;
  if (!repository || !/^[^/]+\/[^/]+$/.test(repository)) {
    throw new MainHistoryValidationError('Main history check: GITHUB_REPOSITORY must identify owner/repository.', 2);
  }
  if (!token) {
    throw new MainHistoryValidationError('Main history check: GH_TOKEN or GITHUB_TOKEN is required to verify merged pull requests.', 2);
  }

  const apiBase = (env.GITHUB_API_URL || 'https://api.github.com').replace(/\/+$/, '');
  const url = `${apiBase}/repos/${repository}/commits/${commitSha}/pulls?per_page=100`;
  let response;
  try {
    response = await fetchImpl(url, {
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'X-GitHub-Api-Version': '2022-11-28',
      },
    });
  } catch (error) {
    throw new MainHistoryValidationError(`Main history check: unable to read pull-request associations for ${commitSha}: ${error.message}`, 2);
  }
  if (!response.ok) {
    throw new MainHistoryValidationError(`Main history check: GitHub returned HTTP ${response.status} while verifying pull-request associations for ${commitSha}.`, 2);
  }

  let pullRequests;
  try {
    pullRequests = await response.json();
  } catch {
    throw new MainHistoryValidationError(`Main history check: GitHub returned invalid pull-request association data for ${commitSha}.`, 2);
  }
  if (!Array.isArray(pullRequests)) {
    throw new MainHistoryValidationError(`Main history check: GitHub returned an unexpected pull-request association response for ${commitSha}.`, 2);
  }
  return pullRequests;
}

function isMergedPullRequestResult(pullRequest, commitSha, repository) {
  return Boolean(
    pullRequest
    && pullRequest.state === 'closed'
    && pullRequest.merged_at
    && typeof pullRequest.merge_commit_sha === 'string'
    && pullRequest.merge_commit_sha.toLowerCase() === commitSha.toLowerCase()
    && pullRequest.base?.ref === 'main'
    && pullRequest.base?.repo?.full_name?.toLowerCase() === repository.toLowerCase(),
  );
}

export async function validateMainHistory({
  base,
  head,
  repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'),
  env = process.env,
  fetchImpl = globalThis.fetch,
  listPullRequests = listAssociatedPullRequests,
} = {}) {
  if (!base || !head) {
    throw new MainHistoryValidationError('Main history check: base and head commits are required.', 2);
  }
  const revisionRange = /^0{40}$/.test(base) ? head : `${base}..${head}`;
  let commitOutput;
  try {
    ({ stdout: commitOutput } = await git(repositoryRoot, ['rev-list', '--first-parent', '--reverse', revisionRange]));
  } catch {
    throw new MainHistoryValidationError('Main history check: base and head must name existing commits.', 2);
  }

  const repository = env.GITHUB_REPOSITORY;
  const commits = commitOutput.trim() ? commitOutput.trim().split('\n') : [];
  if (!commits.length) return true;
  if (!repository || !/^[^/]+\/[^/]+$/.test(repository)) {
    throw new MainHistoryValidationError('Main history check: GITHUB_REPOSITORY must identify owner/repository.', 2);
  }
  const rejected = [];
  for (const commitSha of commits) {
    let pullRequests;
    try {
      pullRequests = await listPullRequests(commitSha, { env, fetchImpl });
    } catch (error) {
      if (error instanceof MainHistoryValidationError) throw error;
      throw new MainHistoryValidationError(`Main history check: unable to verify pull-request association for ${commitSha}: ${error.message}`, 2);
    }
    if (!Array.isArray(pullRequests)) {
      throw new MainHistoryValidationError(`Main history check: GitHub returned an unexpected pull-request association response for ${commitSha}.`, 2);
    }
    const mergedPullRequest = pullRequests.find((pullRequest) => isMergedPullRequestResult(pullRequest, commitSha, repository));
    if (!mergedPullRequest) rejected.push(commitSha);
  }

  if (rejected.length) {
    throw new MainHistoryValidationError(
      `main contains first-parent commits that are not the result of a merged pull request to main:\n${rejected.join('\n')}`,
      1,
    );
  }
  return true;
}

const isMainModule = process.argv[1]
  && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainModule) {
  if (process.argv.length !== 4) {
    process.stderr.write(`Usage: ${path.basename(process.argv[1])} <base commit> <head commit>\n`);
    process.exitCode = 2;
  } else {
    try {
      await validateMainHistory({
        base: process.argv[2],
        head: process.argv[3],
      });
      process.stdout.write('Main history check passed: every new first-parent commit is associated with a merged pull request to main.\n');
    } catch (error) {
      process.stderr.write(`${error.message}\n`);
      process.exitCode = error.exitCode ?? 1;
    }
  }
}
