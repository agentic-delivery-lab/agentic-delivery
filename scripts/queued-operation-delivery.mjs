// agentic-primitive: {"id":"queued-operation-delivery","kind":"script","enforcement":"deterministic","adrs":["ADR-0018"],"domains":["agentic-delivery-control-plane"]}
// Trusted host entry point. No workflow or CLI invokes it automatically.
import { isDeepStrictEqual } from 'node:util';
import { readFile } from 'node:fs/promises';
import { AGENT_BOT_LOGIN, actorEntry, validateActorCatalog, validateDispatchEnvelopeSignature, unwrapRepositoryDispatchClientPayload } from './lib/agent-invocation.mjs';
import actorCatalog from '../config/agent-actors.json' with { type: 'json' };
import { assertControllerReceiptEnvelopeIdentity, controllerReceiptIdentityFromEnv, controllerRunLeaseToken, replayKey } from './lib/replay-protection.mjs';
import { NeonReplayStore } from './lib/neon-replay-store.mjs';
import { OperationBudgetStore } from './lib/operation-budget-store.mjs';
import { createHostOperationRuntime } from './lib/operation-host-admission.mjs';
import { resolveValidationProfile, validationProfileReference } from './lib/validation-profile.mjs';
import { deliver } from './codex-delivery.mjs';

const hold = () => Object.assign(new Error('The queued operation requires owner reconciliation.'), { code: 'OPERATION_ADMISSION_HOLD' });
const check = value => { if (!value) throw hold(); };
const timestamp = value => value instanceof Date ? value.getTime() : Date.parse(String(value ?? ''));

// This observation is followed by fenced SQL in OperationBudgetStore before
// any ownership or resource reservation. It cannot itself claim a lease.
export function assertQueuedOperationReceipt({ env, event, receipt, scope, fence, now = Date.now() }) {
  try {
    const envelope = unwrapRepositoryDispatchClientPayload(event?.client_payload);
    check(event?.repository?.full_name === env.GITHUB_REPOSITORY && env.INVOCATION_AUTHORIZED === 'true');
    const identity = assertControllerReceiptEnvelopeIdentity(envelope, controllerReceiptIdentityFromEnv(env));
    const key = replayKey({ installationId: envelope.installation_id, deliveryId: envelope.delivery_id });
    const actor = envelope.actor?.login;
    check(typeof actor === 'string' && actor === env.INVOCATION_ACTOR && envelope.delivery_id === env.INVOCATION_DELIVERY_ID
      && envelope.body_digest === env.INVOCATION_BODY_DIGEST && identity.originRepository === env.ORIGIN_REPOSITORY
      && identity.originRepositoryId === env.ORIGIN_REPOSITORY_ID && identity.sourceIssueNumber === Number(env.SOURCE_ISSUE)
      && identity.controllerCommit === scope.controllerCommit && identity.originRepositoryId === scope.repositoryId
      && identity.sourceIssueNumber === scope.issue && fence.replayKey === key
      && fence.leaseToken === controllerRunLeaseToken(env) && fence.workflowRunId === identity.workflowRunId
      && fence.workflowRunAttempt === identity.workflowRunAttempt && receipt?.status === 'running'
      && receipt.lease_token === fence.leaseToken && isDeepStrictEqual(receipt.identity, identity)
      && timestamp(receipt.lease_expires_at) > now && timestamp(receipt.expires_at) > now);
    // The receipt proves prior admission. Recheck the original signature at
    // its signed timestamp without granting a new dispatch or lease.
    const signedAt = Number(envelope.dispatch_timestamp);
    check(signedAt <= now + 30_000 && validateDispatchEnvelopeSignature({
      secret: env.AGENTIC_DELIVERY_DISPATCH_SECRET || env.CODEX_DELIVERY_DISPATCH_SECRET, envelope, now: signedAt,
    }).valid);
    return { actor, key, identity };
  } catch { throw hold(); }
}

// Match the reusable workflow's normalized controller inputs. These values
// come from the verified envelope, never from caller-selected routing flags.
export function queuedDeliveryEnvironment(env, envelope) {
  const catalog = validateActorCatalog(actorCatalog);
  check(catalog.valid && ['issues', 'issue_comment', 'pull_request_review', 'pull_request_review_comment'].includes(envelope?.event));
  const login = envelope.actor?.login;
  const bot = envelope.actor?.type === 'Bot' || String(login).endsWith('[bot]');
  const registered = bot ? actorEntry(actorCatalog, login) : null;
  check(typeof login === 'string' && (!bot || (registered?.can_invoke && login !== AGENT_BOT_LOGIN
    && Number(envelope.hop) <= actorCatalog.max_bot_hops)));
  const source = envelope.source ?? {};
  return { ...env, GITHUB_EVENT_NAME: envelope.event === 'issues' ? 'issues' : 'issue_comment',
    GITHUB_TRIGGERING_ACTOR: login, INVOCATION_EVENT: 'true', INVOCATION_EVENT_NAME: envelope.event,
    INVOCATION_SOURCE_KIND: source.kind, INVOCATION_COMMENT_ID: source.comment_id ?? '',
    INVOCATION_REVIEW_ID: source.review_id ?? '', INVOCATION_PULL_REQUEST_NUMBER: source.pull_request_number ?? '',
    INVOCATION_DELIVERY_ID: envelope.delivery_id, INVOCATION_ACTOR: login,
    INVOCATION_ACTOR_KIND: bot ? registered.kind ?? 'external-bot' : 'human',
    INVOCATION_AUTHORIZED: 'true', INVOCATION_BODY_DIGEST: envelope.body_digest };
}

// The caller must be the trusted host launcher. Signed owner and host records
// are read from fixed host paths by createHostOperationRuntime. No issue,
// environment flag, or caller-selected key can supply that authority.
export async function deliverQueuedOperation({ env, client, scope, fence, manifest, authorityInputs }) {
  check(env?.GITHUB_ACTIONS === 'true' && env.GITHUB_EVENT_PATH && client && typeof client.query === 'function');
  const event = JSON.parse(await readFile(env.GITHUB_EVENT_PATH, 'utf8'));
  const replayStore = new NeonReplayStore({ client });
  const envelope = unwrapRepositoryDispatchClientPayload(event?.client_payload);
  const key = replayKey({ installationId: envelope?.installation_id, deliveryId: envelope?.delivery_id });
  const receipt = await replayStore.controllerReceipt(key);
  assertQueuedOperationReceipt({ env, event, receipt, scope, fence });
  const profile = resolveValidationProfile({ repositoryId: scope.repositoryId,
    repository: env.ORIGIN_REPOSITORY, controllerCommit: scope.controllerCommit });
  const runtime = await createHostOperationRuntime({ store: new OperationBudgetStore({ client }), scope, fence, actor: envelope.actor.login,
    manifest, profileReference: validationProfileReference(profile) });
  return deliver(queuedDeliveryEnvironment(env, envelope), { operationRuntime: runtime, authorityInputs });
}
