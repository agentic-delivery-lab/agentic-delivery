import test from 'node:test';
import assert from 'node:assert/strict';
import { dispatchEnvelopeSignature, packRepositoryDispatchClientPayload } from '../../scripts/lib/agent-invocation.mjs';
import { assertQueuedOperationReceipt, deliverQueuedOperation, queuedDeliveryEnvironment } from '../../scripts/queued-operation-delivery.mjs';
import { intakeEvent, normalizeOriginEvent } from '../../scripts/codex-delivery.mjs';
import { unwrapRepositoryDispatchClientPayload } from '../../scripts/lib/agent-invocation.mjs';
import { isHostOperationRuntime } from '../../scripts/lib/operation-host-admission.mjs';

const now = 1_800_000_000_000;
function fixture() {
  const repository = 'agentic-delivery-lab/agentic-delivery';
  const commit = 'a'.repeat(40);
  const env = { GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: repository, ORIGIN_REPOSITORY: repository,
    ORIGIN_REPOSITORY_ID: '1358455028', SOURCE_ISSUE: '105', CONTROLLER_COMMIT: commit,
    GITHUB_RUN_ID: '123', GITHUB_RUN_ATTEMPT: '2', GITHUB_EVENT_NAME: 'repository_dispatch', INVOCATION_AUTHORIZED: 'true',
    INVOCATION_ACTOR: 'maintainer', INVOCATION_DELIVERY_ID: '92345678-1234-4234-8234-123456789012',
    INVOCATION_BODY_DIGEST: 'digest', CODEX_DELIVERY_DISPATCH_SECRET: 'secret' };
  const unsigned = { event: 'issues', action: 'opened', repository_id: env.ORIGIN_REPOSITORY_ID, repository_full_name: repository,
    delivery_id: env.INVOCATION_DELIVERY_ID, controller: { commit }, source: { kind: 'issue', issue_number: 105 },
    actor: { login: 'maintainer' }, body_digest: 'digest', dispatch_timestamp: String(now - 600_000) };
  const envelope = { ...unsigned, dispatch_signature: dispatchEnvelopeSignature({ secret: 'secret', envelope: unsigned }) };
  const event = { repository: { full_name: repository }, client_payload: packRepositoryDispatchClientPayload(envelope) };
  const scope = { repositoryId: env.ORIGIN_REPOSITORY_ID, issue: 105, controllerCommit: commit };
  const fence = { replayKey: 'unknown:' + env.INVOCATION_DELIVERY_ID, leaseToken: '123:2', workflowRunId: '123', workflowRunAttempt: 2 };
  const receipt = { status: 'running', lease_token: '123:2', lease_expires_at: new Date(now + 1000),
    expires_at: new Date(now + 1000), identity: { originRepository: repository, originRepositoryId: env.ORIGIN_REPOSITORY_ID,
      sourceIssueNumber: 105, controllerCommit: commit, workflowRunId: '123', workflowRunAttempt: 2 } };
  return { env, event, scope, fence, receipt, now };
}
test('queued admission requires the exact live receipt, signed source, actor and attempt', () => {
  const f = fixture();
  assert.equal(assertQueuedOperationReceipt(f).actor, 'maintainer');
  for (const change of [
    { receipt: null }, { receipt: { ...f.receipt, status: 'completed' } },
    { receipt: { ...f.receipt, expires_at: new Date(now - 1) } },
    { receipt: { ...f.receipt, lease_token: '123:1' } },
    { env: { ...f.env, INVOCATION_ACTOR: 'other' } },
    { env: { ...f.env, CODEX_DELIVERY_DISPATCH_SECRET: 'wrong' } },
    { fence: { ...f.fence, workflowRunAttempt: 1 } }, { scope: { ...f.scope, issue: 106 } },
  ]) assert.throws(() => assertQueuedOperationReceipt({ ...f, ...change }), { code: 'OPERATION_ADMISSION_HOLD' });
  assert.equal(isHostOperationRuntime({ ...f }), false);
});
test('host entry cannot start without the trusted launcher inputs', async () => {
  await assert.rejects(deliverQueuedOperation({ env: {} }), { code: 'OPERATION_ADMISSION_HOLD' });
});
test('raw dispatch is normalized for the same controller intake used by delivery', () => {
  const f = fixture();
  assertQueuedOperationReceipt(f);
  const envelope = unwrapRepositoryDispatchClientPayload(f.event.client_payload);
  const env = queuedDeliveryEnvironment(f.env, envelope);
  assert.equal(env.GITHUB_EVENT_NAME, 'issues');
  assert.equal(env.INVOCATION_EVENT, 'true');
  assert.equal(env.INVOCATION_ACTOR_KIND, 'human');
  assert.equal(intakeEvent(normalizeOriginEvent(f.event, env), env).actor, 'maintainer');
  const comment = { ...envelope, event: 'issue_comment', source: { kind: 'issue_comment', comment_id: 7 } };
  const commentEnv = queuedDeliveryEnvironment(f.env, comment);
  assert.equal(commentEnv.GITHUB_EVENT_NAME, 'issue_comment');
  assert.equal(commentEnv.INVOCATION_COMMENT_ID, 7);
  assert.throws(() => queuedDeliveryEnvironment(f.env, { ...comment, actor: { login: 'unknown[bot]', type: 'Bot' } }),
    { code: 'OPERATION_ADMISSION_HOLD' });
});
