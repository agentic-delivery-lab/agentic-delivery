import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { authorizeSmoke, confirmedIntake, scopedFetch, TARGET } from '../../scripts/owner-issue-35-intake-smoke.mjs';
import { parseRepositoryYaml } from '../../scripts/lib/yaml.mjs';

const env = {
  GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY_ID: '1358455028', GITHUB_REPOSITORY: 'agentic-delivery-lab/agentic-delivery',
  GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/main',
  GITHUB_ACTOR_ID: '14937399', GITHUB_ACTOR: 'owner', GITHUB_RUN_ATTEMPT: '1',
  GITHUB_SHA: 'a'.repeat(40), SMOKE_EXECUTE: 'true', SMOKE_EVENT: 'workflow_dispatch',
  SMOKE_REF: 'refs/heads/main', SMOKE_ACTOR_ID: '14937399', SMOKE_ACTOR: 'owner',
  SMOKE_TRIGGERING_ACTOR: 'owner', SMOKE_RUN_ATTEMPT: '1', SMOKE_SOURCE_SHA: 'a'.repeat(40),
  SMOKE_REPOSITORY_ID: '1358455028', CODEX_DELIVERY_APP_ID: TARGET.appId,
  CODEX_DELIVERY_APP_INSTALLATION_ID: TARGET.installationId,
  CODEX_DELIVERY_APP_PRIVATE_KEY: 'test-fixture', ISSUE_FIELD_BINDINGS_JSON: '{}',
};

test('only the owner can dispatch once from main in the controller', () => {
  assert.doesNotThrow(() => authorizeSmoke(env));
  for (const [key, value] of Object.entries({
    GITHUB_ACTIONS: 'false', GITHUB_REPOSITORY: '', GITHUB_REPOSITORY_ID: '1', SMOKE_EXECUTE: 'false',
    SMOKE_EVENT: 'issues', SMOKE_REF: 'refs/heads/other', SMOKE_ACTOR_ID: '1',
    SMOKE_TRIGGERING_ACTOR: 'other', SMOKE_REPOSITORY_ID: '1', SMOKE_RUN_ATTEMPT: '2',
    SMOKE_SOURCE_SHA: 'b'.repeat(40), CODEX_DELIVERY_APP_ID: '1',
    CODEX_DELIVERY_APP_INSTALLATION_ID: '1', CODEX_DELIVERY_APP_PRIVATE_KEY: '',
    ISSUE_FIELD_BINDINGS_JSON: '',
  })) assert.throws(() => authorizeSmoke({ ...env, [key]: value }), key);
});

test('GitHub access is confined to the designated issue and installation', async () => {
  const calls = [];
  const request = scopedFetch(async (...args) => { calls.push(args); return 'ok'; });
  const base = `https://api.github.com/repos/${TARGET.repository}`;
  const graphql = 'https://api.github.com/graphql';
  const mutation = (issueId) => ({ method: 'POST', body: JSON.stringify({
    query: 'mutation UpdateIssueType($input: UpdateIssueIssueTypeInput!) { updateIssueIssueType(input: $input) { issue { id } } }',
    variables: { input: { issueId, issueTypeId: 'type' } },
  }) });
  await request(base + '/issues/35');
  await request(graphql, mutation(TARGET.issueId));
  await assert.rejects(request(graphql, mutation('other')));
  await assert.rejects(request(base + '/issues/36'));
  await assert.rejects(request(base + '/issues/35', { method: 'PATCH' }));
  await assert.rejects(request('https://api.github.com/app/installations/1/access_tokens', { method: 'POST', body: '{}' }));
  await assert.rejects(request(`https://api.github.com/app/installations/${TARGET.installationId}/access_tokens`, {
    method: 'POST', body: JSON.stringify({ repository_ids: [1] }),
  }));
  assert.equal(calls.length, 2);
});

test('the temporary workflow runs only the pinned intake on the dedicated runner', async () => {
  const workflow = parseRepositoryYaml(await readFile(new URL('../../.github/workflows/owner-issue-35-intake-smoke.yml', import.meta.url), 'utf8'));
  const job = workflow.jobs.smoke;
  for (const step of job.steps.filter((step) => step.uses)) {
    assert.match(step.uses, /@[0-9a-f]{40}$/);
  }
  assert.deepEqual(job['runs-on'], ['self-hosted', 'linux', 'x64', 'omarchy']);
  assert.match(job.if, /github\.actor_id == '14937399'/);
  assert.match(job.if, /github\.run_attempt == '1'/);
  assert.match(job.if, /github\.ref == 'refs\/heads\/main'/);
  assert.equal(job.steps.find((step) => step.name === 'Check out the exact authorized controller').with.ref, TARGET.controller);
  assert.ok(job.steps.some((step) => step.run === 'node bootstrap/scripts/mask-issue-field-bindings.mjs'));
  assert.ok(job.steps.some((step) => step.run === 'node bootstrap/scripts/owner-issue-35-intake-smoke.mjs'));
  assert.ok(!job.steps.some((step) => /codex-delivery|issue-intake\.mjs/.test(step.run ?? '')));
});

test('matching existing fields cannot hide a failed or skipped semantic intake', () => {
  const result = { metadata: { workType: 'architecture' }, fields: { changed: false } };
  assert.equal(confirmedIntake(result, true), true);
  assert.equal(confirmedIntake(result, false), false);
  assert.equal(confirmedIntake({ ...result, metadata: { ...result.metadata, routingFailure: {} } }, true), false);
  assert.equal(confirmedIntake({ ...result, fields: null }, true), false);
  assert.equal(confirmedIntake({ ...result, fields: { readOnlyRun: true } }, true), false);
});
