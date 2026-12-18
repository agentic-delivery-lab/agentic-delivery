import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import actorCatalog from '../../config/agent-actors.json' with { type: 'json' };
import {
  AGENT_BOT_LOGIN,
  AGENT_MENTION,
  INVOCATION_EVENTS,
  OBSERVATION_EVENTS,
  constantTimeSignatureValid,
  dispatchEnvelopeSignature,
  hasInvocationMention,
  invocationEventSupported,
  observationEventSupported,
  packRepositoryDispatchClientPayload,
  unwrapRepositoryDispatchClientPayload,
  webhookEventSupported,
  validateDispatchEnvelopeSignature,
  validateActorCatalog,
} from '../../scripts/lib/agent-invocation.mjs';
import { handleWebhook, webhookHandler } from '../../api/github/webhook.mjs';
import { prepareAgentInvocation } from '../../scripts/prepare-agent-invocation.mjs';
import { NeonReplayStore } from '../../scripts/lib/neon-replay-store.mjs';
import { loadParticipantRegistry, parseParticipantRegistry, participantForRepository } from '../../scripts/lib/participant-registry.mjs';
import { InMemoryReplayStore, validateReceivedAt } from '../../scripts/lib/replay-protection.mjs';

const repositoryRoot = path.resolve(import.meta.dirname, '../..');
const testDependencies = {
  architecture: {
    repository: 'agentic-delivery-lab/agentic-delivery-architecture',
    version: '0.1.0-draft.1',
    commit: '0123456789abcdef0123456789abcdef01234567',
    contentSha256: null,
  },
  primitives: {
    repository: 'agentic-delivery-lab/agentic-delivery-primitives',
    version: '0.1.0-draft.1',
    commit: '0123456789abcdef0123456789abcdef01234567',
    contentSha256: null,
  },
};

test('the configured App actor and event catalog are deterministic', async () => {
  assert.equal(AGENT_MENTION, '@agentic-delivery-lab-invoker-7f3a');
  assert.equal(AGENT_BOT_LOGIN, 'agentic-delivery-lab-invoker-7f3a[bot]');
  assert.deepEqual(validateActorCatalog(actorCatalog), { valid: true, errors: [] });
  assert.deepEqual(Object.keys(INVOCATION_EVENTS), ['issues', 'issue_comment', 'pull_request_review', 'pull_request_review_comment']);
  assert.deepEqual(Object.keys(OBSERVATION_EVENTS), ['pull_request']);
  assert.ok((await readFile(path.join(repositoryRoot, 'config/agent-actors.json'), 'utf8')).includes('agentic-delivery-lab-invoker-7f3a[bot]'));
});

test('Vercel bundles the participant registry with the webhook function', async () => {
  const config = JSON.parse(await readFile(path.join(repositoryRoot, 'vercel.json'), 'utf8'));
  assert.equal(config.functions?.['api/github/webhook.mjs']?.includeFiles, 'config/participants.yml');
});

test('only an explicit first visible line invokes the orchestrator', () => {
  assert.equal(hasInvocationMention('@agentic-delivery-lab-invoker-7f3a please continue'), true);
  assert.equal(hasInvocationMention('\n\n@agentic-delivery-lab-invoker-7f3a\nPlease continue'), true);
  assert.equal(hasInvocationMention('> @agentic-delivery-lab-invoker-7f3a please continue'), false);
  assert.equal(hasInvocationMention('```\n@agentic-delivery-lab-invoker-7f3a please continue\n```'), false);
  assert.equal(hasInvocationMention('`@agentic-delivery-lab-invoker-7f3a` please continue'), false);
  assert.equal(hasInvocationMention('@agentic-delivery-lab-invoker-7f3a-extra please continue'), false);
  assert.equal(hasInvocationMention('@agentic-delivery-lab-invoker-7f3a'), true);
});

test('webhook signatures and event actions require the supported contract', () => {
  const secret = 'test-secret';
  const rawBody = '{"action":"created"}';
  const signature = `sha256=${createHmac('sha256', secret).update(rawBody).digest('hex')}`;
  assert.equal(constantTimeSignatureValid({ secret, rawBody, signature }), true);
  assert.equal(constantTimeSignatureValid({ secret, rawBody, signature: `${signature}0` }), false);
  assert.equal(invocationEventSupported('issue_comment', 'created'), true);
  assert.equal(invocationEventSupported('issues', 'opened'), true);
  assert.equal(invocationEventSupported('pull_request_review_comment', 'edited'), true);
  assert.equal(observationEventSupported('pull_request', 'synchronize'), true);
  assert.equal(webhookEventSupported('pull_request', 'closed'), true);
  assert.equal(invocationEventSupported('pull_request', 'opened'), false);
  assert.equal(invocationEventSupported('repository_dispatch', 'created'), false);
});

test('repository dispatch envelopes use a separate time-bounded HMAC', () => {
  const envelope = {
    version: 1,
    delivery_id: '12345678-1234-4234-8234-123456789012',
    repository_id: '1358455028',
    dispatch_timestamp: '1789992000000',
  };
  const secret = 'dispatch-secret';
  const signed = {
    ...envelope,
    dispatch_signature: dispatchEnvelopeSignature({ secret, envelope }),
  };
  assert.equal(validateDispatchEnvelopeSignature({ secret, envelope: signed, now: 1789992000000 }).valid, true);
  assert.equal(validateDispatchEnvelopeSignature({ secret: 'wrong-secret', envelope: signed, now: 1789992000000 }).valid, false);
  assert.equal(validateDispatchEnvelopeSignature({ secret, envelope: { ...signed, repository_id: '777777777' }, now: 1789992000000 }).valid, false);
  assert.equal(validateDispatchEnvelopeSignature({ secret, envelope: signed, now: 1790292000001 }).valid, false);
  assert.equal(validateDispatchEnvelopeSignature({ secret, envelope: signed, now: 1789991969000 }).valid, false);
});

test('repository dispatch transport preserves signed JSON in one client payload property', () => {
  const envelope = {
    version: 1,
    delivery_id: '12345678-1234-4234-8234-123456789012',
    repository_id: '1358455028',
    dispatch_timestamp: '1789992000000',
  };
  const packed = packRepositoryDispatchClientPayload(envelope);
  assert.deepEqual(Object.keys(packed), ['envelope']);
  assert.equal(packed.envelope.json, JSON.stringify(envelope));
  assert.equal(packed.envelope.delivery_id, envelope.delivery_id);
  assert.deepEqual(unwrapRepositoryDispatchClientPayload(packed), envelope);
  assert.equal(unwrapRepositoryDispatchClientPayload(envelope), envelope);
  assert.throws(() => packRepositoryDispatchClientPayload(null), /envelope is required/);
});

test('webhook rejects events from another organization or installation', async () => {
  for (const override of [
    { organization: { login: 'other-org', id: 999 }, installation: { id: 163255060 } },
    { organization: { login: 'agentic-delivery-lab', id: 327861320 }, installation: { id: 999 } },
  ]) {
    const payload = githubPayload({
      action: 'created',
      repository: { full_name: 'agentic-delivery-lab/agentic-delivery', id: 1358455028 },
      issue: { number: 44 },
      comment: { id: 17, body: '@agentic-delivery-lab-invoker-7f3a continue', user: { login: 'sjefsharp', type: 'User' } },
      sender: { login: 'sjefsharp', type: 'User' },
      ...override,
    });
    const body = JSON.stringify(payload);
    const signature = `sha256=${createHmac('sha256', 'test-secret').update(body).digest('hex')}`;
    const output = result();
    await handleWebhook(request({ body, signature }), output, {
      env: webhookEnv(),
      fetchImpl: async () => { throw new Error('identity rejection must happen before GitHub API access'); },
      tokenProvider: { token: async () => 'installation-token' },
    });
    assert.equal(output.statusCode, 403);
    assert.match(output.body, /identity is not authorized/);
  }
});

test('webhook fails closed when the App installation ID is not configured', async () => {
  const payload = githubPayload({
    action: 'created',
    repository: { full_name: 'agentic-delivery-lab/agentic-delivery', id: 1358455028 },
    issue: { number: 44 },
    comment: { id: 17, body: '@agentic-delivery-lab-invoker-7f3a continue', user: { login: 'sjefsharp', type: 'User' } },
    sender: { login: 'sjefsharp', type: 'User' },
  });
  const body = JSON.stringify(payload);
  const signature = `sha256=${createHmac('sha256', 'test-secret').update(body).digest('hex')}`;
  const env = webhookEnv();
  delete env.AGENTIC_DELIVERY_APP_INSTALLATION_ID;
  const output = result();
  await handleWebhook(request({ body, signature }), output, {
    env,
    fetchImpl: async () => { throw new Error('missing installation identity must fail before GitHub API access'); },
    tokenProvider: { token: async () => 'installation-token' },
  });
  assert.equal(output.statusCode, 500);
  assert.match(output.body, /installation ID is not configured/);
});

function response(status, value = {}) {
  return { ok: status >= 200 && status < 300, status, json: async () => value };
}

function request({ body, event = 'issue_comment', signature, delivery = '12345678-1234-4234-8234-123456789012' }) {
  return {
    method: 'POST',
    headers: {
      'x-github-event': event,
      'x-github-delivery': delivery,
      'x-hub-signature-256': signature,
    },
    async *[Symbol.asyncIterator]() { yield Buffer.from(body); },
  };
}

function githubPayload(payload) {
  return {
    organization: { login: 'agentic-delivery-lab', id: 327861320 },
    installation: { id: 163255060 },
    ...payload,
  };
}

function webhookEnv(overrides = {}) {
  return {
    AGENTIC_DELIVERY_WEBHOOK_SECRET: 'test-secret',
    AGENTIC_DELIVERY_DISPATCH_SECRET: 'dispatch-secret',
    AGENTIC_DELIVERY_CONTROLLER_REPOSITORY: 'agentic-delivery-lab/agentic-delivery',
    AGENTIC_DELIVERY_CONTROLLER_REPOSITORY_ID: '1358455028',
    AGENTIC_DELIVERY_APP_INSTALLATION_ID: '163255060',
    AGENTIC_DELIVERY_ALLOW_EPHEMERAL_REPLAY: 'true',
    ...overrides,
  };
}

function result() {
  return {
    statusCode: null,
    headers: {},
    body: null,
    setHeader(name, value) { this.headers[name] = value; },
    end(value) { this.body = value ?? null; },
  };
}

test('webhook filters untagged comments before creating a repository dispatch', async () => {
  const body = JSON.stringify(githubPayload({
    action: 'created',
    repository: { full_name: 'agentic-delivery-lab/agentic-delivery', id: 1358455028 },
    issue: { number: 44 },
    comment: { id: 7, body: 'A normal review note.', user: { login: 'sjefsharp', type: 'User' } },
    sender: { login: 'sjefsharp', type: 'User' },
  }));
  const signature = `sha256=${createHmac('sha256', 'test-secret').update(body).digest('hex')}`;
  const output = result();
  let calls = 0;
  await handleWebhook(request({ body, signature }), output, {
    env: webhookEnv({ AGENTIC_DELIVERY_REPOSITORY: 'agentic-delivery-lab/agentic-delivery' }),
    fetchImpl: async () => { calls += 1; return response(200, { permission: 'write' }); },
    tokenProvider: { token: async () => 'installation-token' },
  });
  assert.equal(output.statusCode, 204);
  assert.equal(calls, 0);
});

test('webhook dispatches enrolled pull-request observations without granting invocation semantics', async () => {
  const body = JSON.stringify(githubPayload({
    action: 'synchronize',
    repository: { full_name: 'agentic-delivery-lab/agentic-delivery', id: 1358455028 },
    pull_request: { number: 44, body: 'A pull-request change.' },
    sender: { login: 'external-contributor', type: 'User' },
  }));
  const signature = `sha256=${createHmac('sha256', 'test-secret').update(body).digest('hex')}`;
  const output = result();
  const calls = [];
  const logs = [];
  const replayStore = new InMemoryReplayStore();
  await handleWebhook(request({ body, event: 'pull_request', signature }), output, {
    env: webhookEnv(),
    replayStore,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return response(204);
    },
    tokenProvider: { token: async () => 'installation-token' },
    logger: { info: (line) => logs.push(JSON.parse(line)) },
  });
  assert.equal(output.statusCode, 202);
  assert.equal(calls.length, 1);
  const dispatch = JSON.parse(calls[0].options.body);
  assert.equal(dispatch.event_type, 'agent_observation');
  assert.equal(Object.keys(dispatch.client_payload).length, 1);
  const envelope = unwrapRepositoryDispatchClientPayload(dispatch.client_payload);
  assert.equal(envelope.event, 'pull_request');
  assert.equal(envelope.source.kind, 'pull_request');
  assert.equal(envelope.source.pull_request_number, 44);
  assert.equal(await replayStore.controllerReceipt('163255060:12345678-1234-4234-8234-123456789012'), null);
  assert.deepEqual(logs, [{
    event: 'agentic_delivery_webhook',
    outcome: 'accepted',
    http_status: 202,
    delivery_id: '12345678-1234-4234-8234-123456789012',
    repository_id: '1358455028',
    event_name: 'pull_request',
    action: 'synchronize',
  }]);

  const duplicate = result();
  await handleWebhook(request({ body, event: 'pull_request', signature }), duplicate, {
    env: webhookEnv(),
    replayStore,
    fetchImpl: async () => { throw new Error('a completed observation duplicate must not dispatch again'); },
    tokenProvider: { token: async () => 'installation-token' },
    logger: { info: (line) => logs.push(JSON.parse(line)) },
  });
  assert.equal(duplicate.statusCode, 200);
  assert.match(duplicate.body, /"completed":true/);
  assert.deepEqual(logs.at(-1), {
    event: 'agentic_delivery_webhook',
    outcome: 'duplicate',
    http_status: 200,
    delivery_id: '12345678-1234-4234-8234-123456789012',
    repository_id: '1358455028',
    event_name: 'pull_request',
    action: 'synchronize',
  });
});

test('webhook keeps an active pull-request observation retryable without a receipt', async () => {
  const body = JSON.stringify(githubPayload({
    action: 'synchronize',
    repository: { full_name: 'agentic-delivery-lab/agentic-delivery', id: 1358455028 },
    pull_request: { number: 44, body: 'A pull-request change.' },
    sender: { login: 'external-contributor', type: 'User' },
  }));
  const signature = `sha256=${createHmac('sha256', 'test-secret').update(body).digest('hex')}`;
  const replayStore = new InMemoryReplayStore();
  await replayStore.claimWithLease('163255060:12345678-1234-4234-8234-123456789012');
  const output = result();

  await handleWebhook(request({ body, event: 'pull_request', signature }), output, {
    env: webhookEnv(),
    replayStore,
    fetchImpl: async () => { throw new Error('an active observation lease must not dispatch again'); },
    tokenProvider: { token: async () => 'installation-token' },
  });

  assert.equal(output.statusCode, 503);
  assert.match(output.body, /"retryable":true/);
});

test('webhook fails closed when the central controller repository is not configured', async () => {
  const body = JSON.stringify({
    action: 'created',
    repository: { full_name: 'agentic-delivery-lab/agentic-delivery', id: 1358455028 },
    issue: { number: 44 },
    comment: { id: 7, body: '@agentic-delivery-lab-invoker-7f3a continue', user: { login: 'sjefsharp', type: 'User' } },
    sender: { login: 'sjefsharp', type: 'User' },
  });
  const signature = `sha256=${createHmac('sha256', 'test-secret').update(body).digest('hex')}`;
  const output = result();
  await handleWebhook(request({ body, signature }), output, {
    env: { AGENTIC_DELIVERY_WEBHOOK_SECRET: 'test-secret' },
  });
  assert.equal(output.statusCode, 500);
  assert.match(output.body, /central controller repository is not configured/);
});

test('webhook fails closed when the central controller repository ID is not configured', async () => {
  const body = JSON.stringify({
    action: 'created',
    repository: { full_name: 'agentic-delivery-lab/agentic-delivery', id: 1358455028 },
    issue: { number: 44 },
    comment: { id: 7, body: '@agentic-delivery-lab-invoker-7f3a continue', user: { login: 'sjefsharp', type: 'User' } },
    sender: { login: 'sjefsharp', type: 'User' },
  });
  const signature = `sha256=${createHmac('sha256', 'test-secret').update(body).digest('hex')}`;
  const output = result();
  await handleWebhook(request({ body, signature }), output, {
    env: {
      AGENTIC_DELIVERY_WEBHOOK_SECRET: 'test-secret',
      AGENTIC_DELIVERY_CONTROLLER_REPOSITORY: 'agentic-delivery-lab/agentic-delivery',
      AGENTIC_DELIVERY_APP_INSTALLATION_ID: '163255060',
    },
    fetchImpl: async () => { throw new Error('missing controller identity must fail before GitHub API access'); },
  });
  assert.equal(output.statusCode, 500);
  assert.match(output.body, /central controller repository ID is not configured/);
});

test('webhook fails closed when the central controller repository ID is invalid', async () => {
  const output = result();
  await handleWebhook(request({ body: '{}', signature: 'sha256=' + '0'.repeat(64) }), output, {
    env: {
      AGENTIC_DELIVERY_WEBHOOK_SECRET: 'test-secret',
      AGENTIC_DELIVERY_CONTROLLER_REPOSITORY: 'agentic-delivery-lab/agentic-delivery',
      AGENTIC_DELIVERY_APP_INSTALLATION_ID: '163255060',
      AGENTIC_DELIVERY_CONTROLLER_REPOSITORY_ID: '0',
    },
    fetchImpl: async () => { throw new Error('invalid controller identity must fail before API access'); },
  });
  assert.equal(output.statusCode, 500);
  assert.match(output.body, /central controller repository ID is not configured/);
});

test('webhook requires the shared replay store unless ephemeral mode is explicit', async () => {
  const payload = githubPayload({
    action: 'created',
    repository: { full_name: 'agentic-delivery-lab/agentic-delivery', id: 1358455028 },
    issue: { number: 44 },
    comment: { id: 18, body: '@agentic-delivery-lab-invoker-7f3a continue', user: { login: 'sjefsharp', type: 'User' } },
    sender: { login: 'sjefsharp', type: 'User' },
  });
  const body = JSON.stringify(payload);
  const signature = `sha256=${createHmac('sha256', 'test-secret').update(body).digest('hex')}`;
  const baseEnv = {
    AGENTIC_DELIVERY_WEBHOOK_SECRET: 'test-secret',
    AGENTIC_DELIVERY_CONTROLLER_REPOSITORY: 'agentic-delivery-lab/agentic-delivery',
    AGENTIC_DELIVERY_CONTROLLER_REPOSITORY_ID: '1358455028',
    AGENTIC_DELIVERY_APP_INSTALLATION_ID: '163255060',
    AGENTIC_DELIVERY_DISPATCH_SECRET: 'dispatch-secret',
  };
  for (const env of [baseEnv, { ...baseEnv, AGENTIC_DELIVERY_REPLAY_STATE_DIRECTORY: '/tmp/local-replay' }]) {
    await assert.rejects(handleWebhook(request({ body, signature }), result(), {
      env,
      fetchImpl: async (url) => (url.includes('/permission') ? response(200, { permission: 'write' }) : response(204)),
      tokenProvider: { token: async () => 'installation-token' },
    }), /shared Neon replay store is required/);
  }
});

test('webhook rejects self-authored and unknown bot invocations', async () => {
  for (const login of ['agentic-delivery-lab-invoker-7f3a[bot]', 'unknown-automation[bot]']) {
    const payload = {
      action: 'created',
      repository: { full_name: 'agentic-delivery-lab/agentic-delivery', id: 1358455028 },
      issue: { number: 44 },
      comment: { id: 7, body: '@agentic-delivery-lab-invoker-7f3a continue', user: { login, type: 'Bot' } },
      sender: { login, type: 'Bot' },
    };
    const body = JSON.stringify(githubPayload(payload));
    const signature = `sha256=${createHmac('sha256', 'test-secret').update(body).digest('hex')}`;
    const output = result();
    await handleWebhook(request({ body, signature }), output, {
      env: webhookEnv({ AGENTIC_DELIVERY_REPOSITORY: 'agentic-delivery-lab/agentic-delivery' }),
      fetchImpl: async () => response(500),
      tokenProvider: { token: async () => 'installation-token' },
    });
    assert.equal(output.statusCode, 403, login);
  }
});

test('webhook authorizes a tagged writer and dispatches only immutable metadata', async () => {
  const payload = {
    action: 'created',
    repository: { full_name: 'agentic-delivery-lab/agentic-delivery', id: 1358455028 },
    issue: { number: 44 },
    comment: { id: 7, body: '@agentic-delivery-lab-invoker-7f3a please continue', user: { login: 'sjefsharp', type: 'User' } },
    sender: { login: 'sjefsharp', type: 'User' },
  };
  const body = JSON.stringify(githubPayload(payload));
  const signature = `sha256=${createHmac('sha256', 'test-secret').update(body).digest('hex')}`;
  const output = result();
  const calls = [];
  await handleWebhook(request({ body, signature }), output, {
    env: webhookEnv({ AGENTIC_DELIVERY_REPOSITORY: 'agentic-delivery-lab/agentic-delivery' }),
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return url.includes('/permission') ? response(200, { permission: 'write' }) : response(204);
    },
    tokenProvider: { token: async () => 'installation-token' },
  });
  assert.equal(output.statusCode, 202);
  assert.equal(calls.length, 2);
  const dispatch = JSON.parse(calls[1].options.body);
  assert.equal(dispatch.event_type, 'agent_invocation');
  assert.equal(Object.keys(dispatch.client_payload).length, 1);
  const envelope = unwrapRepositoryDispatchClientPayload(dispatch.client_payload);
  assert.equal(envelope.source.comment_id, 7);
  assert.equal(envelope.actor.login, 'sjefsharp');
  assert.equal(envelope.body_digest.length, 64);
  const release = JSON.parse(await readFile(path.join(repositoryRoot, 'config/controller-release.json'), 'utf8'));
  const registry = await loadParticipantRegistry(repositoryRoot);
  assert.equal(registry.valid, true);
  const participant = participantForRepository(registry, envelope.repository_id);
  assert.deepEqual(envelope.controller, participant.controller);
  // Publishing a newer release does not silently change enrollment.
  assert.notDeepEqual(envelope.controller, { version: release.version, commit: release.commit });
  assert.equal(Object.keys(envelope).length, 17);
  assert.match(envelope.received_at, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(envelope.organization_id, '327861320');
  assert.equal(envelope.installation_id, '163255060');
  assert.equal(envelope.repository_full_name, 'agentic-delivery-lab/agentic-delivery');
  assert.match(envelope.dispatch_timestamp, /^[1-9][0-9]*$/);
  assert.equal(validateDispatchEnvelopeSignature({
    secret: 'dispatch-secret',
    envelope,
    now: Number(envelope.dispatch_timestamp),
  }).valid, true);
});

test('webhook leases a delivery, keeps incomplete work retryable, and releases definite dispatch failures', async () => {
  const replayStore = new InMemoryReplayStore();
  const payload = {
    action: 'created',
    repository: { full_name: 'agentic-delivery-lab/agentic-delivery', id: 1358455028 },
    issue: { number: 44 },
    comment: { id: 77, body: '@agentic-delivery-lab-invoker-7f3a continue', user: { login: 'sjefsharp', type: 'User' } },
    sender: { login: 'sjefsharp', type: 'User' },
  };
  const body = JSON.stringify(githubPayload(payload));
  const signature = `sha256=${createHmac('sha256', 'test-secret').update(body).digest('hex')}`;
  const env = {
    AGENTIC_DELIVERY_WEBHOOK_SECRET: 'test-secret',
    AGENTIC_DELIVERY_DISPATCH_SECRET: 'dispatch-secret',
    AGENTIC_DELIVERY_CONTROLLER_REPOSITORY: 'agentic-delivery-lab/agentic-delivery',
    AGENTIC_DELIVERY_CONTROLLER_REPOSITORY_ID: '1358455028',
    AGENTIC_DELIVERY_APP_INSTALLATION_ID: '163255060',
    AGENTIC_DELIVERY_ALLOW_EPHEMERAL_REPLAY: 'true',
  };
  const requestFor = () => request({ body, signature, delivery: '98765432-1234-4234-8234-123456789012' });
  const output = result();
  let dispatches = 0;
  await handleWebhook(requestFor(), output, {
    env,
    replayStore,
    tokenProvider: { token: async () => 'installation-token' },
    fetchImpl: async (url) => {
      if (url.includes('/permission')) return response(200, { permission: 'write' });
      dispatches += 1;
      return response(204);
    },
  });
  assert.equal(output.statusCode, 202);
  assert.equal(dispatches, 1);

  const inFlightDuplicate = result();
  await handleWebhook(requestFor(), inFlightDuplicate, {
    env,
    replayStore,
    tokenProvider: { token: async () => 'installation-token' },
    fetchImpl: async (url) => (url.includes('/permission') ? response(200, { permission: 'write' }) : (() => { throw new Error('duplicate must not dispatch'); })()),
  });
  assert.equal(inFlightDuplicate.statusCode, 503);
  assert.match(inFlightDuplicate.body, /"retryable":true/);

  const receiptKey = '163255060:98765432-1234-4234-8234-123456789012';
  assert.equal((await replayStore.claimController(receiptKey)).status, 'claimed');
  await replayStore.completeController(receiptKey);
  const completedDuplicate = result();
  await handleWebhook(requestFor(), completedDuplicate, {
    env,
    replayStore,
    tokenProvider: { token: async () => 'installation-token' },
    fetchImpl: async (url) => (url.includes('/permission') ? response(200, { permission: 'write' }) : (() => { throw new Error('completed duplicate must not dispatch'); })()),
  });
  assert.equal(completedDuplicate.statusCode, 200);
  assert.match(completedDuplicate.body, /"completed":true/);

  let leaseNow = Date.now();
  const failingStore = new InMemoryReplayStore({ now: () => leaseNow });
  const loggingStore = new InMemoryReplayStore();
  const failureLogs = [];
  const failureRes = result();
  await webhookHandler(requestFor(), failureRes, {
    env,
    replayStore: loggingStore,
    tokenProvider: { token: async () => 'installation-token' },
    logger: { error: (line) => failureLogs.push(JSON.parse(line)) },
    fetchImpl: async (url) => {
      if (url.includes('/permission')) return response(200, { permission: 'write' });
      return response(500, { message: 'private GitHub response' });
    },
  });
  assert.equal(failureRes.statusCode, 502);
  assert.deepEqual(failureLogs, [{
    event: 'agentic_delivery_webhook',
    outcome: 'failed',
    http_status: 502,
    github_api_status: 500,
    error_type: 'Error',
    delivery_id: '98765432-1234-4234-8234-123456789012',
  }]);
  assert.doesNotMatch(JSON.stringify(failureLogs), /private GitHub response|installation-token|dispatch-secret/);

  const networkFailure = Object.assign(new Error('private network detail'), { code: 'ECONNRESET' });
  const networkFailureLogs = [];
  const networkFailureRes = result();
  await webhookHandler(requestFor(), networkFailureRes, {
    env,
    replayStore: loggingStore,
    tokenProvider: { token: async () => 'installation-token' },
    logger: { error: (line) => networkFailureLogs.push(JSON.parse(line)) },
    fetchImpl: async () => { throw networkFailure; },
  });
  assert.equal(networkFailureRes.statusCode, 502);
  assert.deepEqual(networkFailureLogs, [{
    event: 'agentic_delivery_webhook',
    outcome: 'failed',
    http_status: 502,
    github_api_status: null,
    error_type: 'Error',
    error_code: 'ECONNRESET',
    delivery_id: '98765432-1234-4234-8234-123456789012',
  }]);
  assert.doesNotMatch(JSON.stringify(networkFailureLogs), /private network detail|installation-token|dispatch-secret/);

  await assert.rejects(handleWebhook(requestFor(), result(), {
    env,
    replayStore: failingStore,
    tokenProvider: { token: async () => 'installation-token' },
    fetchImpl: async (url) => {
      if (url.includes('/permission')) return response(200, { permission: 'write' });
      return response(500);
    },
  }));
  const retried = result();
  const tooSoon = result();
  await handleWebhook(requestFor(), tooSoon, {
    env,
    replayStore: failingStore,
    tokenProvider: { token: async () => 'installation-token' },
    fetchImpl: async (url) => (url.includes('/permission') ? response(200, { permission: 'write' }) : response(204)),
  });
  assert.equal(tooSoon.statusCode, 503);
  leaseNow += 31_000;
  await handleWebhook(requestFor(), retried, {
    env,
    replayStore: failingStore,
    tokenProvider: { token: async () => 'installation-token' },
    fetchImpl: async (url) => (url.includes('/permission') ? response(200, { permission: 'write' }) : response(204)),
  });
  assert.equal(retried.statusCode, 202);
});

test('webhook does not dispatch when durable replay storage fails', async () => {
  const payload = githubPayload({
    action: 'created',
    repository: { full_name: 'agentic-delivery-lab/agentic-delivery', id: 1358455028 },
    issue: { number: 44 },
    comment: { id: 78, body: '@agentic-delivery-lab-invoker-7f3a continue', user: { login: 'sjefsharp', type: 'User' } },
    sender: { login: 'sjefsharp', type: 'User' },
  });
  const body = JSON.stringify(payload);
  const signature = `sha256=${createHmac('sha256', 'test-secret').update(body).digest('hex')}`;
  const replayStore = new NeonReplayStore({ client: { query: async () => { throw new Error('postgresql://user:secret@host/replay'); } } });
  let dispatches = 0;

  await assert.rejects(handleWebhook(request({ body, signature }), result(), {
    env: webhookEnv(),
    replayStore,
    tokenProvider: { token: async () => 'installation-token' },
    fetchImpl: async (url) => {
      if (url.includes('/permission')) return response(200, { permission: 'write' });
      dispatches += 1;
      return response(204);
    },
  }), /durable replay database operation failed/i);
  assert.equal(dispatches, 0);
});

test('received-at validation rejects stale and future event envelopes', () => {
  const now = Date.parse('2026-09-21T12:00:00.000Z');
  assert.equal(validateReceivedAt('2026-09-21T11:59:00.000Z', { now }).valid, true);
  assert.equal(validateReceivedAt('2026-09-21T11:00:00.000Z', { now }).valid, false);
  assert.equal(validateReceivedAt('2026-09-21T12:01:00.000Z', { now }).valid, false);
});

test('webhook forwards an enrolled issue lifecycle event without requiring an invocation mention', async () => {
  const payload = {
    action: 'opened',
    repository: { full_name: 'agentic-delivery-lab/agentic-delivery', id: 1358455028 },
    issue: { number: 45, body: 'A new delivery goal.', user: { login: 'sjefsharp', type: 'User' } },
    sender: { login: 'sjefsharp', type: 'User' },
  };
  const body = JSON.stringify(githubPayload(payload));
  const signature = `sha256=${createHmac('sha256', 'test-secret').update(body).digest('hex')}`;
  const output = result();
  const calls = [];
  await handleWebhook(request({ body, event: 'issues', signature }), output, {
    env: webhookEnv({ AGENTIC_DELIVERY_REPOSITORY: 'agentic-delivery-lab/agentic-delivery' }),
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return url.includes('/permission') ? response(200, { permission: 'write' }) : response(204);
    },
    tokenProvider: { token: async () => 'installation-token' },
  });
  assert.equal(output.statusCode, 202);
  const dispatch = JSON.parse(calls[1].options.body);
  const envelope = unwrapRepositoryDispatchClientPayload(dispatch.client_payload);
  assert.equal(envelope.event, 'issues');
  assert.equal(envelope.source.kind, 'issue');
  assert.equal(envelope.source.issue_number, 45);
});

test('one central webhook accepts a second enrolled repository and dispatches to the controller', async () => {
  const repositoryId = '777777777';
  const repository = 'agentic-delivery-lab/service-a';
  const registry = parseParticipantRegistry({
    version: 1,
    organization: 'agentic-delivery-lab',
    repositories: {
      [repositoryId]: {
        expectedFullName: repository,
        mode: 'active',
        controller: { version: '0.1.0', commit: '0123456789abcdef0123456789abcdef01234567' },
        contracts: { eventEnvelope: 1, lifecycle: '1.0.0', stateMachine: '1.0.0', evidence: '1.0.0' },
        dependencies: testDependencies,
        configurationProfile: 'standard',
        events: ['issue_comment'],
        localIntegration: { workflowBundle: 'none', managedByApp: false },
      },
    },
  });
  const payload = {
    action: 'created',
    repository: { full_name: repository, id: Number(repositoryId) },
    issue: { number: 12 },
    comment: { id: 9, body: '@agentic-delivery-lab-invoker-7f3a continue', user: { login: 'sjefsharp', type: 'User' } },
    sender: { login: 'sjefsharp', type: 'User' },
  };
  const body = JSON.stringify(githubPayload(payload));
  const signature = 'sha256=' + createHmac('sha256', 'test-secret').update(body).digest('hex');
  const output = result();
  const calls = [];
  const tokens = [];
  await handleWebhook(request({ body, signature }), output, {
    env: {
      AGENTIC_DELIVERY_WEBHOOK_SECRET: 'test-secret',
      AGENTIC_DELIVERY_DISPATCH_SECRET: 'dispatch-secret',
      AGENTIC_DELIVERY_CONTROLLER_REPOSITORY: 'agentic-delivery-lab/delivery-control-plane',
      AGENTIC_DELIVERY_CONTROLLER_REPOSITORY_ID: '888888888',
      AGENTIC_DELIVERY_APP_INSTALLATION_ID: '163255060',
      AGENTIC_DELIVERY_ALLOW_EPHEMERAL_REPLAY: 'true',
    },
    participantRegistry: registry,
    tokenProvider: {
      token: async (options) => {
        tokens.push(options ?? {});
        return 'installation-token';
      },
    },
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return url.includes('/permission') ? response(200, { permission: 'write' }) : response(204);
    },
  });
  assert.equal(output.statusCode, 202);
  assert.equal(calls[0].url, 'https://api.github.com/repos/' + repository + '/collaborators/sjefsharp/permission');
  assert.equal(calls[1].url, 'https://api.github.com/repos/agentic-delivery-lab/delivery-control-plane/dispatches');
  assert.equal(unwrapRepositoryDispatchClientPayload(JSON.parse(calls[1].options.body).client_payload).repository_id, repositoryId);
  assert.deepEqual(tokens[0], { repositoryIds: [repositoryId] });
  assert.deepEqual(tokens[1], {
    repositoryIds: ['888888888'],
    permissions: { contents: 'write' },
  });
});

test('agent preflight re-fetches the tagged issue comment and deduplicates deliveries', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'agentic-delivery-invocation-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const eventPath = path.join(root, 'event.json');
  const outputPath = path.join(root, 'output');
  const body = '@agentic-delivery-lab-invoker-7f3a resume the saved plan';
  const deliveryId = '12345678-1234-4234-8234-123456789012';
  await writeFile(eventPath, JSON.stringify({
    repository: { full_name: 'agentic-delivery-lab/agentic-delivery', id: 1358455028 },
    client_payload: packRepositoryDispatchClientPayload({
      version: 1,
      delivery_id: deliveryId,
      event: 'issue_comment',
      action: 'created',
      repository_id: '1358455028',
      source: { kind: 'issue_comment', issue_number: 44, comment_id: 7, pull_request_number: null, review_id: null },
      actor: { login: 'sjefsharp', type: 'User' },
      hop: 0,
      body_digest: (await import('../../scripts/lib/agent-invocation.mjs')).bodyDigest(body),
      organization_id: '327861320',
      installation_id: '163255060',
      repository_full_name: 'agentic-delivery-lab/agentic-delivery',
    }),
  }));
  const baseEnv = {
    GH_TOKEN: 'token',
    GITHUB_EVENT_PATH: eventPath,
    GITHUB_REPOSITORY: 'agentic-delivery-lab/agentic-delivery',
    GITHUB_OUTPUT: outputPath,
    CODEX_DELIVERY_STATE_DIR: root,
    RUNNER_TEMP: root,
    AGENTIC_DELIVERY_ALLOW_EPHEMERAL_REPLAY: 'true',
    AGENTIC_DELIVERY_ORGANIZATION_ID: '327861320',
    CODEX_DELIVERY_APP_INSTALLATION_ID: '163255060',
  };
  const fetchImpl = async (url) => {
    if (url.endsWith('/issues/comments/7')) return response(200, { id: 7, body, user: { login: 'sjefsharp', type: 'User' }, author_association: 'OWNER' });
    if (url.endsWith('/collaborators/sjefsharp/permission')) return response(200, { permission: 'write' });
    throw new Error(`Unexpected URL ${url}`);
  };
  const accepted = await prepareAgentInvocation({ env: baseEnv, fetchImpl });
  assert.equal(accepted.accepted, true);
  assert.equal(accepted.sourceIssue, '44');
  const output = await readFile(outputPath, 'utf8');
  assert.match(output, /accepted<<AGENT_INVOCATION_EOF\ntrue/);

  const duplicate = await prepareAgentInvocation({ env: baseEnv, fetchImpl });
  assert.equal(duplicate.accepted, false);

  const tamperedEvent = JSON.parse(await readFile(eventPath, 'utf8'));
  const tamperedEnvelope = unwrapRepositoryDispatchClientPayload(tamperedEvent.client_payload);
  tamperedEnvelope.installation_id = '999';
  tamperedEnvelope.delivery_id = '22345678-1234-4234-8234-123456789012';
  tamperedEvent.client_payload = packRepositoryDispatchClientPayload(tamperedEnvelope);
  await writeFile(eventPath, JSON.stringify(tamperedEvent));
  await assert.rejects(
    prepareAgentInvocation({ env: baseEnv, fetchImpl }),
    /installation identity does not match/,
  );
});

test('central preflight rejects a tampered signed dispatch envelope', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'agentic-delivery-signed-dispatch-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const eventPath = path.join(root, 'event.json');
  const outputPath = path.join(root, 'output');
  const body = '@agentic-delivery-lab-invoker-7f3a continue the saved plan';
  const dispatchTimestamp = '1789992000000';
  const unsigned = {
    version: 1,
    delivery_id: '92345678-1234-4234-8234-123456789012',
    event: 'issue_comment',
    action: 'created',
    repository_id: '1358455028',
    source: { kind: 'issue_comment', issue_number: 44, comment_id: 7, pull_request_number: null, review_id: null },
    actor: { login: 'sjefsharp', type: 'User' },
    hop: 0,
    body_digest: (await import('../../scripts/lib/agent-invocation.mjs')).bodyDigest(body),
    organization_id: '327861320',
    installation_id: '163255060',
    repository_full_name: 'agentic-delivery-lab/agentic-delivery',
    dispatch_timestamp: dispatchTimestamp,
    received_at: new Date(Number(dispatchTimestamp)).toISOString(),
  };
  const signed = { ...unsigned, dispatch_signature: dispatchEnvelopeSignature({ secret: 'dispatch-secret', envelope: unsigned }) };
  await writeFile(eventPath, JSON.stringify({
    repository: { full_name: 'agentic-delivery-lab/agentic-delivery', id: 1358455028 },
    client_payload: packRepositoryDispatchClientPayload(signed),
  }));
  const env = {
    GH_TOKEN: 'token',
    GITHUB_EVENT_PATH: eventPath,
    GITHUB_REPOSITORY: 'agentic-delivery-lab/agentic-delivery',
    GITHUB_OUTPUT: outputPath,
    CODEX_DELIVERY_STATE_DIR: root,
    RUNNER_TEMP: root,
    AGENTIC_DELIVERY_ORGANIZATION_ID: '327861320',
    CODEX_DELIVERY_APP_INSTALLATION_ID: '163255060',
    CODEX_DELIVERY_DISPATCH_SECRET: 'dispatch-secret',
    AGENTIC_DELIVERY_ALLOW_EPHEMERAL_REPLAY: 'true',
  };
  const fetchImpl = async (url) => {
    if (url.endsWith('/issues/comments/7')) return response(200, { id: 7, body, user: { login: 'sjefsharp' }, author_association: 'OWNER' });
    if (url.endsWith('/collaborators/sjefsharp/permission')) return response(200, { permission: 'write' });
    throw new Error(`Unexpected URL ${url}`);
  };
  const { issueDispatchQueueAdmission } = await import('../../scripts/lib/dispatch-queue-admission.mjs');
  const admission = issueDispatchQueueAdmission({ envelope: signed, secret: 'dispatch-secret',
    runId: '123', attempt: '1', now: Number(dispatchTimestamp) });
  const delayedNow = () => Number(dispatchTimestamp) + 600_000;
  await assert.rejects(prepareAgentInvocation({ env, fetchImpl, now: delayedNow }), /stale/);
  const accepted = await prepareAgentInvocation({ env: { ...env, DISPATCH_QUEUE_ADMISSION: admission,
    GITHUB_RUN_ID: '123', GITHUB_RUN_ATTEMPT: '1' }, fetchImpl, now: delayedNow });
  assert.equal(accepted.accepted, true);
  const tampered = JSON.parse(await readFile(eventPath, 'utf8'));
  const tamperedEnvelope = unwrapRepositoryDispatchClientPayload(tampered.client_payload);
  tamperedEnvelope.repository_id = '777777777';
  tamperedEnvelope.delivery_id = 'a2345678-1234-4234-8234-123456789012';
  tampered.client_payload = packRepositoryDispatchClientPayload(tamperedEnvelope);
  await writeFile(eventPath, JSON.stringify(tampered));
  await assert.rejects(
    prepareAgentInvocation({ env, fetchImpl, now: () => Number(dispatchTimestamp) }),
    /dispatch signature does not match|dispatch repository is not an active participant/,
  );
});

test('central preflight resolves and revalidates the originating repository from the participant registry', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'agentic-delivery-central-preflight-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const eventPath = path.join(root, 'event.json');
  const outputPath = path.join(root, 'output');
  const originRepository = 'agentic-delivery-lab/service-a';
  const originRepositoryId = '777777777';
  const body = '@agentic-delivery-lab-invoker-7f3a continue the saved plan';
  const deliveryId = '22345678-1234-4234-8234-123456789012';
  const registry = parseParticipantRegistry({
    version: 1,
    organization: 'agentic-delivery-lab',
    repositories: {
      [originRepositoryId]: {
        expectedFullName: originRepository,
        mode: 'active',
        controller: { version: '0.1.0', commit: '0123456789abcdef0123456789abcdef01234567' },
        contracts: { eventEnvelope: 1, lifecycle: '1.0.0', stateMachine: '1.0.0', evidence: '1.0.0' },
        dependencies: testDependencies,
        configurationProfile: 'standard',
        events: ['issue_comment'],
        localIntegration: { workflowBundle: 'none', managedByApp: false },
      },
    },
  });
  await writeFile(eventPath, JSON.stringify({
    repository: { full_name: 'agentic-delivery-lab/agentic-delivery', id: 1358455028 },
    client_payload: {
      version: 1,
      delivery_id: deliveryId,
      event: 'issue_comment',
      action: 'created',
      repository_id: originRepositoryId,
      source: { kind: 'issue_comment', issue_number: 12, comment_id: 9, pull_request_number: null, review_id: null },
      actor: { login: 'sjefsharp', type: 'User' },
      hop: 0,
      body_digest: (await import('../../scripts/lib/agent-invocation.mjs')).bodyDigest(body),
      controller: { version: '0.1.0', commit: '0123456789abcdef0123456789abcdef01234567' },
    },
  }));
  const baseEnv = {
    GH_TOKEN: 'token',
    GITHUB_EVENT_PATH: eventPath,
    GITHUB_REPOSITORY: 'agentic-delivery-lab/agentic-delivery',
    GITHUB_OUTPUT: outputPath,
    CODEX_DELIVERY_STATE_DIR: root,
    RUNNER_TEMP: root,
    AGENTIC_DELIVERY_ALLOW_EPHEMERAL_REPLAY: 'true',
  };
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url.endsWith('/issues/comments/9')) return response(200, { id: 9, body, user: { login: 'sjefsharp', type: 'User' }, author_association: 'OWNER' });
    if (url.endsWith('/collaborators/sjefsharp/permission')) return response(200, { permission: 'write' });
    throw new Error('Unexpected URL ' + url);
  };
  const accepted = await prepareAgentInvocation({ env: baseEnv, fetchImpl, participantRegistry: registry });
  assert.equal(accepted.accepted, true);
  assert.equal(accepted.sourceIssue, '12');
  assert.equal(accepted.participantMode, 'active');
  assert.equal(accepted.originRepository, originRepository);
  const output = await readFile(outputPath, 'utf8');
  assert.match(output, /controller_commit<<AGENT_INVOCATION_EOF\n0123456789abcdef0123456789abcdef01234567/);
  assert.ok(calls.every((url) => url.includes('/repos/' + originRepository + '/')));
  const normalizedEvent = JSON.parse(await readFile(accepted.normalizedPath, 'utf8'));
  assert.equal(normalizedEvent.repository.full_name, originRepository);
});

test('central preflight rejects a controller pin that differs from the participant registry', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'agentic-delivery-controller-pin-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const eventPath = path.join(root, 'event.json');
  const originRepository = 'agentic-delivery-lab/service-a';
  const originRepositoryId = '777777777';
  const body = '@agentic-delivery-lab-invoker-7f3a continue';
  const registry = parseParticipantRegistry({
    version: 1,
    organization: 'agentic-delivery-lab',
    repositories: {
      [originRepositoryId]: {
        expectedFullName: originRepository,
        mode: 'active',
        controller: { version: '0.1.0', commit: '0123456789abcdef0123456789abcdef01234567' },
        contracts: { eventEnvelope: 1, lifecycle: '1.0.0', stateMachine: '1.0.0', evidence: '1.0.0' },
        dependencies: testDependencies,
        configurationProfile: 'standard',
        events: ['issue_comment'],
        localIntegration: { workflowBundle: 'none', managedByApp: false },
      },
    },
  });
  await writeFile(eventPath, JSON.stringify({
    repository: { full_name: 'agentic-delivery-lab/agentic-delivery', id: 1358455028 },
    client_payload: {
      version: 1,
      delivery_id: '42345678-1234-4234-8234-123456789012',
      event: 'issue_comment',
      action: 'created',
      repository_id: originRepositoryId,
      source: { kind: 'issue_comment', issue_number: 12, comment_id: 9, pull_request_number: null, review_id: null },
      actor: { login: 'sjefsharp', type: 'User' },
      hop: 0,
      body_digest: (await import('../../scripts/lib/agent-invocation.mjs')).bodyDigest(body),
      controller: { version: '0.2.0-draft.11', commit: '83f164388096e0e343b1641c27ee399e509bf68b' },
    },
  }));
  await assert.rejects(
    prepareAgentInvocation({
      env: {
        GH_TOKEN: 'token',
        GITHUB_EVENT_PATH: eventPath,
        GITHUB_REPOSITORY: 'agentic-delivery-lab/agentic-delivery',
        GITHUB_OUTPUT: path.join(root, 'output'),
        CODEX_DELIVERY_STATE_DIR: root,
        RUNNER_TEMP: root,
        AGENTIC_DELIVERY_ALLOW_EPHEMERAL_REPLAY: 'true',
      },
      fetchImpl: async () => { throw new Error('origin API must not be called'); },
      participantRegistry: registry,
    }),
    /controller pin does not match the participant registry/,
  );
});

test('central preflight accepts issue lifecycle envelopes without a comment', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'agentic-delivery-issue-preflight-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const eventPath = path.join(root, 'event.json');
  const outputPath = path.join(root, 'output');
  const originRepository = 'agentic-delivery-lab/service-a';
  const originRepositoryId = '777777777';
  const deliveryId = '32345678-1234-4234-8234-123456789012';
  const registry = parseParticipantRegistry({
    version: 1,
    organization: 'agentic-delivery-lab',
    repositories: {
      [originRepositoryId]: {
        expectedFullName: originRepository,
        mode: 'active',
        controller: { version: '0.1.0', commit: '0123456789abcdef0123456789abcdef01234567' },
        contracts: { eventEnvelope: 1, lifecycle: '1.0.0', stateMachine: '1.0.0', evidence: '1.0.0' },
        dependencies: testDependencies,
        configurationProfile: 'standard',
        events: ['issues'],
        localIntegration: { workflowBundle: 'none', managedByApp: false },
      },
    },
  });
  await writeFile(eventPath, JSON.stringify({
    repository: { full_name: 'agentic-delivery-lab/agentic-delivery', id: 1358455028 },
    client_payload: {
      version: 1,
      delivery_id: deliveryId,
      event: 'issues',
      action: 'opened',
      repository_id: originRepositoryId,
      source: { kind: 'issue', issue_number: 12, comment_id: null, pull_request_number: null, review_id: null },
      actor: { login: 'sjefsharp', type: 'User' },
      hop: 0,
      body_digest: (await import('../../scripts/lib/agent-invocation.mjs')).bodyDigest('A new delivery goal.'),
    },
  }));
  const baseEnv = {
    GH_TOKEN: 'token',
    GITHUB_EVENT_PATH: eventPath,
    GITHUB_REPOSITORY: 'agentic-delivery-lab/agentic-delivery',
    GITHUB_OUTPUT: outputPath,
    CODEX_DELIVERY_STATE_DIR: root,
    RUNNER_TEMP: root,
    AGENTIC_DELIVERY_ALLOW_EPHEMERAL_REPLAY: 'true',
  };
  const fetchImpl = async (url) => {
    if (url.endsWith('/collaborators/sjefsharp/permission')) return response(200, { permission: 'write' });
    throw new Error(`Unexpected URL ${url}`);
  };
  const accepted = await prepareAgentInvocation({ env: baseEnv, fetchImpl, participantRegistry: registry });
  assert.equal(accepted.accepted, true);
  assert.equal(accepted.sourceIssue, '12');
  const normalizedEvent = JSON.parse(await readFile(accepted.normalizedPath, 'utf8'));
  assert.equal(normalizedEvent.issue.number, 12);
  assert.equal(normalizedEvent.comment, undefined);
  assert.equal(normalizedEvent.sender.login, 'sjefsharp');
});

test('central preflight records pull-request events as observation-only', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'agentic-delivery-pr-observation-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const eventPath = path.join(root, 'event.json');
  const outputPath = path.join(root, 'output');
  const originRepository = 'agentic-delivery-lab/service-a';
  const originRepositoryId = '777777777';
  const registry = parseParticipantRegistry({
    version: 1,
    organization: 'agentic-delivery-lab',
    repositories: {
      [originRepositoryId]: {
        expectedFullName: originRepository,
        mode: 'active',
        controller: { version: '0.1.0', commit: '0123456789abcdef0123456789abcdef01234567' },
        contracts: { eventEnvelope: 1, lifecycle: '1.0.0', stateMachine: '1.0.0', evidence: '1.0.0' },
        dependencies: testDependencies,
        configurationProfile: 'standard',
        events: ['pull_request'],
        localIntegration: { workflowBundle: 'none', managedByApp: false },
      },
    },
  });
  await writeFile(eventPath, JSON.stringify({
    repository: { full_name: 'agentic-delivery-lab/agentic-delivery', id: 1358455028 },
    client_payload: {
      version: 1,
      delivery_id: '52345678-1234-4234-8234-123456789012',
      event: 'pull_request',
      action: 'synchronize',
      repository_id: originRepositoryId,
      source: { kind: 'pull_request', issue_number: null, pull_request_number: 19, comment_id: null, review_id: null },
      actor: { login: 'external-contributor', type: 'User' },
      hop: 0,
      body_digest: (await import('../../scripts/lib/agent-invocation.mjs')).bodyDigest('A pull-request change.'),
      controller: { version: '0.1.0', commit: '0123456789abcdef0123456789abcdef01234567' },
    },
  }));
  const output = await prepareAgentInvocation({
    env: {
      GH_TOKEN: 'token',
      GITHUB_EVENT_PATH: eventPath,
      GITHUB_REPOSITORY: 'agentic-delivery-lab/agentic-delivery',
      GITHUB_OUTPUT: outputPath,
      RUNNER_TEMP: root,
    },
    fetchImpl: async () => { throw new Error('observation-only preflight must not call the origin API'); },
    participantRegistry: registry,
  });
  assert.equal(output.accepted, false);
  assert.equal(output.observation, true);
  assert.equal(output.originRepository, originRepository);
  assert.match(await readFile(outputPath, 'utf8'), /observation_only<<AGENT_INVOCATION_EOF\ntrue/);
});
