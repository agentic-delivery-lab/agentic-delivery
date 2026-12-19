// agentic-primitive: {"id":"owner-issue-35-intake-smoke","kind":"script","enforcement":"deterministic","adrs":["ADR-0018"],"domains":["agentic-delivery-control-plane"]}
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const TARGET = Object.freeze({
  repository: 'agentic-delivery-lab/agentic-delivery-architecture',
  repositoryId: '1380894616',
  issue: '35',
  issueId: 'I_kwDOUk7HmM8AAAABpXpMjQ',
  controller: 'f36bd38fef6ea2b257ef2332a7965643a89002b5',
  appId: '5011055',
  installationId: '163255060',
});

export function authorizeSmoke(env) {
  if (env.GITHUB_ACTIONS !== 'true' || env.SMOKE_EXECUTE !== 'true'
    || env.GITHUB_REPOSITORY_ID !== '1358455028' || !env.GITHUB_REPOSITORY
    || env.GITHUB_EVENT_NAME !== env.SMOKE_EVENT || env.GITHUB_REF !== env.SMOKE_REF
    || env.GITHUB_ACTOR_ID !== env.SMOKE_ACTOR_ID || env.GITHUB_ACTOR !== env.SMOKE_ACTOR
    || env.GITHUB_RUN_ATTEMPT !== env.SMOKE_RUN_ATTEMPT || env.GITHUB_SHA !== env.SMOKE_SOURCE_SHA
    || env.SMOKE_EVENT !== 'workflow_dispatch' || env.SMOKE_REF !== 'refs/heads/main'
    || env.SMOKE_REPOSITORY_ID !== '1358455028' || env.SMOKE_ACTOR_ID !== '14937399'
    || !env.SMOKE_ACTOR || env.SMOKE_ACTOR !== env.SMOKE_TRIGGERING_ACTOR
    || env.SMOKE_RUN_ATTEMPT !== '1' || !/^[0-9a-f]{40}$/.test(env.SMOKE_SOURCE_SHA ?? '')
    || env.CODEX_DELIVERY_APP_ID !== TARGET.appId
    || env.CODEX_DELIVERY_APP_INSTALLATION_ID !== TARGET.installationId
    || !env.CODEX_DELIVERY_APP_PRIVATE_KEY || !env.ISSUE_FIELD_BINDINGS_JSON) {
    throw new Error('The owner-only issue intake smoke was not authorized.');
  }
}

// Constrain the controller's network requests to the designated issue and
// installation. GraphQL mutations must carry the exact issue node ID.
export function scopedFetch(fetchImpl = fetch) {
  const base = `https://api.github.com/repos/${TARGET.repository}`;
  const tokenPath = `https://api.github.com/app/installations/${TARGET.installationId}/access_tokens`;
  return async (url, options = {}) => {
    const target = String(url);
    const method = options.method ?? 'GET';
    if (target === 'https://api.github.com/graphql' && method === 'POST') {
      const body = JSON.parse(options.body);
      if (/\bmutation\b/i.test(body.query)
        && (body.variables?.input?.issueId !== TARGET.issueId
          || !/^\s*mutation\s+(SetIssueFields|UpdateIssueType)\b/.test(body.query))) {
        throw new Error('Unexpected GraphQL mutation in the issue smoke.');
      }
    } else if (target === tokenPath && method === 'POST') {
      const body = JSON.parse(options.body);
      if (JSON.stringify(body.repository_ids) !== JSON.stringify([Number(TARGET.repositoryId)])) {
        throw new Error('The App token must be scoped to the origin repository.');
      }
    } else if (target === 'https://api.github.com/installation/token' && method === 'DELETE') {
      // Revoke only the issued installation token.
    } else if (target === base && method === 'GET') {
      // Verify repository identity.
    } else if (target.startsWith(`${base}/issues/35`)
      && /^\/issues\/35(?:\/comments(?:\?[^#]*)?)?$/.test(target.slice(base.length))
      && (method === 'GET' || (method === 'POST' && target === `${base}/issues/35/comments`))) {
      // Read the issue and its conversation, or post the controller's response.
    } else if (target === `${base}/collaborators/${encodeURIComponent(process.env.SMOKE_ACTOR ?? '')}/permission` && method === 'GET') {
      // Check the authorized repository writer.
    } else {
      throw new Error('Unexpected GitHub request in the issue smoke.');
    }
    return fetchImpl(url, options);
  };
}

export function confirmedIntake(result, proposalReturned) {
  return proposalReturned === true && !result?.metadata?.routingFailure
    && result?.fields != null && !result.fields.migrationRequired && !result.fields.readOnlyRun
    && typeof result.metadata?.workType === 'string';
}

function head(directory) {
  return execFileSync('git', ['-C', directory, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
}

async function main(env = process.env) {
  authorizeSmoke(env);
  const bootstrap = path.resolve(import.meta.dirname, '..');
  const controller = path.resolve(bootstrap, '..', 'controller');
  if (head(bootstrap) !== env.SMOKE_SOURCE_SHA || head(controller) !== TARGET.controller) {
    throw new Error('The smoke checkout does not match the authorized source commits.');
  }
  const load = (file) => import(pathToFileURL(path.join(controller, file)).href);
  const [{ loadParticipantRegistry, participantForRepository }, app, intake, fields, metadata, routing] = await Promise.all([
    load('scripts/lib/participant-registry.mjs'), load('scripts/lib/github-app.mjs'),
    load('scripts/issue-intake.mjs'), load('scripts/lib/issue-field-api.mjs'),
    load('scripts/lib/issue-metadata.mjs'), load('scripts/lib/issue-routing-agent.mjs'),
  ]);
  const release = JSON.parse(execFileSync('git', ['-C', bootstrap, 'show', 'HEAD:config/controller-release.json'], { encoding: 'utf8' }));
  if (release.bootstrapCommit !== 'cd17de4e93b7ecbdbe3a1bbe80a720b18f360978') {
    throw new Error('The active registry must remain staged behind the previous bootstrap.');
  }
  const registry = await loadParticipantRegistry(bootstrap);
  const participant = participantForRepository(registry, TARGET.repositoryId);
  if (!registry.valid || participant?.expectedFullName !== TARGET.repository
    || participant.mode !== 'active' || participant.controller?.commit !== TARGET.controller) {
    throw new Error('The staged registry must retain the exact Architecture participant and controller pin.');
  }
  const scopedRequest = scopedFetch();
  const issuedTokens = new Set();
  const fetchImpl = async (url, options = {}) => {
    const response = await scopedRequest(url, options);
    if (response.ok && String(url).endsWith('/access_tokens')) {
      const body = await response.clone().json();
      if (body.token) issuedTokens.add(body.token);
    }
    if (response.ok && String(url) === 'https://api.github.com/installation/token' && options.method === 'DELETE') {
      issuedTokens.delete(String(options.headers?.Authorization ?? '').replace(/^Bearer /, ''));
    }
    return response;
  };
  const provider = new app.GithubAppTokenProvider({
    repository: env.GITHUB_REPOSITORY, ...app.appConfiguration(env),
    permissions: app.githubAppTokenPermissions('activeIntake'), fetchImpl,
  });
  const api = async (route, token) => {
    const response = await fetchImpl(`https://api.github.com/repos/${TARGET.repository}${route}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' },
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error('The origin-scoped App could not read the target.');
    return response.json();
  };
  try {
    const token = await provider.token({ repositoryIds: [TARGET.repositoryId] });
    const [repository, issue] = await Promise.all([api('', token), api('/issues/35', token)]);
    if (String(repository.id) !== TARGET.repositoryId || repository.full_name !== TARGET.repository
      || issue.node_id !== TARGET.issueId || issue.number !== 35 || issue.state !== 'open' || issue.pull_request) {
      throw new Error('The live origin or issue identity does not match the authorized target.');
    }
    const config = await intake.loadLifecycleConfig(controller);
    const runEnv = {
      ...env, ORIGIN_REPOSITORY: TARGET.repository, ORIGIN_REPOSITORY_ID: TARGET.repositoryId,
      SOURCE_ISSUE: TARGET.issue, PARTICIPANT_MODE: 'active', READ_ONLY_RUN: 'false',
      GITHUB_GRAPHQL: 'true', GITHUB_EVENT_NAME: 'workflow_dispatch', FORCE_READ_ONLY: 'false',
      FORCE_ROUTE: 'false', INVOCATION_EVENT: 'false', GITHUB_TRIGGERING_ACTOR: env.SMOKE_ACTOR,
      GITHUB_ACTOR: env.SMOKE_ACTOR,
    };
    let proposalReturned = false;
    const result = await intake.classifyAndRoute({
      env: runEnv, event: {}, config, fetchImpl,
      reasonRoute: async (args) => {
        const proposal = await routing.reasonIssueRouting(args);
        proposalReturned = true;
        return proposal;
      },
    });
    if (!confirmedIntake(result, proposalReturned)) throw new Error('The semantic intake or field reconciliation did not complete.');
    const observed = await fields.readIssueControlPlane({
      graphql: fields.githubGraphqlApi({ token, fetchImpl }),
      repository: TARGET.repository, issueNumber: 35,
    });
    const effectiveConfig = fields.bindIssueMetadataConfig(config, env.ISSUE_FIELD_BINDINGS_JSON);
    const actual = metadata.issueMetadata(observed, effectiveConfig);
    const expected = result.metadata?.targetFields;
    const expectedType = effectiveConfig.issue_types.find((type) => type.id === result.metadata?.workType);
    if (result.issue !== TARGET.issue || !result.metadata?.workTypeName
      || !expectedType || observed.id !== TARGET.issueId || observed.issueType?.name !== expectedType.native_name
      || !expected || !actual.fieldPresence?.lifecycleStage || !actual.fieldPresence?.readiness
      || actual.lifecycleStage !== expected.lifecycle_stage || actual.readiness !== expected.readiness) {
      throw new Error('The issue type and both lifecycle fields could not be confirmed by readback.');
    }
    console.log(`Issue #35 intake readback confirmed: type=${actual.issueType.id}, stage=${actual.lifecycleStage}, readiness=${actual.readiness}; no delivery job started.`);
  } finally {
    let revoked = await provider.revoke();
    for (const token of issuedTokens) {
      try {
        const response = await fetchImpl('https://api.github.com/installation/token', {
          method: 'DELETE', headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30_000),
        });
        if (!response.ok) revoked = false;
      } catch { revoked = false; }
    }
    if (!revoked) throw new Error('App token revocation could not be confirmed.');
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await main(); } catch (error) {
    // Do not print issue content, credentials, or raw GitHub responses.
    console.error(error.message?.startsWith('The ') || error.message?.startsWith('Unexpected ') ? error.message : 'The bounded issue intake smoke failed.');
    process.exitCode = 1;
  }
}
