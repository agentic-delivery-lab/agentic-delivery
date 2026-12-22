import { access, appendFile, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseRepositoryYaml } from './lib/yaml.mjs';
import { AGENT_BOT_LOGIN } from './lib/agent-invocation.mjs';
import { appConfiguration, githubAppTokenPermissions, GithubAppTokenProvider } from './lib/github-app.mjs';
import { resolveReadOnlyRun } from './lib/intake-policy.mjs';
import { bindIssueMetadataConfig, githubGraphqlApi, readIssueControlPlane, setIssueFields, setIssueType, validateOrganizationIssueFields } from './lib/issue-field-api.mjs';
import {
  classifyIssue,
  validateRoutingProposal,
} from './lib/issue-routing.mjs';
import { reasonIssueRouting } from './lib/issue-routing-agent.mjs';
import { validateIssueMetadataConfig, issueMetadata, issueFieldMutation, validateFieldMutation } from './lib/issue-metadata.mjs';
import { validateOrchestrationPolicy } from './lib/orchestration-policy.mjs';

const repositoryRoot = path.resolve(import.meta.dirname, '..');

export async function loadLifecycleConfig(root = repositoryRoot) {
  const source = await readFile(path.join(root, 'config', 'issue-metadata.yml'), 'utf8');
  const config = parseRepositoryYaml(source, 'issue metadata configuration');
  const metadataValidation = validateIssueMetadataConfig(config);
  if (!metadataValidation.valid) throw new Error(`Issue metadata configuration is invalid: ${metadataValidation.errors.join('; ')}`);
  const policySource = await readFile(path.join(root, 'config', 'orchestration-policy.yml'), 'utf8');
  config.orchestration = parseRepositoryYaml(policySource, 'orchestration policy');
  const policy = validateOrchestrationPolicy(config.orchestration, {
    issueTypes: config.issue_types.map((type) => type.id),
    lifecycleStages: config.fields.lifecycle_stage.options.map((option) => option.id),
  });
  if (!policy.valid) throw new Error(`Orchestration policy is invalid: ${policy.errors.join('; ')}`);
  // Transitional read-only projections keep older integrations and persisted
  // delivery fixtures loadable while active mutation paths use fields. They
  // are never used as lifecycle authority.
  const legacyTypes = config.issue_types.map((type) => ({
    id: type.id,
    name: type.name,
    native_name: type.native_name,
    label: type.legacy_label,
    initial_state: type.initial_stage,
    initial_stage: type.initial_stage,
    initial_readiness: type.initial_readiness,
    delivery: type.delivery,
  }));
  const legacyStates = Object.entries(config.legacy?.state_labels ?? {}).map(([label, value]) => ({
    id: label.replace(/^state:/, ''),
    label,
    color: '6E7781',
    description: `Legacy migration alias for the ${value.stage} lifecycle stage.`,
  }));
  const stageForLegacyId = new Map(Object.entries(config.legacy?.state_labels ?? {}).map(([label, value]) => [label.replace(/^state:/, ''), value.stage]));
  const legacyTransitions = Object.fromEntries(legacyStates.map((from) => [from.id, legacyStates.filter((to) => {
    if (from.id === to.id) return false;
    const sourceStage = stageForLegacyId.get(from.id);
    const targetStage = stageForLegacyId.get(to.id);
    return sourceStage === targetStage || config.lifecycle.transitions[sourceStage]?.includes(targetStage);
  }).map((to) => to.id)]));
  config.types = legacyTypes;
  config.states = legacyStates;
  config.transitions = legacyTransitions;
  config.governance = config.governance.labels.map((item) => ({ ...item, label: item.label ?? item.name }));
  config.governance.labels = config.governance;
  config.readiness.delivery_types = config.readiness.planning_types;
  return config;
}

export const loadIssueMetadataConfig = loadLifecycleConfig;

function apiError(method, route, status) {
  const error = new Error(`GitHub ${method} ${route} failed (${status}).`);
  error.status = status;
  return error;
}

export function githubApi({ repository, token, fetchImpl = fetch }) {
  const endpoint = `https://api.github.com/repos/${repository}`;
  return async (route, method = 'GET', body) => {
    const response = await fetchImpl(`${endpoint}${route}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2026-03-10',
        'Content-Type': 'application/json',
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw apiError(method, route, response.status);
    return response.status === 204 ? null : response.json();
  };
}

async function issueConversation(api, issueNumber) {
  const comments = [];
  for (let page = 1; page <= 10; page += 1) {
    const batch = await api(`/issues/${issueNumber}/comments?per_page=100&page=${page}`);
    if (!Array.isArray(batch)) throw new Error('Issue conversation is unavailable.');
    comments.push(...batch.map((comment) => ({
      id: comment.id,
      author: comment.user?.login ?? null,
      authorType: comment.user?.type ?? null,
      body: comment.body ?? '',
      createdAt: comment.created_at ?? null,
      updatedAt: comment.updated_at ?? null,
    })));
    if (batch.length < 100) break;
    if (page === 10) throw new Error('Issue conversation exceeds the routing limit.');
  }
  if (JSON.stringify(comments).length > 150_000) throw new Error('Issue conversation exceeds the routing size limit.');
  return comments;
}

function newerHumanComment(comments, commentId) {
  if (commentId == null) return false;
  const current = BigInt(commentId);
  return comments.some((comment) => comment.id != null && BigInt(comment.id) > current
    && comment.authorType !== 'Bot' && !String(comment.author ?? '').endsWith('[bot]'));
}

function runnerAvailability(env, config) {
  return {
    capabilities: ['repository-read', 'repository-write', 'deterministic-validation'],
    mcp: String(env.CODEX_MCP_SERVERS ?? '').split(',').map((name) => name.trim()).filter(Boolean)
      .map((name) => ({ name, available: true })),
    skills: Object.keys(config.orchestration?.skills ?? {}),
  };
}

const DELIVERY_PHASES = new Set(['refine', 'research', 'requirements', 'architecture', 'plan', 'implement', 'validate', 'coordinate', 'branch', 'verify', 'commit', 'publish']);
const DELIVERY_STATUSES = new Set(['new', 'running', 'paused', 'awaiting-human', 'ready']);
const SESSION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Read the runner-local continuation projection without granting it control
 * over GitHub. Intake needs this context to validate a resume proposal; the
 * saved file remains execution evidence and never becomes lifecycle authority.
 */
export async function readSavedDeliveryContext({ env = process.env, event = {}, repository, issueNumber } = {}) {
  const configuredRoot = env.CODEX_DELIVERY_STATE_DIR
    || (env.RUNNER_WORKSPACE ? path.join(env.RUNNER_WORKSPACE, '..', '.codex-delivery') : null);
  if (!configuredRoot) return null;
  const repositoryKey = event.repository?.id !== undefined && /^\d+$/.test(String(event.repository.id))
    ? String(event.repository.id)
    : repository.replace('/', '_');
  const stateFile = path.join(path.resolve(configuredRoot), repositoryKey, String(issueNumber), 'state.json');
  try { await access(stateFile); } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw new Error('Saved delivery state is unreadable; preserve it for operator inspection.');
  }
  let value;
  try { value = JSON.parse(await readFile(stateFile, 'utf8')); } catch { throw new Error('Saved delivery state is unreadable; preserve the issue directory for operator inspection.'); }
  const status = value?.status === 'needs_input' ? 'awaiting-human' : value?.status;
  if (value?.repository !== repository || String(value?.issue) !== String(issueNumber)
    || !DELIVERY_PHASES.has(value?.phase) || !DELIVERY_STATUSES.has(status)) {
    throw new Error('Saved delivery state does not match the current source issue; preserve it for operator inspection.');
  }
  if (value.sessionId !== undefined && (typeof value.sessionId !== 'string' || !SESSION_ID_PATTERN.test(value.sessionId))) {
    throw new Error('Saved delivery state contains an invalid Codex session ID; preserve it for operator inspection.');
  }
  const planDigest = typeof value.planDigest === 'string' && /^[a-f0-9]{64}$/i.test(value.planDigest) ? value.planDigest : null;
  const planExists = value.plan !== undefined;
  const planValid = value.plan?.status === 'ready' && planDigest !== null && value.planInvalidatedReason == null;
  const sessionExists = typeof value.sessionId === 'string';
  return {
    plan: { exists: planExists, valid: planValid, digest: planDigest, scopeChanged: value.planInvalidatedReason != null },
    session: { exists: sessionExists, resumable: sessionExists && status !== 'new', id: value.sessionId ?? null },
    execution: value.execution ?? { status: status === 'ready' ? 'completed' : status, operation: value.phase },
    scopeChanged: value.planInvalidatedReason != null,
  };
}

export async function reconcileFields({ graphql, issue, config, classification, actor = 'controller' }) {
  if (actor !== 'controller') throw new Error('Only the deterministic controller may reconcile lifecycle fields.');
  const current = issueMetadata(issue, config);
  const target = classification.targetFields ?? {
    lifecycle_stage: classification.lifecycleStage,
    readiness: classification.readiness,
  };
  const values = {};
  if (target.lifecycle_stage && (!current.fieldPresence?.lifecycleStage || current.lifecycleStage !== target.lifecycle_stage)) values.lifecycle_stage = target.lifecycle_stage;
  if (target.readiness && (!current.fieldPresence?.readiness || current.readiness !== target.readiness)) values.readiness = target.readiness;
  if (!Object.keys(values).length) return { changed: false, fields: target };
  const stageMutation = values.lifecycle_stage
    ? validateFieldMutation({ config, issueState: issue.state, field: 'lifecycle_stage', from: current.lifecycleStage, to: values.lifecycle_stage, workType: classification.workType, governance: classification.governance, actor })
    : { allowed: true };
  if (!stageMutation.allowed) throw new Error(`Lifecycle field transition rejected: ${stageMutation.reasons.join(' ')}`);
  const readinessMutation = values.readiness
    ? validateFieldMutation({ config, issueState: issue.state, field: 'readiness', from: current.readiness, to: values.readiness, workType: classification.workType, governance: classification.governance, actor })
    : { allowed: true };
  if (!readinessMutation.allowed) throw new Error(`Delivery readiness mutation rejected: ${readinessMutation.reasons.join(' ')}`);
  const mutation = { ...target, values: Object.fromEntries(Object.entries(values).map(([field, value]) => [field, issueFieldMutation({ config, field, to: value })])) };
  await setIssueFields({ graphql, issueId: issue.id, config, values, actor });
  return { changed: true, fields: mutation };
}

// Kept as a migration-only compatibility shim for callers that still import
// the old name. It deliberately performs no label mutation and reports the
// authoritative field target instead.
export async function reconcileLabels({ issue, config, classification }) {
  return {
    changed: false,
    labels: (issue.labels ?? []).map((label) => typeof label === 'string' ? label : label?.name).filter(Boolean),
    fields: classification.targetFields ?? { lifecycle_stage: classification.lifecycleStage, readiness: classification.readiness },
    migrationOnly: true,
    config,
  };
}

async function writeOutputs(result, env) {
  if (!env.GITHUB_OUTPUT) return;
  await appendFile(env.GITHUB_OUTPUT, [
    `issue=${result.issue}`,
    `route=${result.route}`,
    `hold_reason=${result.metadata?.routingFailure?.reasonCode ?? ''}`,
    `state=${result.state}`,
    `lifecycle_stage=${result.metadata?.lifecycleStage ?? result.state}`,
    `readiness=${result.metadata?.readiness ?? ''}`,
    `orchestration_pattern=${result.metadata?.orchestrationPattern ?? ''}`,
    `metadata=${JSON.stringify(result.metadata)}`,
  ].join('\n') + '\n');
}

export async function classifyAndRoute({
  env = process.env,
  event,
  fetchImpl = fetch,
  config,
  reasonRoute = reasonIssueRouting,
  graphqlImpl,
  controlPlaneReader = readIssueControlPlane,
} = {}) {
  const repository = env.ORIGIN_REPOSITORY || env.GITHUB_REPOSITORY;
  const participantMode = env.PARTICIPANT_MODE ?? (env.GITHUB_ACTIONS === 'true' ? '' : 'active');
  const resolvedPolicy = resolveReadOnlyRun({
    eventName: env.GITHUB_EVENT_NAME ?? 'issues',
    participantMode,
    forceReadOnly: env.FORCE_READ_ONLY,
  });
  const shadowParticipant = participantMode === 'shadow';
  const readOnlyRun = resolvedPolicy.readOnlyRun;
  if (env.READ_ONLY_RUN !== undefined && env.READ_ONLY_RUN !== String(readOnlyRun)) {
    throw new Error('The workflow read-only output does not match the controller policy.');
  }
  const issueNumber = String(env.SOURCE_ISSUE ?? event?.issue?.number ?? '');
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository ?? '') || !/^[1-9][0-9]*$/.test(issueNumber)) throw new Error('Invalid source repository or issue number.');
  if (event?.repository?.full_name && event.repository.full_name !== repository) throw new Error('Event repository does not match the originating repository.');
  if (event?.issue?.pull_request) throw new Error('A pull request cannot enter issue intake.');
  const appConfig = appConfiguration(env);
  const appProvider = appConfig.appId && appConfig.privateKey && env.ORIGIN_REPOSITORY_ID
    ? new GithubAppTokenProvider({
      repository: env.GITHUB_REPOSITORY,
      ...appConfig,
      // Read-only executions evaluate the exact same route without requesting
      // repository mutation capability. Active intake gets issue write only
      // when the policy resolver allows writes for this run.
      permissions: githubAppTokenPermissions(readOnlyRun ? 'readOnlyIntake' : 'activeIntake'),
      fetchImpl,
    })
    : null;
  let originToken;
  if (appProvider) {
    originToken = await appProvider.token({ repositoryIds: [env.ORIGIN_REPOSITORY_ID] });
  } else if (readOnlyRun) {
    throw new Error('Read-only intake requires a GitHub App token from the readOnlyIntake profile; refusing PUBLISH_TOKEN or GH_TOKEN fallback.');
  } else if (env.GITHUB_ACTIONS === 'true') {
    throw new Error('Active GitHub Actions intake requires an origin-scoped GitHub App token; refusing PUBLISH_TOKEN or GH_TOKEN fallback.');
  } else {
    originToken = env.PUBLISH_TOKEN || env.GH_TOKEN;
  }
  const api = githubApi({ repository, token: originToken, fetchImpl });
  const routingEventKind = env.INVOCATION_EVENT === 'true' ? 'agent-invocation' : env.GITHUB_EVENT_NAME;
  const effectiveConfig = bindIssueMetadataConfig(config, env.ISSUE_FIELD_BINDINGS_JSON || {});
  const available = runnerAvailability(env, effectiveConfig);
  const annotateRunPolicy = (metadata) => ({
    ...metadata,
    ...(shadowParticipant ? { shadow: true } : {}),
    ...(readOnlyRun ? { readOnlyRun: true } : {}),
  });
  let issue = await api(`/issues/${issueNumber}`);
  if (issue.pull_request) throw new Error('A pull request cannot enter issue intake.');
  let graphql = graphqlImpl;
  const useGraphql = Boolean(graphqlImpl || env.GITHUB_GRAPHQL === 'true' || env.GITHUB_ACTIONS === 'true');
  if (useGraphql && !graphql) graphql = githubGraphqlApi({ token: originToken, fetchImpl });
  const readTrustedControlPlane = async (controlIssueNumber) => {
    const enriched = await controlPlaneReader({ graphql, repository, issueNumber: controlIssueNumber, organization: repository.split('/')[0] });
    const fieldContract = validateOrganizationIssueFields({
      config: effectiveConfig,
      organizationIssueFields: enriched.organizationIssueFields,
      organizationIssueTypes: enriched.organizationIssueTypes,
      organizationPinnedIssueFields: enriched.organizationPinnedIssueFields,
    });
    if (!fieldContract.valid) throw new Error(`Required organization issue fields are not ready: ${fieldContract.errors.join(' ')}`);
    return enriched;
  };
  if (graphql) {
    try {
      const enriched = await readTrustedControlPlane(issueNumber);
      issue = { ...issue, ...enriched, labels: issue.labels ?? enriched.labels ?? [] };
    } catch (error) {
      const reason = `Issue field metadata could not be read; no lifecycle mutation is authorized. ${String(error.message ?? error).slice(0, 400)}`;
      const metadata = classifyIssue({ issue, config: effectiveConfig, eventAction: event?.action, eventKind: routingEventKind, available });
      metadata.route = 'hold';
      metadata.routingFailure = { stage: 'control-plane-read', reasonCode: 'control-plane-read-failed', nextAction: 'restore-authorized-control-plane-read' };
      metadata.reasons = [...metadata.reasons, reason];
      const result = { issue: issueNumber, route: 'hold', state: metadata.state, metadata: annotateRunPolicy(metadata), labels: issue.labels ?? [] };
      await writeOutputs(result, env);
      return result;
    }
  }
  try {
    const saved = await readSavedDeliveryContext({ env, event, repository, issueNumber });
    if (saved) issue = { ...issue, ...saved };
  } catch (error) {
    const metadata = classifyIssue({ issue, config: effectiveConfig, eventAction: event?.action, eventKind: routingEventKind, available });
    metadata.route = 'hold';
    metadata.reasons = [...metadata.reasons, `Saved execution state could not be trusted; no orchestration route is authorized. ${String(error.message ?? error).slice(0, 400)}`];
    const result = { issue: issueNumber, route: 'hold', state: metadata.state, metadata: annotateRunPolicy(metadata), labels: issue.labels ?? [] };
    await writeOutputs(result, env);
    return result;
  }
  const issueComment = env.GITHUB_EVENT_NAME === 'issue_comment';
  const allowlistedInvocationBot = env.INVOCATION_EVENT === 'true'
    && env.INVOCATION_ACTOR_KIND === 'external-bot'
    && env.INVOCATION_AUTHORIZED === 'true';
  const trustedComment = !issueComment || (
    (env.INVOCATION_EVENT === 'true' && env.INVOCATION_AUTHORIZED === 'true')
    || (event?.action === 'created'
      && event?.comment?.user?.type !== 'Bot'
      && !String(event?.comment?.user?.login ?? '').endsWith('[bot]'))
  );
  const resultFor = (targetIssue, metadata, fields = null) => ({
    issue: String(targetIssue.number ?? issueNumber),
    route: metadata.route,
    state: metadata.state,
    metadata: annotateRunPolicy(metadata),
    fields,
    labels: (targetIssue.labels ?? []).map((label) => typeof label === 'string' ? label : label?.name).filter(Boolean),
  });
  let metadata = classifyIssue({ issue, config: effectiveConfig, eventAction: event?.action, eventKind: routingEventKind, available });
  if (!trustedComment) {
    metadata.route = 'hold';
    metadata.reasons = [...metadata.reasons, 'Only a newly created non-bot comment may enter semantic routing.'];
    const result = resultFor(issue, metadata);
    await writeOutputs(result, env);
    return result;
  }
  // A generated child can be opened before GitHub records its native parent.
  // The marker can delay work, but never authorizes a relationship or a write.
  if (graphql && /^<!--\s*codex-lineage:v1\s+parent=/.test(String(issue.body ?? '').trim()) && !issue.parent) {
    metadata.route = 'hold';
    metadata.reasons = [...metadata.reasons, 'The generated child is waiting for its native GitHub parent link.'];
    const result = resultFor(issue, metadata);
    await writeOutputs(result, env);
    return result;
  }
  const isVerifiedGeneratedChild = async () => {
    const marker = /^<!-- codex-lineage:v1 parent=([1-9][0-9]*) key=[a-z0-9]+(?:-[a-z0-9]+)* -->/.exec(String(issue.body ?? ''));
    if (!graphql || !marker || issue.user?.login !== AGENT_BOT_LOGIN
      || !issue.parent?.id || String(issue.parent.number) !== marker[1]) return false;
    const parent = await readTrustedControlPlane(marker[1]);
    return parent.id === issue.parent.id && parent.state === 'open'
      && effectiveConfig.issue_types.some(type => type.native_name === parent.issueType?.name);
  };
  const parentNumber = !issueComment && ['closed', 'reopened'].includes(event?.action)
    ? issue.parent?.number : null;
  if (parentNumber) {
    let parent = await api(`/issues/${parentNumber}`);
    if (graphql) {
      parent = { ...parent, ...(await readTrustedControlPlane(parentNumber)), labels: parent.labels ?? [] };
    }
    const parentMetadata = classifyIssue({ issue: parent, config: effectiveConfig, eventKind: 'child-event', available });
    const actor = env.GITHUB_TRIGGERING_ACTOR || env.GITHUB_ACTOR;
    let actorAllowed = false;
    if (actor === AGENT_BOT_LOGIN) actorAllowed = await isVerifiedGeneratedChild();
    else if (actor === 'github-actions[bot]') actorAllowed = true;
    else if (actor) {
      try { actorAllowed = ['admin', 'maintain', 'write'].includes((await api(`/collaborators/${encodeURIComponent(actor)}/permission`)).permission); }
      catch (error) { if (error.status !== 404) throw error; }
    }
    // The child's native parent ID is authoritative even when the parent has
    // more children than the first GraphQL page. Comparing IDs also prevents
    // a same-number issue in another repository from being accepted.
    const linked = graphql
      ? typeof issue.parent?.id === 'string' && issue.parent.id === parent.id
      : (parent.subIssues ?? []).some((child) => String(child.number) === issueNumber);
    if (actorAllowed && linked && parent.state === 'open' && parentMetadata.lifecycleStage === 'acceptance') {
      metadata = { ...parentMetadata, route: 'coordinate', reasons: [...parentMetadata.reasons, `Child issue #${issueNumber} changed; coordinate parent #${parentNumber}.`] };
      const result = resultFor({ ...parent, number: parentNumber }, metadata);
      await writeOutputs(result, env);
      return result;
    }
  }
  if (issue.state !== 'open') {
    metadata.route = 'hold';
    const result = resultFor(issue, metadata);
    await writeOutputs(result, env);
    return result;
  }

  const actor = issueComment ? event.comment.user.login : env.GITHUB_TRIGGERING_ACTOR || env.GITHUB_ACTOR;
  let permission = 'none';
  if (allowlistedInvocationBot || (!issueComment && env.GITHUB_EVENT_NAME === 'issues'
    && event?.action === 'typed' && env.GITHUB_ACTOR === AGENT_BOT_LOGIN
    && env.GITHUB_TRIGGERING_ACTOR === AGENT_BOT_LOGIN && await isVerifiedGeneratedChild())) permission = 'write';
  else if (actor) {
    try { permission = (await api(`/collaborators/${encodeURIComponent(actor)}/permission`)).permission; }
    catch (error) { if (error.status !== 404) throw error; }
  }
  if (!['admin', 'maintain', 'write'].includes(permission)) {
    metadata.route = 'hold';
    metadata.reasons = [...metadata.reasons, 'A repository writer must authorize semantic routing.'];
    const result = resultFor(issue, metadata);
    await writeOutputs(result, env);
    return result;
  }

  const manualRecovery = env.GITHUB_EVENT_NAME === 'workflow_dispatch' && env.FORCE_ROUTE === 'true';
  if (manualRecovery) {
    metadata = classifyIssue({ issue, config: effectiveConfig, mode: 'resume', eventKind: 'manual', available });
    metadata.reasons = [...metadata.reasons, 'A repository writer used manual recovery after semantic routing was unavailable.'];
  } else {
    let routingStage = 'conversation-read';
    try {
      const comments = await issueConversation(api, issueNumber);
      if (issueComment && newerHumanComment(comments, event.comment.id)) {
        metadata.route = 'hold';
        metadata.reasons = [...metadata.reasons, 'A newer human comment superseded this event.'];
        const result = resultFor(issue, metadata);
        await writeOutputs(result, env);
        return result;
      }
      routingStage = 'semantic-routing';
      const proposal = await reasonRoute({ repositoryRoot, issue: { ...issue, comments }, event: { ...event, kind: routingEventKind }, config: effectiveConfig, env });
      routingStage = 'proposal-validation';
      metadata = validateRoutingProposal({ proposal, issue, event: { ...event, kind: routingEventKind }, config: effectiveConfig, available });
    } catch {
      // Attribute the failure to the controller-observed stage, never to an
      // untrusted provider error code or message. An exception alone does not
      // establish that Codex is unavailable or that governance permits retry.
      const diagnostics = {
        'conversation-read': {
          reasonCode: 'conversation-read-failed', nextAction: 'restore-conversation-read',
          advice: 'Restore authorized access to the issue conversation before rerunning intake.',
        },
        'semantic-routing': {
          reasonCode: 'semantic-routing-failed', nextAction: 'inspect-routing-and-governance',
          advice: 'Inspect routing diagnostics and unresolved governance gates before deciding whether to retry.',
        },
        'proposal-validation': {
          reasonCode: 'routing-proposal-rejected', nextAction: 'resolve-proposal-and-governance',
          advice: 'Resolve the rejected routing proposal and any unresolved governance gates before rerunning intake.',
        },
      };
      const diagnostic = diagnostics[routingStage];
      const message = `Routing could not be decided. No issue fields changed. Reason: ${diagnostic.reasonCode}. Next: ${diagnostic.advice}`;
      if (!readOnlyRun) await api(`/issues/${issueNumber}/comments`, 'POST', { body: message });
      metadata.route = 'hold';
      metadata.routingFailure = { stage: routingStage, reasonCode: diagnostic.reasonCode, nextAction: diagnostic.nextAction };
      metadata.reasons = [...metadata.reasons, message];
      const result = resultFor(issue, metadata);
      await writeOutputs(result, env);
      return result;
    }
  }

  // Establish durable native classification before writing lifecycle fields.
  // If the organization type is not observed, fail closed and leave both
  // control-plane concepts unchanged for explicit migration.
  if (graphql && issue.id && !issue.issueType && metadata.workType) {
    const configuredType = effectiveConfig.issue_types.find((type) => type.id === metadata.workType);
    const nativeType = (issue.organizationIssueTypes ?? []).find(
      (candidate) => candidate.name === configuredType?.native_name && candidate.isEnabled !== false,
    );
    if (!nativeType?.id) {
      metadata.route = 'hold';
      metadata.reasons = [...metadata.reasons, `The organization native issue type ${metadata.workTypeName} is not available; migration must be completed before routing can authorize delivery.`];
      const result = resultFor(issue, metadata);
      await writeOutputs(result, env);
      return result;
    }
    try {
      if (!readOnlyRun) {
        await setIssueType({ graphql, issueId: issue.id, issueTypeId: nativeType.id });
        const observed = await readTrustedControlPlane(issueNumber);
        if (observed.issueType?.id !== nativeType.id) throw new Error('Native issue type readback did not match.');
        issue = { ...issue, ...observed, labels: issue.labels };
      }
    } catch (error) {
      metadata.route = 'hold';
      metadata.reasons = [...metadata.reasons, `Native issue type assignment or readback could not be confirmed. The type may have changed; no lifecycle field mutation is authorized. ${String(error.message ?? error).slice(0, 400)}`];
      const result = resultFor(issue, metadata);
      await writeOutputs(result, env);
      return result;
    }
  }

  let fieldResult = null;
  if (graphql && issue.id && metadata.targetFields) {
    try {
      fieldResult = readOnlyRun
        ? { changed: false, fields: metadata.targetFields, readOnlyRun: true }
        : await reconcileFields({ graphql, issue, config: effectiveConfig, classification: metadata });
      if (!readOnlyRun && fieldResult.changed) {
        const observed = await readTrustedControlPlane(issueNumber);
        const actual = issueMetadata(observed, effectiveConfig);
        if (!actual.fieldPresence?.lifecycleStage || !actual.fieldPresence?.readiness
          || actual.lifecycleStage !== metadata.targetFields.lifecycle_stage || actual.readiness !== metadata.targetFields.readiness) {
          throw new Error('Issue-field readback did not match the requested lifecycle stage and readiness.');
        }
      }
    } catch (error) {
      metadata.route = 'hold';
      metadata.reasons = [...metadata.reasons, `Issue-field mutation or readback could not be confirmed. Fields may have changed; no delivery route is authorized. ${String(error.message ?? error).slice(0, 400)}`];
      const result = resultFor(issue, metadata);
      await writeOutputs(result, env);
      return result;
    }
  } else {
    fieldResult = { changed: false, fields: metadata.targetFields, migrationRequired: true };
  }
  if (metadata.message && !readOnlyRun) await api(`/issues/${issueNumber}/comments`, 'POST', { body: metadata.message });
  const result = resultFor(issue, metadata, fieldResult);
  await writeOutputs(result, env);
  return result;
}

const isMainModule = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMainModule) {
  try {
    const event = JSON.parse(await readFile(process.env.GITHUB_EVENT_PATH, 'utf8'));
    const config = await loadLifecycleConfig();
    const result = await classifyAndRoute({ event, config });
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
