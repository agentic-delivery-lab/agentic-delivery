import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { validateConfigFiles } from '../../scripts/validate-config-files.mjs';
import { validateMainHistory } from '../../scripts/validate-main-history.mjs';
import { validatePullRequestTitle } from '../../scripts/validate-pull-request-title.mjs';
import { runNodeScript } from '../helpers/process.mjs';

const repositoryRoot = path.resolve(import.meta.dirname, '../..');
const execFileAsync = promisify(execFile);

async function git(root, args) {
  return execFileAsync('git', ['-C', root, ...args], { encoding: 'utf8', windowsHide: true });
}

async function historyFixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'agentic-delivery-history-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await git(root, ['init', '--quiet', '-b', 'main']);
  await git(root, ['config', 'user.name', 'Delivery test']);
  await git(root, ['config', 'user.email', 'delivery-test@example.invalid']);
  await writeFile(path.join(root, 'README.md'), 'initial\n');
  await git(root, ['add', 'README.md']);
  await git(root, ['-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'chore: 🔧 initialize history fixture']);
  return root;
}

const githubRepository = 'agentic-delivery-lab/agentic-delivery';

function mergedPullRequestFor(commitSha, {
  state = 'closed',
  mergedAt = '2026-12-15T10:00:00Z',
  baseRef = 'main',
  baseRepository = githubRepository,
  mergeCommitSha = commitSha,
} = {}) {
  return {
    number: 123,
    state,
    merged_at: mergedAt,
    merge_commit_sha: mergeCommitSha,
    base: {
      ref: baseRef,
      repo: { full_name: baseRepository },
    },
    html_url: 'https://github.com/agentic-delivery-lab/agentic-delivery/pull/123',
  };
}

test('validates pull-request titles through commitlint and Gitmoji', async () => {
  const runCommitlint = async () => ({ status: 0, stdout: '', stderr: '' });
  await validatePullRequestTitle({
    title: 'feat(delivery): ✨ add portable checks',
    repositoryRoot,
    runInputImpl: runCommitlint,
  });

  await assert.rejects(
    validatePullRequestTitle({
      title: 'feat(delivery): add checks',
      repositoryRoot,
      runInputImpl: runCommitlint,
    }),
    (error) => error.exitCode === 1 && /Gitmoji validation failed/.test(error.message),
  );
  await assert.rejects(
    validatePullRequestTitle({
      title: 'feat(delivery): ✨ add checks',
      repositoryRoot,
      runInputImpl: async () => ({ status: 1, stdout: '', stderr: '' }),
    }),
    (error) => error.exitCode === 1 && /Conventional Commit validation failed/.test(error.message),
  );
});

test('rejects missing pull-request title usage', async () => {
  const result = await runNodeScript(path.join(repositoryRoot, 'scripts/validate-pull-request-title.mjs'), [], {
    cwd: repositoryRoot,
    env: { ...process.env, PR_TITLE: '' },
  });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /PR_TITLE is required/);
});

test('rejects direct commits and accepts merge commits and squash commits produced by merged PRs', async (t) => {
  const root = await historyFixture(t);
  const base = (await git(root, ['rev-parse', 'HEAD'])).stdout.trim();
  await writeFile(path.join(root, 'direct.txt'), 'direct\n');
  await git(root, ['add', 'direct.txt']);
  await git(root, ['-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'docs: 📝 direct change']);
  const directHead = (await git(root, ['rev-parse', 'HEAD'])).stdout.trim();
  await assert.rejects(
    validateMainHistory({
      base,
      head: directHead,
      repositoryRoot: root,
      env: { GITHUB_REPOSITORY: githubRepository },
      listPullRequests: async () => [],
    }),
    (error) => error.exitCode === 1 && /not the result of a merged pull request to main/.test(error.message),
  );

  await git(root, ['switch', '--quiet', '-c', 'side-branch']);
  await writeFile(path.join(root, 'side.txt'), 'side\n');
  await git(root, ['add', 'side.txt']);
  await git(root, ['-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'docs: 📝 side change']);
  await git(root, ['switch', '--quiet', 'main']);
  await git(root, ['merge', '--quiet', '--no-ff', 'side-branch', '-m', "Merge branch 'side-branch' into main"]);
  const mergeHead = (await git(root, ['rev-parse', 'HEAD'])).stdout.trim();
  await validateMainHistory({
    base: directHead,
    head: mergeHead,
    repositoryRoot: root,
    env: { GITHUB_REPOSITORY: githubRepository },
    listPullRequests: async (sha) => sha === mergeHead ? [mergedPullRequestFor(sha)] : [],
  });

  const squashBase = mergeHead;
  await writeFile(path.join(root, 'squashed.txt'), 'reviewed through a pull request\n');
  await git(root, ['add', 'squashed.txt']);
  await git(root, ['-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'feat: ✨ squash-merged reviewed change']);
  const squashHead = (await git(root, ['rev-parse', 'HEAD'])).stdout.trim();
  await validateMainHistory({
    base: squashBase,
    head: squashHead,
    repositoryRoot: root,
    env: { GITHUB_REPOSITORY: githubRepository },
    listPullRequests: async (sha) => sha === squashHead ? [mergedPullRequestFor(sha)] : [],
  });

  await assert.rejects(
    validateMainHistory({
      base: squashBase,
      head: squashHead,
      repositoryRoot: root,
      env: { GITHUB_REPOSITORY: githubRepository },
      listPullRequests: async (sha) => sha === squashHead
        ? [mergedPullRequestFor(sha, { mergeCommitSha: base })]
        : [],
    }),
    (error) => error.exitCode === 1 && /not the result of a merged pull request to main/.test(error.message),
  );

  for (const invalidPullRequest of [
    mergedPullRequestFor(squashHead, { baseRef: 'release' }),
    mergedPullRequestFor(squashHead, { baseRepository: 'agentic-delivery-lab/other-repository' }),
    mergedPullRequestFor(squashHead, { state: 'open', mergedAt: null }),
  ]) {
    await assert.rejects(
      validateMainHistory({
        base: squashBase,
        head: squashHead,
        repositoryRoot: root,
        env: { GITHUB_REPOSITORY: githubRepository },
        listPullRequests: async () => [invalidPullRequest],
      }),
      (error) => error.exitCode === 1 && /not the result of a merged pull request to main/.test(error.message),
    );
  }
});

test('checks merged PR association through GitHub and fails closed on API errors', async (t) => {
  const root = await historyFixture(t);
  const base = (await git(root, ['rev-parse', 'HEAD'])).stdout.trim();
  await writeFile(path.join(root, 'reviewed.txt'), 'reviewed\n');
  await git(root, ['add', 'reviewed.txt']);
  await git(root, ['-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'docs: 📝 reviewed change']);
  const head = (await git(root, ['rev-parse', 'HEAD'])).stdout.trim();
  const env = {
    GH_TOKEN: 'fixture-token',
    GITHUB_API_URL: 'https://api.github.com',
    GITHUB_REPOSITORY: githubRepository,
  };
  let request;
  await validateMainHistory({
    base,
    head,
    repositoryRoot: root,
    env,
    fetchImpl: async (url, options) => {
      request = { url, options };
      return { ok: true, json: async () => [mergedPullRequestFor(head)] };
    },
  });
  assert.equal(request.url, `https://api.github.com/repos/${githubRepository}/commits/${head}/pulls?per_page=100`);
  assert.equal(request.options.headers.Authorization, 'Bearer fixture-token');
  assert.equal(request.options.headers.Accept, 'application/vnd.github+json');

  await assert.rejects(
    validateMainHistory({
      base,
      head,
      repositoryRoot: root,
      env,
      fetchImpl: async () => ({ ok: false, status: 403 }),
    }),
    (error) => error.exitCode === 2 && /GitHub returned HTTP 403/.test(error.message),
  );
});

test('accepts an empty first-parent range without requiring GitHub access', async (t) => {
  const root = await historyFixture(t);
  const head = (await git(root, ['rev-parse', 'HEAD'])).stdout.trim();
  await validateMainHistory({ base: head, head, repositoryRoot: root });
});

test('parses current configuration and rejects malformed JSON/YAML', async (t) => {
  const count = await validateConfigFiles({ repositoryRoot });
  assert.ok(count > 0);
  assert.equal(await validateConfigFiles({ repositoryRoot, files: ['config/participants.yml'] }), 1);

  const root = await mkdtemp(path.join(os.tmpdir(), 'agentic-delivery-config-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'config'), { recursive: true });
  await writeFile(path.join(root, 'config/bad.json'), '{"broken":');
  await assert.rejects(
    validateConfigFiles({ repositoryRoot: root, files: ['config/bad.json'] }),
    (error) => error.exitCode === 1 && /bad\.json/.test(error.message),
  );

  await writeFile(path.join(root, 'config/bad.yaml'), 'value: [1\n');
  await assert.rejects(
    validateConfigFiles({ repositoryRoot: root, files: ['config/bad.yaml'] }),
    (error) => error.exitCode === 1 && /bad\.yaml/.test(error.message),
  );

  await writeFile(
    path.join(root, 'config/participants.yml'),
    'version: 1\norganization: agentic-delivery-lab\nrepositories:\n  "1":\n    mode: active\n',
  );
  await assert.rejects(
    validateConfigFiles({ repositoryRoot: root, files: ['config/participants.yml'] }),
    (error) => error.exitCode === 1 && /participant registry/.test(error.message),
  );
});

test('returns usage errors for workflow control scripts', async () => {
  const mainHistory = await runNodeScript(path.join(repositoryRoot, 'scripts/validate-main-history.mjs'), [], { cwd: repositoryRoot });
  assert.equal(mainHistory.status, 2);
  const config = await runNodeScript(path.join(repositoryRoot, 'scripts/validate-config-files.mjs'), [repositoryRoot, 'extra'], { cwd: repositoryRoot });
  assert.equal(config.status, 2);
});
