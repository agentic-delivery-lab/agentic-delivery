// agentic-primitive: {"id":"agent-invocation-receipt-attribution","kind":"script","enforcement":"deterministic","adrs":["ADR-0018"],"domains":["agentic-delivery-control-plane"]}
import { appendFile, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { unwrapRepositoryDispatchClientPayload } from './lib/agent-invocation.mjs';
import {
  assertControllerReceiptEnvelopeIdentity,
  controllerReceiptIdentityFromEnv,
  controllerRunLeaseToken,
  replayKey,
} from './lib/replay-protection.mjs';
import { NeonReplayStore } from './lib/neon-replay-store.mjs';
import { verifyClosedSourceIssue } from './finalize-agent-invocation.mjs';

export async function recordAgentInvocationIdentity({ env = process.env, store, verifyClosed = verifyClosedSourceIssue } = {}) {
  if (!env.GITHUB_EVENT_PATH) throw new Error('Agent invocation attribution requires the GitHub event payload.');
  const event = JSON.parse(await readFile(env.GITHUB_EVENT_PATH, 'utf8'));
  const envelope = unwrapRepositoryDispatchClientPayload(event?.client_payload);
  const key = replayKey({ installationId: envelope?.installation_id, deliveryId: envelope?.delivery_id });
  const identity = assertControllerReceiptEnvelopeIdentity(envelope, controllerReceiptIdentityFromEnv(env));
  const leaseToken = controllerRunLeaseToken(env);
  const activeStore = store ?? (env.AGENTIC_DELIVERY_REPLAY_DATABASE_URL
    ? new NeonReplayStore({ connectionString: env.AGENTIC_DELIVERY_REPLAY_DATABASE_URL })
    : null);
  if (!activeStore) throw new Error('Agent invocation attribution requires the shared Neon replay database.');
  const receipt = await activeStore.controllerReceipt(key);
  const original = receipt?.identity;
  if (original && original.controllerCommit !== identity.controllerCommit) {
    const sameSource = original.originRepository === identity.originRepository
      && original.originRepositoryId === identity.originRepositoryId
      && original.sourceIssueNumber === identity.sourceIssueNumber;
    if (!sameSource || receipt.status !== 'running' || receipt.lease_token !== leaseToken
      || !['issue', 'issue_comment'].includes(envelope.source?.kind)
      || !await verifyClosed({ env, envelope, identity })) {
      throw new Error('The previous controller receipt requires owner reconciliation.');
    }
    await activeStore.completeClosedController(key, {
      leaseToken, identity, originalControllerCommit: original.controllerCommit,
    });
    return { status: 'closed-source-completed' };
  }
  await activeStore.recordControllerIdentity(key, { leaseToken, identity });
  return { status: 'recorded' };
}

const isMainModule = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMainModule) {
  try {
    const result = await recordAgentInvocationIdentity();
    if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `settled=${result.status === 'closed-source-completed'}\n`);
    process.stdout.write(`Agent invocation identity: ${result.status}.\n`);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
