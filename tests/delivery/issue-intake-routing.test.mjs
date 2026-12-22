import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { generateKeyPairSync } from 'node:crypto';

import { classifyAndRoute, loadLifecycleConfig, reconcileLabels } from '../../scripts/issue-intake.mjs';

const repositoryRoot = path.resolve(import.meta.dirname, '../..');
const config = await loadLifecycleConfig(repositoryRoot);

const modelRoute = (route, workType, state, governance = []) => async () => {
  const legacy = config.legacy.state_labels[`state:${state}`];
  const patterns = {
    refine: 'idea-discovery', research: 'research-only', requirements: 'requirements',
    architecture: 'architecture-decision', plan: 'implementation-fresh',
    implement: 'implementation-existing-plan', resume: 'implementation-continuation',
    validate: 'validation-only', coordinate: 'parent-coordination',
  };
  return {
    route, workType, state,
    lifecycleStage: legacy?.stage ?? state,
    readiness: legacy?.readiness ?? 'not-ready',
    governance,
    orchestrationPattern: route === 'hold' ? null : patterns[route] ?? null,
    summary: `Model selected ${route}.`, message: '',
  };
};

test('legacy label reconciliation is read-only during the migration window', async () => {
  const calls = [];
  const api = async (route, method = 'GET', body) => {
    calls.push({ route, method, body });
    if (route.startsWith('/labels/')) return { name: decodeURIComponent(route.slice('/labels/'.length)) };
    return null;
  };
  const issue = {
    labels: [
      { name: 'type:feature' },
      { name: 'state:requirements' },
      { name: 'adr:needed' },
      { name: 'team:delivery' },
    ],
  };
  const classification = {
    workType: 'feature',
    workTypeSource: 'label',
    conflict: null,
    governance: ['adr:needed'],
    stateLabel: 'state:requirements',
  };
  const result = await reconcileLabels({ api, issueNumber: '17', issue, config, classification });
  const update = calls.find((call) => call.method === 'PUT' && call.route === '/issues/17/labels');
  assert.equal(update, undefined);
  assert.deepEqual(result.labels.sort(), ['adr:needed', 'state:requirements', 'team:delivery', 'type:feature'].sort());
  assert.equal(result.changed, false);
});

test('governance labels are not created by lifecycle reconciliation', async () => {
  const calls = [];
  const api = async (route, method = 'GET', body) => {
    calls.push({ route, method, body });
    return null;
  };

  const result = await reconcileLabels({
    api,
    issueNumber: '17',
    issue: { labels: [] },
    config,
    classification: {
      workType: null,
      workTypeSource: 'unknown',
      conflict: null,
      governance: [],
      stateLabel: null,
    },
  });

  assert.equal(result.migrationOnly, true);
  assert.equal(calls.length, 0);
});

test('stale lifecycle and fallback type labels remain untouched until explicit migration', async () => {
  const calls = [];
  const api = async (route, method = 'GET', body) => {
    calls.push({ route, method, body });
    if (route.startsWith('/labels/')) return { name: decodeURIComponent(route.slice('/labels/'.length)) };
    return null;
  };
  const result = await reconcileLabels({
    api,
    issueNumber: '17',
    issue: { labels: ['type:feature', 'state:requirements', 'security-review', 'team:delivery'] },
    config,
    classification: {
      workType: 'bug',
      workTypeSource: 'native',
      conflict: null,
      governance: ['security-review'],
      stateLabel: 'state:needs-triage',
    },
  });
  assert.equal(calls.length, 0);
  assert.equal(result.changed, false);
  assert.equal(result.migrationOnly, true);
});

function apiFixture(issue, permission = 'write', comments = [], repository = 'owner/repo') {
  const calls = [];
  const fetchImpl = async (url, options) => {
    const route = url.replace('https://api.github.com/repos/' + repository, '');
    const body = options.body ? JSON.parse(options.body) : undefined;
    calls.push({ route, method: options.method, body });
    if (route === '/issues/17') return new Response(JSON.stringify(issue), { status: 200 });
    if (route === '/issues/17/comments' && options.method === 'POST') return new Response(JSON.stringify({ id: 100 }), { status: 201 });
    if (route.startsWith('/issues/17/comments?')) return new Response(JSON.stringify(comments), { status: 200 });
    if (route.startsWith('/labels/')) return new Response(JSON.stringify({ name: decodeURIComponent(route.slice('/labels/'.length)) }), { status: 200 });
    if (route === '/issues/17/labels' && options.method === 'PUT') return new Response(JSON.stringify(body.labels.map((name) => ({ name }))), { status: 200 });
    if (route.startsWith('/collaborators/')) return new Response(JSON.stringify({ permission }), { status: 200 });
    throw new Error(`Unexpected route ${route}`);
  };
  return { calls, fetchImpl };
}

test('central intake addresses the originating repository instead of the controller repository', async () => {
  const origin = 'agentic-delivery-lab/service-a';
  const fixture = apiFixture({
    state: 'open', title: 'Task: implement routing', body: 'Deliver the routing harness.',
    labels: [{ name: 'type:task' }, { name: 'state:requirements' }, { name: 'team:delivery' }],
  }, 'write', [], origin);
  const result = await classifyAndRoute({
    env: {
      GITHUB_REPOSITORY: 'agentic-delivery-lab/agentic-delivery',
      ORIGIN_REPOSITORY: origin,
      SOURCE_ISSUE: '17',
      GH_TOKEN: 'token',
      GITHUB_ACTOR: 'maintainer',
    },
    event: { action: 'edited', issue: {}, repository: { full_name: origin } },
    fetchImpl: fixture.fetchImpl,
    config,
    reasonRoute: modelRoute('plan', 'task', 'ready-for-plan'),
  });
  assert.equal(result.route, 'plan');
  assert.ok(fixture.calls.length > 0);
});

test('central intake mints an origin-scoped App token instead of using the controller token', async () => {
  const origin = 'agentic-delivery-lab/service-a';
  const fixture = apiFixture({
    state: 'open', title: 'Task: implement routing', body: 'Deliver the routing harness.',
    labels: [{ name: 'type:task' }, { name: 'state:requirements' }, { name: 'team:delivery' }],
  }, 'write', [], origin);
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const tokenRequests = [];
  const apiCalls = [];
  const fetchImpl = async (url, options) => {
    if (url.endsWith('/access_tokens')) {
      tokenRequests.push(JSON.parse(options.body));
      return new Response(JSON.stringify({ token: 'origin-scoped-token', expires_at: '2099-01-01T00:00:00Z' }), { status: 201 });
    }
    apiCalls.push(options.headers.Authorization);
    return fixture.fetchImpl(url, options);
  };
  const result = await classifyAndRoute({
    env: {
      GITHUB_REPOSITORY: 'agentic-delivery-lab/agentic-delivery',
      ORIGIN_REPOSITORY: origin,
      ORIGIN_REPOSITORY_ID: '777777777',
      CODEX_DELIVERY_APP_ID: '5011055',
      CODEX_DELIVERY_APP_PRIVATE_KEY: privateKey.export({ type: 'pkcs8', format: 'pem' }),
      CODEX_DELIVERY_APP_INSTALLATION_ID: '163255060',
      SOURCE_ISSUE: '17',
      GH_TOKEN: 'controller-token',
      GITHUB_ACTOR: 'maintainer',
    },
    event: { action: 'edited', issue: {}, repository: { full_name: origin } },
    fetchImpl,
    config,
    reasonRoute: modelRoute('plan', 'task', 'ready-for-plan'),
  });
  assert.equal(result.route, 'plan');
  assert.deepEqual(tokenRequests[0].repository_ids, [777777777]);
  assert.ok(apiCalls.length > 0 && apiCalls.every((authorization) => authorization === 'Bearer origin-scoped-token'));
});

test('shadow intake fails closed instead of using write-capable token fallbacks when App credentials are missing', async () => {
  const origin = 'agentic-delivery-lab/service-a';
  const fixture = apiFixture({
    state: 'open', title: 'Task: shadow routing', body: 'Evaluate this route.',
    labels: [{ name: 'type:task' }, { name: 'state:requirements' }],
  }, 'write', [], origin);
  await assert.rejects(classifyAndRoute({
    env: {
      GITHUB_ACTIONS: 'true',
      GITHUB_REPOSITORY: 'agentic-delivery-lab/agentic-delivery',
      ORIGIN_REPOSITORY: origin,
      SOURCE_ISSUE: '17',
      PUBLISH_TOKEN: 'write-capable-publish-token',
      GH_TOKEN: 'write-capable-workflow-token',
      GITHUB_ACTOR: 'maintainer',
      PARTICIPANT_MODE: 'shadow',
    },
    event: { action: 'edited', issue: {}, repository: { full_name: origin } },
    fetchImpl: fixture.fetchImpl,
    config,
    reasonRoute: modelRoute('plan', 'task', 'ready-for-plan'),
  }), /requires a GitHub App token from the readOnlyIntake profile; refusing PUBLISH_TOKEN or GH_TOKEN fallback/);
  assert.equal(fixture.calls.length, 0);
});

test('active GitHub Actions intake refuses publication-token fallbacks when App credentials are missing', async () => {
  const origin = 'agentic-delivery-lab/service-a';
  const fixture = apiFixture({
    state: 'open', title: 'Task: active routing', body: 'Evaluate this route.',
    labels: [{ name: 'type:task' }, { name: 'state:requirements' }],
  }, 'write', [], origin);
  await assert.rejects(classifyAndRoute({
    env: {
      GITHUB_ACTIONS: 'true',
      GITHUB_REPOSITORY: 'agentic-delivery-lab/agentic-delivery',
      ORIGIN_REPOSITORY: origin,
      ORIGIN_REPOSITORY_ID: '777777777',
      SOURCE_ISSUE: '17',
      PUBLISH_TOKEN: 'write-capable-publish-token',
      GH_TOKEN: 'write-capable-workflow-token',
      GITHUB_ACTOR: 'maintainer',
      PARTICIPANT_MODE: 'active',
      READ_ONLY_RUN: 'false',
    },
    event: { action: 'edited', issue: {}, repository: { full_name: origin } },
    fetchImpl: fixture.fetchImpl,
    config,
    reasonRoute: modelRoute('plan', 'task', 'ready-for-plan'),
  }), /Active GitHub Actions intake requires an origin-scoped GitHub App token; refusing PUBLISH_TOKEN or GH_TOKEN fallback/);
  assert.equal(fixture.calls.length, 0);
});

test('shadow participant intake requests read-only origin App permissions', async () => {
  const origin = 'agentic-delivery-lab/service-a';
  const fixture = apiFixture({
    state: 'open', title: 'Task: shadow permissions', body: 'Evaluate this route.',
    labels: [{ name: 'type:task' }, { name: 'state:requirements' }],
  }, 'write', [], origin);
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const tokenRequests = [];
  const fetchImpl = async (url, options) => {
    if (url.endsWith('/access_tokens')) {
      tokenRequests.push(JSON.parse(options.body));
      return new Response(JSON.stringify({ token: 'shadow-origin-token', expires_at: '2099-01-01T00:00:00Z' }), { status: 201 });
    }
    return fixture.fetchImpl(url, options);
  };
  await classifyAndRoute({
    env: {
      GITHUB_REPOSITORY: 'agentic-delivery-lab/agentic-delivery',
      ORIGIN_REPOSITORY: origin,
      ORIGIN_REPOSITORY_ID: '777777777',
      CODEX_DELIVERY_APP_ID: '5011055',
      CODEX_DELIVERY_APP_PRIVATE_KEY: privateKey.export({ type: 'pkcs8', format: 'pem' }),
      CODEX_DELIVERY_APP_INSTALLATION_ID: '163255060',
      SOURCE_ISSUE: '17',
      GH_TOKEN: 'controller-token',
      GITHUB_ACTOR: 'maintainer',
      PARTICIPANT_MODE: 'shadow',
    },
    event: { action: 'edited', issue: {}, repository: { full_name: origin } },
    fetchImpl,
    config,
    reasonRoute: modelRoute('plan', 'task', 'ready-for-plan'),
  });
  assert.deepEqual(tokenRequests[0].repository_ids, [777777777]);
  assert.equal(tokenRequests[0].permissions.issues, 'read');
  assert.equal(tokenRequests[0].permissions.contents, 'read');
});

test('normal issue intake reads metadata with the registered shadow profile and performs no issue writes', async () => {
  const origin = 'agentic-delivery-lab/service-a';
  const fixture = apiFixture({
    state: 'open', title: 'Task: read-only intake', body: 'Check the organization metadata without changing this issue.',
    labels: [{ name: 'type:task' }, { name: 'state:requirements' }],
  }, 'write', [], origin);
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const tokenRequests = [];
  const graphqlRequests = [];
  const organizationFields = ['lifecycle_stage', 'readiness'].map((key) => ({
    id: config.fields[key].id,
    name: config.fields[key].name,
    dataType: 'SINGLE_SELECT',
    options: config.fields[key].options.map(({ id, name }) => ({ id, name })),
  }));
  const organizationIssueTypes = config.issue_types.map((type) => ({
    id: `IT_${type.id}`,
    name: type.native_name,
    isEnabled: true,
    pinnedFields: organizationFields,
  }));
  const issueFieldValues = [
    ['lifecycle_stage', 'planning'],
    ['readiness', 'ready'],
  ].map(([key, optionId]) => {
    const field = config.fields[key];
    const option = field.options.find((candidate) => candidate.id === optionId);
    return {
      id: `IFSV_${optionId}`,
      name: option.name,
      value: option.name,
      optionId,
      field: { id: field.id, name: field.name, dataType: 'SINGLE_SELECT' },
    };
  });
  const fetchImpl = async (url, options) => {
    if (url === 'https://api.github.com/graphql') {
      const request = JSON.parse(options.body);
      graphqlRequests.push({ ...request, headers: options.headers, method: options.method });
      return new Response(JSON.stringify({
        data: {
          repository: {
            issue: {
              id: 'I_17', number: 17, state: 'OPEN', title: 'Task: read-only intake',
              body: 'Check the organization metadata without changing this issue.',
              issueType: null, issueFieldValues: { nodes: issueFieldValues }, parent: null, subIssues: { nodes: [] },
            },
          },
          organization: {
            issueTypes: { nodes: organizationIssueTypes },
            issueFields: { nodes: organizationFields },
            pinnedIssueFields: { nodes: organizationFields },
          },
        },
      }), { status: 200 });
    }
    if (url.endsWith('/access_tokens')) {
      tokenRequests.push(JSON.parse(options.body));
      return new Response(JSON.stringify({ token: 'read-only-origin-token', expires_at: '2099-01-01T00:00:00Z' }), { status: 201 });
    }
    return fixture.fetchImpl(url, options);
  };
  const result = await classifyAndRoute({
    env: {
      GITHUB_REPOSITORY: 'agentic-delivery-lab/agentic-delivery',
      ORIGIN_REPOSITORY: origin,
      ORIGIN_REPOSITORY_ID: '777777777',
      CODEX_DELIVERY_APP_ID: '5011055',
      CODEX_DELIVERY_APP_PRIVATE_KEY: privateKey.export({ type: 'pkcs8', format: 'pem' }),
      CODEX_DELIVERY_APP_INSTALLATION_ID: '163255060',
      SOURCE_ISSUE: '17',
      GH_TOKEN: 'controller-token',
      GITHUB_ACTOR: 'maintainer',
      GITHUB_EVENT_NAME: 'issues',
      PARTICIPANT_MODE: 'shadow',
      GITHUB_GRAPHQL: 'true',
    },
    event: { action: 'edited', issue: { number: 17 }, repository: { full_name: origin } },
    fetchImpl,
    config,
    reasonRoute: async () => ({
      route: 'plan', workType: 'task', state: 'ready-for-plan',
      lifecycleStage: 'planning', readiness: 'ready', governance: [],
      orchestrationPattern: 'implementation-fresh',
      summary: 'Read the issue and organization catalog.',
      message: 'This message must not be posted during a read-only run.',
    }),
  });

  assert.equal(result.route, 'plan');
  assert.equal(result.metadata.shadow, true);
  assert.equal(result.metadata.readOnlyRun, true);
  assert.equal(result.fields.changed, false);
  assert.equal(result.fields.readOnlyRun, true);
  assert.equal(result.metadata.fieldAuthority, 'organization-issue-field');
  assert.deepEqual(result.metadata.fieldPresence, { lifecycleStage: true, readiness: true });
  assert.equal(result.metadata.lifecycleStage, 'planning');
  assert.equal(result.metadata.readiness, 'ready');
  assert.deepEqual(tokenRequests[0], {
    repository_ids: [777777777],
    permissions: {
      contents: 'read', issues: 'read', pull_requests: 'read', metadata: 'read',
      issue_fields: 'read', issue_types: 'read',
    },
  });
  assert.equal(fixture.calls.some((call) => call.method !== 'GET'), false);
  assert.equal(graphqlRequests.length, 1);
  assert.equal(graphqlRequests[0].method, 'POST');
  assert.equal(graphqlRequests[0].headers.Authorization, 'Bearer read-only-origin-token');
  assert.equal(graphqlRequests[0].headers['X-GitHub-Api-Version'], '2026-03-10');
  assert.deepEqual(graphqlRequests[0].variables, {
    owner: 'agentic-delivery-lab', name: 'service-a', number: 17, organization: 'agentic-delivery-lab',
  });
  assert.match(graphqlRequests[0].query, /issueFieldValues\(first: 100\)/);
  assert.match(graphqlRequests[0].query, /issueTypes\(first: 100\)/);
  assert.match(graphqlRequests[0].query, /pinnedIssueFields\(first: 100\)/);
  assert.match(graphqlRequests[0].query, /issueFields\(first: 100\)/);
  assert.doesNotMatch(graphqlRequests[0].query, /mutation\s/);
});

test('classifies and hands off a ready issue only after metadata reconciliation and actor authorization', async () => {
  const fixture = apiFixture({
    state: 'open', title: 'Task: implement routing', body: 'Deliver the routing harness.',
    labels: [{ name: 'type:task' }, { name: 'state:requirements' }, { name: 'team:delivery' }],
  });
  const result = await classifyAndRoute({
    env: { GITHUB_REPOSITORY: 'owner/repo', SOURCE_ISSUE: '17', GH_TOKEN: 'token', GITHUB_ACTOR: 'maintainer' },
    event: { action: 'edited', issue: {} },
    fetchImpl: fixture.fetchImpl,
    config,
    reasonRoute: modelRoute('plan', 'task', 'ready-for-plan'),
  });
  assert.equal(result.route, 'plan');
  assert.equal(result.state, 'ready-for-plan');
  assert.deepEqual(result.metadata.targetFields, {
    lifecycle_stage: 'planning',
    readiness: 'ready',
    lifecycleStageField: 'lifecycle-stage',
    readinessField: 'delivery-readiness',
  });
  assert.ok(!fixture.calls.some((call) => call.route === '/issues/17/labels' && call.method === 'PUT'));
  assert.ok(fixture.calls.some((call) => call.route === '/collaborators/maintainer/permission'));
});

test('routes a blank untyped source issue to refinement without manual labels', async () => {
  const fixture = apiFixture({ state: 'open', title: 'A new goal', body: '', labels: [] });
  const result = await classifyAndRoute({
    env: { GITHUB_REPOSITORY: 'owner/repo', SOURCE_ISSUE: '17', GH_TOKEN: 'token', GITHUB_ACTOR: 'maintainer', GITHUB_EVENT_NAME: 'issues' },
    event: { action: 'opened', issue: {} }, fetchImpl: fixture.fetchImpl, config,
    reasonRoute: modelRoute('refine', null, 'needs-triage'),
  });
  assert.equal(result.route, 'refine');
  assert.equal(result.state, 'needs-triage');
  assert.deepEqual(result.metadata.targetFields, {
    lifecycle_stage: 'intake',
    readiness: 'not-ready',
    lifecycleStageField: 'lifecycle-stage',
    readinessField: 'delivery-readiness',
  });
  assert.ok(!fixture.calls.some((call) => call.route === '/issues/17/labels' && call.method === 'PUT'));
});

test('holds live intake before model routing when organization lifecycle fields are unavailable', async () => {
  const fixture = apiFixture({ state: 'open', title: 'A new goal', body: '', labels: [] });
  const result = await classifyAndRoute({
    env: { GITHUB_REPOSITORY: 'owner/repo', SOURCE_ISSUE: '17', GH_TOKEN: 'token', GITHUB_ACTOR: 'maintainer', GITHUB_EVENT_NAME: 'issues', ISSUE_FIELD_BINDINGS_JSON: '' },
    event: { action: 'opened', issue: {} },
    fetchImpl: fixture.fetchImpl,
    graphqlImpl: async () => ({}),
    controlPlaneReader: async () => ({ organizationIssueTypes: [], organizationIssueFields: [] }),
    config,
    reasonRoute: async () => { throw new Error('Unavailable metadata must hold before model routing.'); },
  });
  assert.equal(result.route, 'hold');
  assert.match(result.metadata.reasons.join(' '), /organization issue fields are not ready/);
  assert.equal(result.metadata.routingFailure.reasonCode, 'control-plane-read-failed');
  assert.ok(!fixture.calls.some((call) => call.route.includes('/permission')));
});

test('does not refine an already-ready decomposed implementation child', async () => {
  const fixture = apiFixture({
    state: 'open', title: 'Implement: child work', body: '<!-- codex-lineage:v1 parent=17 key=implementation -->\nDeliver the child.',
    labels: [{ name: 'type:implementation' }, { name: 'state:ready-for-plan' }],
  });
  const result = await classifyAndRoute({
    env: { GITHUB_REPOSITORY: 'owner/repo', SOURCE_ISSUE: '17', GH_TOKEN: 'token', GITHUB_ACTOR: 'maintainer', GITHUB_EVENT_NAME: 'issues' },
    event: { action: 'opened', issue: {} }, fetchImpl: fixture.fetchImpl, config,
    reasonRoute: modelRoute('plan', 'implementation', 'ready-for-plan'),
  });
  assert.equal(result.route, 'plan');
  assert.equal(result.state, 'ready-for-plan');
});

test('keeps an unauthorized ready issue on hold without changing its requested state', async () => {
  const fixture = apiFixture({
    state: 'open', title: 'Task: implement routing', body: 'Deliver the routing harness.',
    labels: [{ name: 'type:task' }, { name: 'state:ready-for-plan' }],
  }, 'read');
  const result = await classifyAndRoute({
    env: { GITHUB_REPOSITORY: 'owner/repo', SOURCE_ISSUE: '17', GH_TOKEN: 'token', GITHUB_ACTOR: 'contributor' },
    event: { action: 'labeled', label: { name: 'state:ready-for-plan' }, issue: {} },
    fetchImpl: async (url, options) => {
      const route = url.replace('https://api.github.com/repos/owner/repo', '');
      if (route === '/collaborators/contributor/permission') return new Response(JSON.stringify({ permission: 'read' }), { status: 200 });
      return fixture.fetchImpl(url, options);
    },
    config,
  });
  assert.equal(result.route, 'hold');
  assert.match(result.metadata.reasons.join(' '), /repository writer/);
  assert.equal(result.state, 'ready-for-plan');
});

test('does not route a bot near-match comment to delivery', async () => {
  const fixture = apiFixture({
    state: 'open', title: 'Task: implement routing', body: 'Deliver the routing harness.',
    labels: [{ name: 'type:task' }, { name: 'state:ready-for-plan' }],
  });
  const result = await classifyAndRoute({
    env: { GITHUB_REPOSITORY: 'owner/repo', SOURCE_ISSUE: '17', GH_TOKEN: 'token', GITHUB_ACTOR: 'maintainer', GITHUB_EVENT_NAME: 'issue_comment' },
    event: {
      action: 'created', issue: {},
      repository: { owner: { login: 'owner' } },
      comment: { body: '/codex resume-malicious', user: { login: 'contributor', type: 'Bot' }, author_association: 'BOT' },
    },
    fetchImpl: fixture.fetchImpl,
    config,
    reasonRoute: modelRoute('resume', 'task', 'needs-info'),
  });
  assert.equal(result.route, 'hold');
  assert.match(result.metadata.reasons.join(' '), /non-bot/);
  assert.ok(!fixture.calls.some((call) => call.route.includes('/permission')));
});

test('uses model reasoning for comment routing instead of matching comment words', async () => {
  const issue = {
    state: 'open', title: 'Task: implement routing', body: 'Deliver the routing harness.',
    labels: [{ name: 'type:task' }, { name: 'state:in-progress' }],
    plan: { exists: true, valid: true, digest: 'a'.repeat(64) },
    session: { exists: true, resumable: true, id: '019fb023-24b8-7881-9119-509f078b610e' },
  };
  const event = (body) => ({
    action: 'created', issue: {},
    comment: { body, user: { login: 'owner', type: 'User' }, author_association: 'OWNER' },
  });
  const resumeFixture = apiFixture(issue, 'write', [{ id: 9, body: 'Publishing failed after implementation.', user: { login: 'github-actions[bot]', type: 'Bot' } }]);
  let routedIssue;
  const resumed = await classifyAndRoute({
    env: { GITHUB_REPOSITORY: 'owner/repo', SOURCE_ISSUE: '17', GH_TOKEN: 'token', GITHUB_EVENT_NAME: 'issue_comment' },
    event: event('This sentence deliberately contains no routing keyword.'),
    fetchImpl: resumeFixture.fetchImpl,
    config,
    reasonRoute: async ({ issue: issueWithConversation }) => {
      routedIssue = issueWithConversation;
      return {
        route: 'resume', workType: 'task', state: 'in-progress', lifecycleStage: 'execution', readiness: 'working', governance: [], orchestrationPattern: 'implementation-continuation',
        summary: 'The owner authorized the saved work to continue.', message: '',
      };
    },
  });
  assert.equal(resumed.route, 'resume', JSON.stringify(resumed));
  assert.equal(routedIssue.comments[0].body, 'Publishing failed after implementation.');

  const holdFixture = apiFixture(issue);
  const held = await classifyAndRoute({
    env: { GITHUB_REPOSITORY: 'owner/repo', SOURCE_ISSUE: '17', GH_TOKEN: 'token', GITHUB_EVENT_NAME: 'issue_comment' },
    event: event('Continue immediately.'),
    fetchImpl: holdFixture.fetchImpl,
    config,
    reasonRoute: async () => ({
      route: 'hold', workType: 'task', state: 'in-progress', lifecycleStage: 'execution', readiness: 'working', governance: [], orchestrationPattern: null,
      summary: 'The surrounding context says not to act yet.', message: '',
    }),
  });
  assert.equal(held.route, 'hold');
});

test('uses the runner-local saved plan and session to authorize exact continuation routing', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'issue-intake-state-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, '100', '17'), { recursive: true });
  await writeFile(path.join(root, '100', '17', 'state.json'), JSON.stringify({
    repository: 'owner/repo', issue: '17', version: 3, phase: 'implement', status: 'paused',
    events: [], tasks: [], plan: { status: 'ready' }, planDigest: 'a'.repeat(64),
    sessionId: '019fb023-24b8-7881-9119-509f078b610e',
    execution: { status: 'paused', operation: 'implement', run: null, lastFailure: null },
  }));
  const fixture = apiFixture({
    state: 'open', title: 'Task: continue routing', body: 'Continue the saved implementation.',
    labels: [{ name: 'type:task' }, { name: 'state:in-progress' }],
  }, 'write');
  const result = await classifyAndRoute({
    env: {
      GITHUB_REPOSITORY: 'owner/repo', SOURCE_ISSUE: '17', GH_TOKEN: 'token',
      GITHUB_EVENT_NAME: 'issue_comment', CODEX_DELIVERY_STATE_DIR: root,
    },
    event: {
      action: 'created', repository: { id: 100 }, issue: {},
      comment: { id: 10, body: 'Continue from the saved work.', user: { login: 'owner', type: 'User' } },
    },
    fetchImpl: fixture.fetchImpl,
    config,
    reasonRoute: async () => ({
      route: 'resume', workType: 'task', lifecycleStage: 'execution', readiness: 'working',
      governance: [], orchestrationPattern: 'implementation-continuation',
      summary: 'Resume the unchanged saved implementation.', message: '',
    }),
  });
  assert.equal(result.route, 'resume', JSON.stringify(result));
  assert.equal(result.metadata.orchestrationPattern, 'implementation-continuation');
});

test('does not route an older comment after a newer human reply', async () => {
  const fixture = apiFixture({
    state: 'open', title: 'Task: resume saved work', body: 'Continue after answering.',
    labels: [{ name: 'type:task' }, { name: 'state:in-progress' }],
  }, 'write', [
    { id: 4, body: 'First answer', user: { login: 'owner', type: 'User' } },
    { id: 5, body: 'Correction: wait', user: { login: 'owner', type: 'User' } },
  ]);
  const result = await classifyAndRoute({
    env: { GITHUB_REPOSITORY: 'owner/repo', SOURCE_ISSUE: '17', GH_TOKEN: 'token', GITHUB_EVENT_NAME: 'issue_comment' },
    event: { action: 'created', issue: {}, comment: { id: 4, body: 'First answer', user: { login: 'owner', type: 'User' } } },
    fetchImpl: fixture.fetchImpl, config,
    reasonRoute: async () => { throw new Error('The older event must not reach the model.'); },
  });
  assert.equal(result.route, 'hold');
  assert.match(result.metadata.reasons.join(' '), /newer human comment/);
  assert.ok(!fixture.calls.some((call) => call.method === 'PUT'));
});

test('preserves natural-language recovery through the intake boundary', async () => {
  const fixture = apiFixture({
    state: 'open', title: 'Task: implement routing', body: 'Deliver the routing harness.',
    labels: [{ name: 'type:task' }, { name: 'state:in-progress' }],
    plan: { exists: true, valid: true, digest: 'a'.repeat(64) },
    session: { exists: true, resumable: true, id: '019fb023-24b8-7881-9119-509f078b610e' },
  });
  const result = await classifyAndRoute({
    env: { GITHUB_REPOSITORY: 'owner/repo', SOURCE_ISSUE: '17', GH_TOKEN: 'token', GITHUB_ACTOR: 'maintainer', GITHUB_EVENT_NAME: 'issue_comment' },
    event: {
      action: 'created', issue: {},
      repository: { owner: { login: 'owner' } },
      comment: { body: 'Please continue from the saved work.', user: { login: 'owner', type: 'User' }, author_association: 'OWNER' },
    },
    fetchImpl: fixture.fetchImpl,
    config,
    reasonRoute: async () => ({
      route: 'resume', workType: 'task', lifecycleStage: 'execution', readiness: 'needs-info',
      governance: [], orchestrationPattern: 'implementation-continuation',
      summary: 'The owner authorized the saved work to continue.', message: '',
    }),
  });
  assert.equal(result.route, 'resume', JSON.stringify(result));
  assert.ok(fixture.calls.some((call) => call.route === '/collaborators/owner/permission'));
});

test('routes a repository-writer clarification answer into refinement', async () => {
  const fixture = apiFixture({
    state: 'open', title: 'Task: implement routing', body: 'Deliver the routing harness.',
    labels: [{ name: 'type:task' }, { name: 'state:needs-info' }],
  });
  const result = await classifyAndRoute({
    env: { GITHUB_REPOSITORY: 'owner/repo', SOURCE_ISSUE: '17', GH_TOKEN: 'token', GITHUB_ACTOR: 'maintainer', GITHUB_EVENT_NAME: 'issue_comment' },
    event: {
      action: 'created', issue: {},
      repository: { owner: { login: 'owner' } },
      comment: { body: 'Use the existing wording.', user: { login: 'owner', type: 'User' }, author_association: 'OWNER' },
    },
    fetchImpl: fixture.fetchImpl,
    config,
    reasonRoute: modelRoute('requirements', 'task', 'needs-info'),
  });
  assert.equal(result.route, 'requirements');
});

test('allows a writer to request a later refinement wave from a coordinating parent', async () => {
  const fixture = apiFixture({
    state: 'open', title: 'Feature: coordinate work', body: 'Use the research findings.',
    subIssues: [{ number: 18, state: 'closed' }],
    labels: [{ name: 'type:feature' }, { name: 'state:coordinating' }],
  });
  const result = await classifyAndRoute({
    env: { GITHUB_REPOSITORY: 'owner/repo', SOURCE_ISSUE: '17', GH_TOKEN: 'token', GITHUB_ACTOR: 'maintainer', GITHUB_EVENT_NAME: 'issue_comment' },
    event: {
      action: 'created', issue: {},
      comment: { body: 'The research is complete; refine the parent with those findings.', user: { login: 'owner', type: 'User' }, author_association: 'OWNER' },
    }, fetchImpl: fixture.fetchImpl, config,
    reasonRoute: modelRoute('coordinate', 'feature', 'coordinating'),
  });
  assert.equal(result.route, 'coordinate');
  assert.equal(result.state, 'coordinating');
});

test('routes a changed linked child issue to its immediate coordinating parent', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    const route = url.replace('https://api.github.com/repos/owner/repo', '');
    calls.push({ route, method: options.method });
    if (route === '/issues/42') return new Response(JSON.stringify({
      number: 42, state: 'closed', parent: { number: 17 }, body: 'Child work.', labels: [{ name: 'type:implementation' }],
    }), { status: 200 });
    if (route === '/issues/17') return new Response(JSON.stringify({
      number: 17, state: 'open', title: 'Feature: coordinate work', body: 'Deliver the result.', parent: { number: 5 }, subIssues: [{ number: 42 }],
      labels: [{ name: 'type:feature' }, { name: 'state:coordinating' }],
    }), { status: 200 });
    if (route === '/collaborators/maintainer/permission') return new Response(JSON.stringify({ permission: 'write' }), { status: 200 });
    throw new Error(`Unexpected route ${route}`);
  };
  const result = await classifyAndRoute({
    env: { GITHUB_REPOSITORY: 'owner/repo', SOURCE_ISSUE: '42', GH_TOKEN: 'token', GITHUB_TRIGGERING_ACTOR: 'maintainer', GITHUB_EVENT_NAME: 'issues' },
    event: { action: 'closed', issue: { number: 42 } }, fetchImpl, config,
  });
  assert.equal(result.issue, '17');
  assert.equal(result.route, 'coordinate');
  assert.equal(result.state, 'coordinating');
  assert.ok(calls.some((call) => call.route === '/issues/17'));
  assert.ok(!calls.some((call) => call.method === 'PUT'));
  for (const actor of ['github-actions[bot]', 'other[bot]']) {
    const result = await classifyAndRoute({
      env: { GITHUB_REPOSITORY: 'owner/repo', SOURCE_ISSUE: '42', GH_TOKEN: 'token', GITHUB_TRIGGERING_ACTOR: actor, GITHUB_EVENT_NAME: 'issues' },
      event: { action: 'closed', issue: { number: 42 } }, fetchImpl, config,
    });
    assert.notEqual(result.route, 'coordinate', actor);
  }
});

test('coordinates a native child outside the first page by its exact parent ID', async () => {
  const fields = ['lifecycle_stage', 'readiness'].map(key => ({
    id: config.fields[key].id, name: config.fields[key].name, dataType: 'SINGLE_SELECT',
    options: config.fields[key].options.map(({ id, name }) => ({ id, name })),
  }));
  const types = config.issue_types.map(type => ({ id: `IT_${type.id}`, name: type.native_name, isEnabled: true, pinnedFields: fields }));
  const values = [['lifecycle_stage', 'acceptance'], ['readiness', 'waiting']].map(([key, optionId]) => ({
    field: fields.find(field => field.id === config.fields[key].id), optionId,
    value: config.fields[key].options.find(option => option.id === optionId).name,
  }));
  for (const parentId of ['I_17', 'I_other_repository']) {
    const fetchImpl = async (url) => {
      const route = url.replace('https://api.github.com/repos/owner/repo', '');
      if (route === '/issues/142') return Response.json({ number: 142, state: 'closed', body: 'Child work.', labels: [] });
      if (route === '/issues/17') return Response.json({ number: 17, state: 'open', title: 'Coordinate work', body: 'Deliver the result.', labels: [] });
      if (route === '/collaborators/maintainer/permission') return Response.json({ permission: 'write' });
      throw new Error(`Unexpected route ${route}`);
    };
    const controlPlaneReader = async ({ issueNumber }) => ({
      organizationIssueFields: fields, organizationPinnedIssueFields: fields, organizationIssueTypes: types,
      ...(Number(issueNumber) === 142
        ? { id: 'I_142', number: 142, state: 'closed', parent: { id: parentId, number: 17 } }
        : { id: 'I_17', number: 17, state: 'open', issueType: types.find(type => type.name === 'Feature'),
          issueFieldValues: values, subIssues: Array.from({ length: 100 }, (_, index) => ({ number: index + 18 })) }),
    });
    const result = await classifyAndRoute({
      env: { GITHUB_REPOSITORY: 'owner/repo', SOURCE_ISSUE: '142', GH_TOKEN: 'token', GITHUB_TRIGGERING_ACTOR: 'maintainer', GITHUB_EVENT_NAME: 'issues' },
      event: { action: 'closed', issue: { number: 142 } }, fetchImpl, graphqlImpl: async () => ({}), controlPlaneReader, config,
    });
    assert.equal(result.route, parentId === 'I_17' ? 'coordinate' : 'hold', JSON.stringify(result));
    if (parentId === 'I_17') assert.equal(result.issue, '17');
  }
});

for (const scenario of [
  { name: 'governance rejection', stage: 'proposal-validation', reasonCode: 'routing-proposal-rejected', nextAction: 'resolve-proposal-and-governance' },
  { name: 'provider failure', stage: 'semantic-routing', reasonCode: 'semantic-routing-failed', nextAction: 'inspect-routing-and-governance' },
  { name: 'conversation read failure', stage: 'conversation-read', reasonCode: 'conversation-read-failed', nextAction: 'restore-conversation-read' },
  { name: 'shadow provider failure', shadow: true, stage: 'semantic-routing', reasonCode: 'semantic-routing-failed', nextAction: 'inspect-routing-and-governance' },
]) {
  test(`intake diagnoses ${scenario.name} without availability attribution or raw diagnostics`, async () => {
    const secret = 'SYNTHETIC_PRIVATE_DIAGNOSTIC_DO_NOT_PUBLISH';
    const fixture = apiFixture({
      state: 'open', title: 'Synthetic task', body: 'Synthetic diagnostic fixture.',
      labels: [{ name: 'type:task' }, { name: 'state:requirements' }, { name: 'adr:needed' }],
    });
    const shadowEnv = scenario.shadow ? {
      PARTICIPANT_MODE: 'shadow', ORIGIN_REPOSITORY_ID: '777777777',
      CODEX_DELIVERY_APP_ID: '5011055', CODEX_DELIVERY_APP_INSTALLATION_ID: '163255060',
      CODEX_DELIVERY_APP_PRIVATE_KEY: generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }),
    } : {};
    const result = await classifyAndRoute({
      env: { GITHUB_REPOSITORY: 'owner/repo', SOURCE_ISSUE: '17', GH_TOKEN: 'synthetic', GITHUB_ACTOR: 'maintainer', ...shadowEnv },
      event: { action: 'edited', issue: {}, repository: { full_name: 'owner/repo' } },
      config,
      fetchImpl: async (url, options) => {
        if (url.endsWith('/access_tokens')) return Response.json({ token: 'synthetic-shadow', expires_at: '2099-01-01T00:00:00Z' });
        if (scenario.stage === 'conversation-read' && url.includes('/comments?')) throw new Error(secret);
        return fixture.fetchImpl(url, options);
      },
      reasonRoute: async () => {
        if (scenario.stage === 'semantic-routing') throw Object.assign(new Error(secret), { code: 'VALIDATION_PROFILE_HOLD' });
        return { route: 'plan', workType: 'task', lifecycleStage: 'planning', readiness: 'ready',
          governance: ['adr:needed'], orchestrationPattern: 'implementation-fresh', summary: 'Synthetic plan', message: '' };
      },
    });
    assert.equal(result.route, 'hold');
    assert.deepEqual(result.metadata.routingFailure, { stage: scenario.stage, reasonCode: scenario.reasonCode, nextAction: scenario.nextAction });
    const mutations = fixture.calls.filter(({ method }) => method !== 'GET');
    assert.equal(mutations.length, scenario.shadow ? 0 : 1);
    if (!scenario.shadow) assert.equal(mutations[0].route, '/issues/17/comments');
    const outward = JSON.stringify({ result, comment: mutations[0]?.body });
    assert.doesNotMatch(outward, /after Codex is available|SYNTHETIC_PRIVATE_DIAGNOSTIC_DO_NOT_PUBLISH/);
    assert.match(outward, /No issue fields changed/);
    if (scenario.stage !== 'conversation-read') assert.match(outward, /governance/);
  });
}

async function runUntypedReadbackFixture(mismatch = null, workType = 'task', route = 'plan', state = 'ready-for-plan', options = {}) {
  const fixture = apiFixture({ state: 'open', title: 'Deliver routing', body: options.body ?? 'Implement the approved routing plan.', labels: [] }, options.permission ?? 'write');
  const fields = ['lifecycle_stage', 'readiness'].map((key) => ({
    id: config.fields[key].id, name: config.fields[key].name, dataType: 'SINGLE_SELECT',
    options: config.fields[key].options.map(({ id, name }) => ({ id, name })),
  }));
  const types = config.issue_types.map((type) => ({
    id: 'IT_' + type.id, name: type.native_name, isEnabled: true, pinnedFields: fields,
  }));
  let issueType = null;
  let values = [];
  const operations = [];
  const graphql = async (query, variables) => {
    if (query.includes('mutation UpdateIssueType')) {
      operations.push('assign-type');
      if (mismatch !== 'type') issueType = types.find((type) => type.id === variables.input.issueTypeId);
      return { updateIssueIssueType: { issue: { id: 'I_17', issueType } } };
    }
    if (query.includes('mutation SetIssueFields')) {
      operations.push('set-fields');
      if (mismatch !== 'fields') values = variables.input.issueFields.map(({ fieldId, singleSelectOptionId }) => {
        const field = fields.find((candidate) => candidate.id === fieldId);
        const option = field.options.find((candidate) => candidate.id === singleSelectOptionId);
        return { field, optionId: option.id, value: option.name, name: option.name };
      });
      return { setIssueFieldValue: { issue: { id: 'I_17' } } };
    }
    operations.push('read');
    return {
      repository: { issue: { id: 'I_17', number: 17, state: 'OPEN', issueType, issueFieldValues: { nodes: values }, parent: null, subIssues: { nodes: [] } } },
      organization: { issueTypes: { nodes: types }, issueFields: { nodes: fields }, pinnedIssueFields: { nodes: fields } },
    };
  };
  const result = await classifyAndRoute({
    env: { GITHUB_REPOSITORY: 'owner/repo', SOURCE_ISSUE: '17', GH_TOKEN: 'token', GITHUB_ACTOR: options.actor ?? 'maintainer', GITHUB_TRIGGERING_ACTOR: options.triggeringActor ?? options.actor ?? 'maintainer', GITHUB_EVENT_NAME: 'issues' },
    event: { action: 'opened', issue: { number: 17 } },
    fetchImpl: fixture.fetchImpl, graphqlImpl: graphql, config,
    reasonRoute: modelRoute(route, workType, state),
  });
  return { result, operations, issueType, values, calls: fixture.calls };
}

test('a generated child waits for its native parent before any classification write', async () => {
  const { result, operations } = await runUntypedReadbackFixture(null, 'task', 'plan', 'ready-for-plan', {
    body: '<!-- codex-lineage:v1 parent=8 key=task -->\nChild work',
  });
  assert.equal(result.route, 'hold');
  assert.deepEqual(operations, ['read']);
});

test('only a typed, bot-created and natively linked child can use the automation exception', async () => {
  const bot = 'agentic-delivery-lab-invoker-7f3a[bot]';
  const fields = ['lifecycle_stage', 'readiness'].map(key => ({ id: config.fields[key].id, name: config.fields[key].name,
    dataType: 'SINGLE_SELECT', options: config.fields[key].options.map(({ id, name }) => ({ id, name })) }));
  const types = config.issue_types.map(type => ({ id: `IT_${type.id}`, name: type.native_name, isEnabled: true, pinnedFields: fields }));
  for (const scenario of [{}, { author: 'someone' }, { parentId: 'other' }, { action: 'opened' }, { actor: 'other[bot]' }]) {
    let routed = false;
    const fetchImpl = async (url) => {
      if (url.endsWith('/issues/142')) return Response.json({ number: 142, state: 'open', user: { login: scenario.author ?? bot },
        body: '<!-- codex-lineage:v1 parent=17 key=task -->\nChild work.', labels: [] });
      if (url.includes('/comments')) return Response.json([]);
      if (url.includes('/collaborators/')) return Response.json({}, { status: 404 });
      throw new Error(`Unexpected request ${url}`);
    };
    const controlPlaneReader = async ({ issueNumber }) => ({ organizationIssueFields: fields, organizationPinnedIssueFields: fields,
      organizationIssueTypes: types, ...(Number(issueNumber) === 142
        ? { id: 'I_142', state: 'open', issueType: { name: 'Task' }, parent: { number: 17, id: scenario.parentId ?? 'I_17' } }
        : { id: 'I_17', state: 'open', issueType: { name: 'Feature' } }) });
    await classifyAndRoute({ env: { GITHUB_REPOSITORY: 'owner/repo', SOURCE_ISSUE: '142', GH_TOKEN: 'token',
      GITHUB_ACTOR: bot, GITHUB_TRIGGERING_ACTOR: scenario.actor ?? bot, GITHUB_EVENT_NAME: 'issues' },
      event: { action: scenario.action ?? 'typed', issue: { number: 142 } }, fetchImpl, graphqlImpl: async () => ({}),
      controlPlaneReader, config, reasonRoute: async () => { routed = true; throw new Error('test stops routing'); } });
    assert.equal(routed, Object.keys(scenario).length === 0, JSON.stringify(scenario));
  }
});

test('assigns an untyped issue and verifies native type before writing and verifying lifecycle fields', async () => {
  const { result, operations, issueType, values } = await runUntypedReadbackFixture();
  assert.equal(result.route, 'plan', JSON.stringify(result.metadata.reasons));
  assert.deepEqual(operations, ['read', 'assign-type', 'read', 'set-fields', 'read']);
  assert.equal(issueType.id, 'IT_task');
  assert.equal(values.length, 2);
});

test('holds before field writes when native type readback is uncertain', async () => {
  const { result, operations } = await runUntypedReadbackFixture('type');
  assert.equal(result.route, 'hold');
  assert.deepEqual(operations, ['read', 'assign-type', 'read']);
  assert.match(result.metadata.reasons.join(' '), /readback did not match/i);
  assert.match(result.metadata.reasons.join(' '), /type may have changed/i);
});

test('holds delivery when field readback is uncertain', async () => {
  const { result, operations } = await runUntypedReadbackFixture('fields');
  assert.equal(result.route, 'hold');
  assert.deepEqual(operations, ['read', 'assign-type', 'read', 'set-fields', 'read']);
  assert.match(result.metadata.reasons.join(' '), /readback did not match/i);
  assert.match(result.metadata.reasons.join(' '), /fields may have changed/i);
});

test('assigns the native name when the configured display name differs', async () => {
  const { result, issueType, operations } = await runUntypedReadbackFixture(null, 'feature');
  assert.equal(result.route, 'plan', JSON.stringify(result.metadata.reasons));
  assert.equal(issueType.name, 'Feature');
  assert.deepEqual(operations, ['read', 'assign-type', 'read', 'set-fields', 'read']);
});

test('classifies an untyped architecture request before handing it to architecture', async () => {
  const { result, operations, issueType, values } = await runUntypedReadbackFixture(null, 'architecture', 'architecture', 'decision-needed');
  assert.equal(result.route, 'architecture', JSON.stringify(result.metadata.reasons));
  assert.equal(issueType.name, 'Architecture Decision');
  assert.deepEqual(operations, ['read', 'assign-type', 'read', 'set-fields', 'read']);
  assert.equal(values.length, 2);
  assert.equal(result.metadata.lifecycleStage, 'decision');
  assert.equal(result.metadata.readiness, 'needs-info');
});
