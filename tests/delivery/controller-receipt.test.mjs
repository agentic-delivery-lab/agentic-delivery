import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { generateKeyPairSync } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { finalizeAgentInvocation, inspectClosedSourceIssue, verifyClosedSourceIssue } from '../../scripts/finalize-agent-invocation.mjs';
import { packRepositoryDispatchClientPayload } from '../../scripts/lib/agent-invocation.mjs';
import {
  DEFAULT_CONTROLLER_MAX_ATTEMPTS,
  FileReplayStore,
  InMemoryReplayStore,
} from '../../scripts/lib/replay-protection.mjs';

const deliveryId = '12345678-1234-4234-8234-123456789012';
const receiptKey = `163255060:${deliveryId}`;
const receiptIdentity = {
  originRepository: 'agentic-delivery-lab/agentic-delivery-architecture',
  originRepositoryId: '1380894616',
  sourceIssueNumber: 11,
  controllerCommit: 'a'.repeat(40),
  workflowRunId: '38206400933',
  workflowRunAttempt: 2,
};

test('closed-source verification requires the exact repository and a closed non-PR issue', async () => {
  assert.equal(await verifyClosedSourceIssue({ env: {}, envelope: invocationEvent(), identity: receiptIdentity }), false);
  assert.equal(await verifyClosedSourceIssue({ env: {}, envelope: invocationEvent(),
    identity: { ...receiptIdentity, originRepository: '../repo' }, fetchImpl: async () => assert.fail('Unexpected request') }), false);
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const env = {
    GITHUB_REPOSITORY: 'agentic-delivery-lab/agentic-delivery',
    CODEX_DELIVERY_APP_ID: '123',
    CODEX_DELIVERY_APP_INSTALLATION_ID: '456',
    CODEX_DELIVERY_APP_PRIVATE_KEY: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  };
  for (const [repository, issue, revokeStatus, expected] of [
    [{ id: receiptIdentity.originRepositoryId, full_name: receiptIdentity.originRepository }, { number: 11, state: 'closed' }, 204, true],
    [{ id: receiptIdentity.originRepositoryId, full_name: receiptIdentity.originRepository }, { number: 11, state: 'open' }, 204, false],
    [{ id: '999', full_name: receiptIdentity.originRepository }, { number: 11, state: 'closed' }, 204, false],
    [{ id: receiptIdentity.originRepositoryId, full_name: receiptIdentity.originRepository }, { number: 11, state: 'closed', pull_request: {} }, 204, false],
    [{ id: receiptIdentity.originRepositoryId, full_name: receiptIdentity.originRepository }, { number: 11, state: 'closed' }, 500, false],
  ]) {
    let revoked = false;
    const fetchImpl = async (url, options) => {
      if (url.endsWith('/access_tokens')) {
        assert.deepEqual(JSON.parse(options.body), {
          permissions: { issues: 'read', metadata: 'read' }, repository_ids: [Number(receiptIdentity.originRepositoryId)],
        });
        return Response.json({ token: 'fixture', expires_at: new Date(Date.now() + 600_000).toISOString() });
      }
      if (url.endsWith('/installation/token')) {
        revoked = true;
        return new Response(null, { status: revokeStatus });
      }
      if (url.endsWith('/issues/11')) return Response.json(issue);
      return Response.json(repository);
    };
    assert.equal(await verifyClosedSourceIssue({ env, envelope: invocationEvent(), identity: receiptIdentity, fetchImpl }), expected);
    assert.equal(revoked, true);
  }
});

test('source inspection distinguishes an unavailable read from an open issue', async () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const env = { GITHUB_REPOSITORY: 'agentic-delivery-lab/agentic-delivery',
    CODEX_DELIVERY_APP_ID: '123', CODEX_DELIVERY_APP_INSTALLATION_ID: '456',
    CODEX_DELIVERY_APP_PRIVATE_KEY: privateKey.export({ type: 'pkcs8', format: 'pem' }) };
  for (const [failure, expected] of [['token', 'token-unavailable'], ['repository', 'repository-unavailable'],
    ['issue', 'issue-unavailable'], ['open', 'open'], ['revoke', 'revocation-unconfirmed']]) {
    const fetchImpl = async url => {
      if (url.endsWith('/access_tokens')) return failure === 'token' ? new Response(null, { status: 403 })
        : Response.json({ token: 'fixture', expires_at: new Date(Date.now() + 600_000).toISOString() });
      if (url.endsWith('/installation/token')) return new Response(null, { status: failure === 'revoke' ? 500 : 204 });
      if (url.includes('/issues/')) return failure === 'issue' ? new Response(null, { status: 404 })
        : Response.json({ number: 11, state: failure === 'open' ? 'open' : 'closed' });
      return failure === 'repository' ? new Response(null, { status: 404 })
        : Response.json({ id: Number(receiptIdentity.originRepositoryId), full_name: receiptIdentity.originRepository });
    };
    assert.equal(await inspectClosedSourceIssue({ env, envelope: invocationEvent(), identity: receiptIdentity, fetchImpl }), expected);
  }
});

function invocationEvent(identity = receiptIdentity) {
  return {
    installation_id: '163255060',
    delivery_id: deliveryId,
    repository_id: identity.originRepositoryId,
    repository_full_name: identity.originRepository,
    source: { kind: 'issue', issue_number: identity.sourceIssueNumber, pull_request_number: null, comment_id: null, review_id: null },
    controller: { version: '0.2.0-draft.37', commit: identity.controllerCommit },
  };
}

function finalizerEnv(eventPath, result, identity = receiptIdentity) {
  return {
    GITHUB_EVENT_PATH: eventPath,
    GITHUB_RUN_ID: identity.workflowRunId,
    GITHUB_RUN_ATTEMPT: String(identity.workflowRunAttempt),
    ORIGIN_REPOSITORY: identity.originRepository,
    ORIGIN_REPOSITORY_ID: identity.originRepositoryId,
    SOURCE_ISSUE: String(identity.sourceIssueNumber),
    CONTROLLER_COMMIT: identity.controllerCommit,
    INVOCATION_RESULT: result,
    INVOCATION_ROUTE: 'refine',
  };
}

test('file-backed replay state uses portable filenames for composite delivery IDs', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'agentic-delivery-file-replay-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new FileReplayStore({ directory: root });

  assert.equal(await store.claim(receiptKey), true);
  await store.ensureControllerReceipt(receiptKey);

  const files = await readdir(root);
  assert.equal(files.length, 2);
  assert.ok(files.every((file) => !file.includes(':')));
  assert.equal((await store.controllerReceipt(receiptKey)).status, 'pending');
});

test('controller receipts serialize active runs and identify completed duplicate dispatches', async () => {
  const store = new InMemoryReplayStore({ now: () => 10_000 });
  await store.ensureControllerReceipt(receiptKey);

  assert.deepEqual(await store.claimController(receiptKey), { status: 'claimed' });
  assert.deepEqual(await store.claimController(receiptKey), { status: 'busy' });
  await store.completeController(receiptKey);
  assert.deepEqual(await store.claimController(receiptKey), { status: 'completed' });
});

test('controller receipt can be reclaimed after an interrupted run lease expires', async () => {
  let now = 10_000;
  const store = new InMemoryReplayStore({ now: () => now });
  await store.ensureControllerReceipt(receiptKey);

  assert.deepEqual(await store.claimController(receiptKey, { leaseMs: 100 }), { status: 'claimed' });
  assert.deepEqual(await store.claimController(receiptKey, { leaseMs: 100 }), { status: 'busy' });
  now += 101;
  assert.deepEqual(await store.claimController(receiptKey, { leaseMs: 100 }), { status: 'claimed' });
});

test('expired controller leases exhaust at the attempt limit instead of being reclaimed forever', async () => {
  let now = 10_000;
  const maxAttempts = DEFAULT_CONTROLLER_MAX_ATTEMPTS;
  const store = new InMemoryReplayStore({ now: () => now });
  await store.ensureControllerReceipt(receiptKey);

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    assert.deepEqual(await store.claimController(receiptKey, { leaseMs: 100 }), { status: 'claimed' });
    assert.equal((await store.controllerReceipt(receiptKey)).attempts, attempt);
    now += 101;
  }

  assert.deepEqual(await store.claimController(receiptKey, { leaseMs: 100 }), { status: 'exhausted' });
  const receipt = await store.controllerReceipt(receiptKey);
  assert.equal(receipt.status, 'exhausted');
  assert.equal(receipt.attempts, maxAttempts);
  assert.equal(receipt.leaseExpiresAt, null);
  assert.equal(receipt.leaseToken, null);
  assert.deepEqual(await store.claimController(receiptKey, { leaseMs: 100 }), { status: 'exhausted' });
});

test('file-backed controller receipts exhaust expired leases at the attempt limit', async (t) => {
  let now = 10_000;
  const root = await mkdtemp(path.join(os.tmpdir(), 'agentic-delivery-controller-limit-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new FileReplayStore({ directory: root, now: () => now });
  const maxAttempts = DEFAULT_CONTROLLER_MAX_ATTEMPTS;
  await store.ensureControllerReceipt(receiptKey);

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    assert.deepEqual(await store.claimController(receiptKey, { leaseMs: 100 }), { status: 'claimed' });
    assert.equal(Number((await store.controllerReceipt(receiptKey)).attempts), attempt);
    now += 101;
  }

  assert.deepEqual(await store.claimController(receiptKey, { leaseMs: 100 }), { status: 'exhausted' });
  const receipt = await store.controllerReceipt(receiptKey);
  assert.equal(receipt.status, 'exhausted');
  assert.equal(Number(receipt.attempts), maxAttempts);
  assert.equal(receipt.leaseExpiresAt, null);
  assert.equal(receipt.leaseToken, null);
});

test('file-backed controller receipt attribution survives reopening the store', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'agentic-delivery-file-attribution-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new FileReplayStore({ directory: root });
  const leaseToken = `${receiptIdentity.workflowRunId}:${receiptIdentity.workflowRunAttempt}`;
  await store.ensureControllerReceipt(receiptKey);
  await store.claimController(receiptKey, { leaseToken });
  await store.recordControllerIdentity(receiptKey, { leaseToken, identity: receiptIdentity });

  const reopenedStore = new FileReplayStore({ directory: root });
  assert.deepEqual((await reopenedStore.controllerReceipt(receiptKey)).identity, receiptIdentity);
});

test('an expired controller run cannot finalize a receipt claimed by a later run', async () => {
  let now = 10_000;
  const store = new InMemoryReplayStore({ now: () => now });
  const oldIdentity = { ...receiptIdentity, workflowRunId: '111', workflowRunAttempt: 1 };
  const newIdentity = { ...receiptIdentity, workflowRunId: '112', workflowRunAttempt: 1 };
  await store.ensureControllerReceipt(receiptKey);
  assert.deepEqual(await store.claimController(receiptKey, { leaseMs: 100, leaseToken: '111:1' }), { status: 'claimed' });
  await store.recordControllerIdentity(receiptKey, { leaseToken: '111:1', identity: oldIdentity });
  now += 101;
  assert.deepEqual(await store.claimController(receiptKey, { leaseMs: 100, leaseToken: '112:1' }), { status: 'claimed' });
  await store.recordControllerIdentity(receiptKey, { leaseToken: '112:1', identity: newIdentity });

  await assert.rejects(store.completeController(receiptKey, { leaseToken: '111:1', identity: oldIdentity }), /could not be completed/);
  await store.completeController(receiptKey, { leaseToken: '112:1', identity: newIdentity });
  assert.deepEqual((await store.controllerReceipt(receiptKey)).identity, newIdentity);
});

test('an expired lease cannot attribute or settle even before another run reclaims it', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'agentic-delivery-expired-owner-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const kind of ['memory', 'file']) {
    let now = 10_000;
    const store = kind === 'memory' ? new InMemoryReplayStore({ now: () => now }) : new FileReplayStore({ directory: root, now: () => now });
    const leaseToken = `${receiptIdentity.workflowRunId}:${receiptIdentity.workflowRunAttempt}`;
    await store.ensureControllerReceipt(receiptKey);
    await store.claimController(receiptKey, { leaseToken, leaseMs: 100 });
    await store.recordControllerIdentity(receiptKey, { leaseToken, identity: receiptIdentity });
    now += 100;
    const expired = structuredClone(await store.controllerReceipt(receiptKey));
    await assert.rejects(store.recordControllerIdentity(receiptKey, { leaseToken, identity: receiptIdentity }));
    await assert.rejects(store.completeController(receiptKey, { leaseToken, identity: receiptIdentity }));
    await assert.rejects(store.retryController(receiptKey, { leaseToken, identity: receiptIdentity }));
    assert.deepEqual(await store.controllerReceipt(receiptKey), expired);
  }
});

test('controller finalizer records success only after the workflow has completed', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'agentic-delivery-finalize-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const eventPath = path.join(root, 'event.json');
  await writeFile(eventPath, JSON.stringify({ client_payload: packRepositoryDispatchClientPayload(invocationEvent()) }));
  const store = new InMemoryReplayStore();
  await store.ensureControllerReceipt(receiptKey);
  await store.claimController(receiptKey, { leaseToken: `${receiptIdentity.workflowRunId}:${receiptIdentity.workflowRunAttempt}` });

  assert.deepEqual(await finalizeAgentInvocation({
    env: finalizerEnv(eventPath, 'success'),
    store,
  }), { status: 'completed' });
  assert.deepEqual(await store.claimController(receiptKey), { status: 'completed' });
});

test('controller receipt retains the validated source and workflow run identity through finalization', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'agentic-delivery-attributable-finalize-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const eventPath = path.join(root, 'event.json');
  await writeFile(eventPath, JSON.stringify({ client_payload: packRepositoryDispatchClientPayload(invocationEvent()) }));
  const store = new InMemoryReplayStore();
  const leaseToken = `${receiptIdentity.workflowRunId}:${receiptIdentity.workflowRunAttempt}`;
  await store.ensureControllerReceipt(receiptKey);
  await store.claimController(receiptKey, { leaseToken });

  await store.recordControllerIdentity(receiptKey, { leaseToken, identity: receiptIdentity });
  const result = await finalizeAgentInvocation({
    env: {
      GITHUB_EVENT_PATH: eventPath,
      GITHUB_RUN_ID: receiptIdentity.workflowRunId,
      GITHUB_RUN_ATTEMPT: String(receiptIdentity.workflowRunAttempt),
      ORIGIN_REPOSITORY: receiptIdentity.originRepository,
      ORIGIN_REPOSITORY_ID: receiptIdentity.originRepositoryId,
      SOURCE_ISSUE: String(receiptIdentity.sourceIssueNumber),
      CONTROLLER_COMMIT: receiptIdentity.controllerCommit,
      INVOCATION_RESULT: 'success',
      INVOCATION_ROUTE: 'refine',
    },
    store,
  });

  assert.deepEqual(result, { status: 'completed' });
  const receipt = await store.controllerReceipt(receiptKey);
  assert.equal(receipt.status, 'completed');
  assert.deepEqual(receipt.identity, receiptIdentity);
});

test('a successful transport flag cannot complete a held or unknown route', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'agentic-delivery-held-finalize-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const eventPath = path.join(root, 'event.json');
  await writeFile(eventPath, JSON.stringify({ client_payload: packRepositoryDispatchClientPayload(invocationEvent()) }));
  for (const route of ['hold', '', undefined, 'unknown']) {
    const store = new InMemoryReplayStore();
    await store.ensureControllerReceipt(receiptKey);
    await store.claimController(receiptKey, { leaseToken: `${receiptIdentity.workflowRunId}:${receiptIdentity.workflowRunAttempt}` });
    assert.deepEqual(await finalizeAgentInvocation({ env: { ...finalizerEnv(eventPath, 'success'), INVOCATION_ROUTE: route }, store }), { status: 'retryable' });
    assert.equal((await store.controllerReceipt(receiptKey)).status, 'retryable');
  }
});

test('only independently verified closed source issues settle a skipped hold', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'agentic-delivery-closed-finalize-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const eventPath = path.join(root, 'event.json');
  await writeFile(eventPath, JSON.stringify({ client_payload: packRepositoryDispatchClientPayload(invocationEvent()) }));
  for (const [classifiedAndSkipped, verified, expected] of [
    ['true', true, 'completed'], ['true', false, 'retryable'], ['false', true, 'retryable'],
  ]) {
    const store = new InMemoryReplayStore();
    await store.ensureControllerReceipt(receiptKey);
    await store.claimController(receiptKey, { leaseToken: `${receiptIdentity.workflowRunId}:${receiptIdentity.workflowRunAttempt}` });
    const env = { ...finalizerEnv(eventPath, 'failure'), INVOCATION_ROUTE: 'hold',
      INVOCATION_CLASSIFIED_AND_SKIPPED: classifiedAndSkipped };
    const result = await finalizeAgentInvocation({ env, store, verifyClosed: async () => verified });
    assert.equal(result.status, expected);
    assert.equal((await store.controllerReceipt(receiptKey)).status, expected);
  }
});

test('controller finalizer makes failed work retryable with backoff', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'agentic-delivery-retry-finalize-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const eventPath = path.join(root, 'event.json');
  await writeFile(eventPath, JSON.stringify({ client_payload: packRepositoryDispatchClientPayload(invocationEvent()) }));
  let now = 10_000;
  const store = new InMemoryReplayStore({ now: () => now });
  await store.ensureControllerReceipt(receiptKey);
  await store.claimController(receiptKey, { leaseToken: `${receiptIdentity.workflowRunId}:${receiptIdentity.workflowRunAttempt}` });

  assert.deepEqual(await finalizeAgentInvocation({
    env: finalizerEnv(eventPath, 'failure'),
    store,
  }), { status: 'retryable' });
  assert.deepEqual((await store.controllerReceipt(receiptKey)).identity, receiptIdentity);
  assert.deepEqual(await store.claimController(receiptKey), { status: 'waiting' });
  now += 60_001;
  const retryIdentity = { ...receiptIdentity, workflowRunId: '38206400934', workflowRunAttempt: 1 };
  const retryLeaseToken = `${retryIdentity.workflowRunId}:${retryIdentity.workflowRunAttempt}`;
  assert.deepEqual(await store.claimController(receiptKey, { leaseToken: retryLeaseToken }), { status: 'claimed' });
  await store.recordControllerIdentity(receiptKey, { leaseToken: retryLeaseToken, identity: retryIdentity });
  assert.deepEqual((await store.controllerReceipt(receiptKey)).identity, retryIdentity);
  assert.deepEqual(await finalizeAgentInvocation({
    env: finalizerEnv(eventPath, 'success', retryIdentity),
    store,
  }), { status: 'completed' });
  assert.deepEqual((await store.controllerReceipt(receiptKey)).identity, retryIdentity);
});

test('all supported routes complete their invocation receipt without permitting duplicate settlement', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'agentic-delivery-route-finalize-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const eventPath = path.join(root, 'event.json');
  await writeFile(eventPath, JSON.stringify({ client_payload: packRepositoryDispatchClientPayload(invocationEvent()) }));
  for (const route of ['refine', 'research', 'requirements', 'architecture', 'plan', 'implement', 'resume', 'validate', 'coordinate']) {
    const store = new InMemoryReplayStore();
    await store.ensureControllerReceipt(receiptKey);
    await store.claimController(receiptKey, { leaseToken: `${receiptIdentity.workflowRunId}:${receiptIdentity.workflowRunAttempt}` });
    const env = { ...finalizerEnv(eventPath, 'success'), INVOCATION_ROUTE: route };
    assert.deepEqual(await finalizeAgentInvocation({ env, store }), { status: 'completed' });
    const settled = structuredClone(await store.controllerReceipt(receiptKey));
    await assert.rejects(finalizeAgentInvocation({ env, store }), /identity could not be recorded/);
    assert.deepEqual(await store.controllerReceipt(receiptKey), settled);
  }
});

test('a different workflow attempt cannot settle the active invocation receipt', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'agentic-delivery-attempt-finalize-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const eventPath = path.join(root, 'event.json');
  await writeFile(eventPath, JSON.stringify({ client_payload: packRepositoryDispatchClientPayload(invocationEvent()) }));
  const store = new InMemoryReplayStore();
  const leaseToken = `${receiptIdentity.workflowRunId}:${receiptIdentity.workflowRunAttempt}`;
  await store.ensureControllerReceipt(receiptKey);
  await store.claimController(receiptKey, { leaseToken });
  await store.recordControllerIdentity(receiptKey, { leaseToken, identity: receiptIdentity });
  const before = structuredClone(await store.controllerReceipt(receiptKey));
  await assert.rejects(finalizeAgentInvocation({
    env: finalizerEnv(eventPath, 'success', { ...receiptIdentity, workflowRunAttempt: receiptIdentity.workflowRunAttempt + 1 }), store,
  }), /identity could not be recorded/);
  assert.deepEqual(await store.controllerReceipt(receiptKey), before);
});

test('finalizer reports exhaustion when failed work has used the final controller attempt', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'agentic-delivery-exhausted-finalize-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const eventPath = path.join(root, 'event.json');
  await writeFile(eventPath, JSON.stringify({ client_payload: packRepositoryDispatchClientPayload(invocationEvent()) }));
  let now = 10_000;
  const store = new InMemoryReplayStore({ now: () => now });
  const leaseToken = `${receiptIdentity.workflowRunId}:${receiptIdentity.workflowRunAttempt}`;
  for (let attempt = 1; attempt <= DEFAULT_CONTROLLER_MAX_ATTEMPTS; attempt += 1) {
    assert.deepEqual(await store.claimController(receiptKey, { leaseToken, leaseMs: 100 }), { status: 'claimed' });
    if (attempt < DEFAULT_CONTROLLER_MAX_ATTEMPTS) now += 101;
  }
  assert.deepEqual(await finalizeAgentInvocation({ env: finalizerEnv(eventPath, 'failure'), store }), { status: 'exhausted' });
  assert.equal((await store.controllerReceipt(receiptKey)).status, 'exhausted');
});

test('controller finalizer refuses source identity that differs from the signed event', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'agentic-delivery-finalize-mismatch-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const eventPath = path.join(root, 'event.json');
  await writeFile(eventPath, JSON.stringify({ client_payload: packRepositoryDispatchClientPayload(invocationEvent()) }));
  const store = new InMemoryReplayStore();
  await store.ensureControllerReceipt(receiptKey);
  const leaseToken = `${receiptIdentity.workflowRunId}:${receiptIdentity.workflowRunAttempt}`;
  await store.claimController(receiptKey, { leaseToken });

  await assert.rejects(finalizeAgentInvocation({
    env: finalizerEnv(eventPath, 'success', { ...receiptIdentity, sourceIssueNumber: 12 }),
    store,
  }), /source Issue does not match the signed event/);
  const receipt = await store.controllerReceipt(receiptKey);
  assert.equal(receipt.status, 'running');
  assert.equal(receipt.identity, undefined);
});
