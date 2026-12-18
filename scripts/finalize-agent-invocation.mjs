// agentic-primitive: {"id":"agent-invocation-finalizer","kind":"script","enforcement":"deterministic","adrs":["ADR-0018"],"domains":["agentic-delivery-control-plane"]}
import { readFile } from 'node:fs/promises';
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
import { appConfiguration, GithubAppTokenProvider } from './lib/github-app.mjs';

const completableRoutes = new Set(['refine', 'research', 'requirements', 'architecture', 'plan', 'implement', 'resume', 'validate', 'coordinate']);

// A closed source issue needs no delivery work. Verify the current GitHub
// state independently of the pinned controller, which may be an older
// revision. Never infer closure from the controller's derived lifecycle.
export async function inspectClosedSourceIssue({ env, envelope, identity, fetchImpl = fetch }) {
  if (!['issue', 'issue_comment'].includes(envelope.source?.kind)) return 'unsupported-source';
  const repositoryParts = String(identity?.originRepository ?? '').split('/');
  if (repositoryParts.length !== 2 || repositoryParts.some(part => !/^[A-Za-z0-9_.-]+$/.test(part)
    || part === '.' || part === '..') || !/^[1-9][0-9]*$/.test(String(identity.originRepositoryId ?? ''))
    || !Number.isSafeInteger(identity.sourceIssueNumber) || identity.sourceIssueNumber < 1) return 'invalid-identity';
  let provider;
  let outcome = 'token-unavailable';
  try {
    provider = new GithubAppTokenProvider({
      repository: env.GITHUB_REPOSITORY,
      ...appConfiguration(env),
      permissions: { issues: 'read', metadata: 'read' },
      fetchImpl,
    });
    const token = await provider.token({ repositoryIds: [identity.originRepositoryId] });
    const get = async (route) => {
      const response = await fetchImpl(`https://api.github.com${route}`, {
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2026-03-10' },
        redirect: 'error',
        signal: AbortSignal.timeout(30_000),
      });
      if (!response.ok) throw new Error('Current source issue could not be verified.');
      return response.json();
    };
    outcome = 'repository-unavailable';
    const repository = await get(`/repos/${identity.originRepository}`);
    if (String(repository.id) !== identity.originRepositoryId
      || repository.full_name !== identity.originRepository) {
      outcome = 'repository-mismatch';
    } else {
      outcome = 'issue-unavailable';
      const issue = await get(`/repos/${identity.originRepository}/issues/${identity.sourceIssueNumber}`);
      outcome = issue.number !== identity.sourceIssueNumber ? 'issue-mismatch'
        : issue.pull_request ? 'pull-request' : issue.state === 'closed' ? 'closed'
        : issue.state === 'open' ? 'open' : 'issue-unavailable';
    }
  } catch {
    // The last attempted stage remains the only evidence available.
  } finally {
    if (provider && !await provider.revoke() && outcome !== 'token-unavailable') outcome = 'revocation-unconfirmed';
  }
  return outcome;
}

export async function verifyClosedSourceIssue(options) {
  return await inspectClosedSourceIssue(options) === 'closed';
}

export async function finalizeAgentInvocation({ env = process.env, store, verifyClosed = verifyClosedSourceIssue } = {}) {
  if (!env.GITHUB_EVENT_PATH) throw new Error('Agent invocation finalization requires the GitHub event payload.');
  const envelope = unwrapRepositoryDispatchClientPayload(JSON.parse(await readFile(env.GITHUB_EVENT_PATH, 'utf8'))?.client_payload);
  const key = replayKey({ installationId: envelope?.installation_id, deliveryId: envelope?.delivery_id });
  const leaseToken = controllerRunLeaseToken(env);
  const identity = assertControllerReceiptEnvelopeIdentity(envelope, controllerReceiptIdentityFromEnv(env));
  if (!['success', 'failure'].includes(env.INVOCATION_RESULT)) throw new Error('Agent invocation finalization requires a terminal workflow result.');
  const activeStore = store ?? (env.AGENTIC_DELIVERY_REPLAY_DATABASE_URL
    ? new NeonReplayStore({ connectionString: env.AGENTIC_DELIVERY_REPLAY_DATABASE_URL })
    : null);
  if (!activeStore) throw new Error('Agent invocation finalization requires the shared Neon replay database.');
  await activeStore.recordControllerIdentity(key, { leaseToken, identity });
  if (env.INVOCATION_ROUTE === 'hold' && env.INVOCATION_CLASSIFIED_AND_SKIPPED === 'true'
    && ['issue', 'issue_comment'].includes(envelope.source?.kind)
    && await verifyClosed({ env, envelope, identity })) {
    await activeStore.completeController(key, { leaseToken, identity });
    return { status: 'completed' };
  }
  if (env.INVOCATION_RESULT === 'success' && completableRoutes.has(env.INVOCATION_ROUTE)) {
    await activeStore.completeController(key, { leaseToken, identity });
    return { status: 'completed' };
  }
  return activeStore.retryController(key, { leaseToken, identity });
}

const isMainModule = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMainModule) {
  try {
    const result = await finalizeAgentInvocation();
    process.stdout.write(`Agent invocation receipt ${result.status}.\n`);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
