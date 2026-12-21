import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { parse } from 'yaml';
import { boundedCronFetch, boundedFetch, cronStatusReporter, followUp, inspectExhaustedDeliveries, inspectReceiptDisposition, inspectRecovery, inspectRecoverySummary, inspectUnlinkedSourceIssues, prepareOneReplay, recoverMismatchedArchive, validateCanaryDelivery, validateManualCronOwner, validateRecoveryContext } from '../../scripts/recover-issue-60-reconciliation.mjs';

test('unlinked source verification omits source identities and holds unavailable reads', async () => {
  const rows = [
    { guid: 'one', origin_repository: 'private/repo', origin_repository_id: '123', source_issue_number: 4, extra_secret: 'hidden' },
    { guid: 'two', origin_repository: 'private/repo', origin_repository_id: '123', source_issue_number: 5 },
    { guid: 'three', origin_repository: '../bad', origin_repository_id: '123', source_issue_number: 6 },
  ];
  let calls = 0;
  const result = await inspectUnlinkedSourceIssues(rows, {}, async ({ identity }) => {
    calls += 1;
    if (identity.sourceIssueNumber === 5) throw new Error('unavailable');
    return 'closed';
  });
  assert.equal(calls, 2);
  assert.deepEqual(result, [
    { guid: 'one', closed_verified: true, source_readback: 'closed' },
    { guid: 'two', closed_verified: false, source_readback: 'source-unavailable' },
    { guid: 'three', closed_verified: false, source_readback: 'invalid-identity' },
  ]);
  await assert.rejects(inspectUnlinkedSourceIssues(Array(21).fill({}), {}), /exceeds its bound/);
  let batchCalls = 0;
  const batch = await inspectUnlinkedSourceIssues(Array(5).fill(rows[0]), {}, async () => { batchCalls += 1; return 'closed'; });
  assert.equal(batchCalls, 4);
  assert.equal(batch[4].closed_verified, null);
});

test('receipt disposition reads only and reports counts without source identities', async () => {
  const rows = [
    { status: 'retryable', origin_repository: 'private/repo', origin_repository_id: '123', source_issue_number: 4, controller_commit: 'a'.repeat(40) },
    { status: 'running', origin_repository: 'private/repo', origin_repository_id: '123', source_issue_number: 5, controller_commit: 'b'.repeat(40) },
    { status: 'retryable', origin_repository: null, origin_repository_id: null, source_issue_number: null, controller_commit: null },
  ];
  const sql = () => 'query';
  sql.transaction = async (queries, options) => {
    assert.equal(options.readOnly, true);
    assert.equal(queries.length, 1);
    return [rows];
  };
  const registry = { valid: true, participants: new Map([['123', { expectedFullName: 'private/repo', controller: { commit: 'a'.repeat(40) } }]]) };
  const result = await inspectReceiptDisposition(sql, { env: {}, registry, verify: async ({ identity }) => identity.sourceIssueNumber === 4 ? 'closed' : 'open' });
  assert.deepEqual(result, { total: 3, source: { closed: 1, open: 1, 'invalid-identity': 1 },
    controller_pin: { current: 1, different: 1, unverified: 1 }, status: { retryable: 2, running: 1 } });
  let time = 0;
  rows.push(rows[0], rows[0]);
  const partial = await inspectReceiptDisposition(sql, { env: {}, registry, now: () => time,
    verify: async () => { time = 160_000; return 'closed'; } });
  assert.equal(partial.source.closed, 3);
  assert.equal(partial.source['invalid-identity'], 1);
  assert.equal(partial.source['not-inspected'], 1);
  const requests = [];
  await inspectReceiptDisposition(sql, { env: {}, registry, now: () => 0,
    fetchImpl: async (url, options) => { requests.push(options); return {}; },
    verify: async ({ fetchImpl }) => {
      await fetchImpl('https://api.github.com/read', { method: 'GET' });
      await fetchImpl('https://api.github.com/installation/token', { method: 'DELETE' });
      return 'closed';
    } });
  assert.ok(requests.filter(request => request.method === 'GET').every(request => request.signal instanceof AbortSignal));
  assert.ok(requests.filter(request => request.method === 'DELETE').every(request => request.signal === undefined));
  rows.push(...Array(16).fill(rows[0]));
  await assert.rejects(inspectReceiptDisposition(sql, { env: {}, registry }), /exceeds its bound/);
});

test('manual cron emits only a bounded status before later failures', async () => {
  const lines = [];
  const reporter = cronStatusReporter(line => lines.push(line));
  await assert.rejects(async () => {
    reporter.record(429);
    throw new Error('readback unavailable');
  });
  reporter.record(200);
  reporter.record('sensitive');
  assert.deepEqual(reporter.statuses, [429]);
  assert.deepEqual(lines.map(JSON.parse), [{ event: 'manual_cron_redelivery_status', http_status: 429 }]);
});

test('manual cron requires the owner and bounds GitHub writes to one redelivery', async () => {
  const owner = { GITHUB_ACTOR_ID: '14937399', GITHUB_ACTOR: 'sjefsharp',
    GITHUB_TRIGGERING_ACTOR: 'sjefsharp', CODEX_DELIVERY_APP_ID: '5011055' };
  assert.doesNotThrow(() => validateManualCronOwner(owner));
  for (const key of Object.keys(owner)) {
    assert.throws(() => validateManualCronOwner({ ...owner, [key]: 'other' }));
  }
  const calls = [];
  const statuses = [];
  const guarded = boundedCronFetch({ onRedeliveryStatus: status => statuses.push(status),
    fetchImpl: async (url, options) => {
      calls.push({ url, options }); return { ok: false, status: 422 };
    } });
  const history = 'https://api.github.com/app/hook/deliveries';
  await guarded(history);
  await guarded(history + '/123/attempts', { method: 'POST' });
  await assert.rejects(guarded(history + '/124/attempts', { method: 'POST' }));
  await assert.rejects(guarded('https://example.com/app/hook/deliveries'));
  await assert.rejects(guarded(history + '/123', { method: 'POST' }));
  await assert.rejects(guarded(history, { method: 'DELETE' }));
  assert.equal(calls.length, 2);
  assert.deepEqual(statuses, [422]);
  assert.ok(calls.every(call => call.options.redirect === 'error'));
});

const guid = '12345678-1234-4234-8234-123456789012';
const id = '3847041198202052608';
const env = { GITHUB_REF: 'refs/heads/main', GITHUB_REPOSITORY_ID: '1358455028', CODEX_DELIVERY_APP_INSTALLATION_ID: '163255060',
  GITHUB_RUN_ID: '123', GITHUB_SHA: 'a'.repeat(40), GITHUB_ACTOR: 'operator', GITHUB_REPOSITORY: 'agentic-delivery-lab/agentic-delivery', CODEX_DELIVERY_APP_ID: '123456' };
const participant = { expectedFullName: env.GITHUB_REPOSITORY, mode: 'shadow', events: ['issue_comment'] };
const registry = { valid: true, participants: new Map([['1358455028', participant], ['2', { ...participant, expectedFullName: 'agentic-delivery-lab/.github' }]]) };
const delivery = { delivered_at: new Date(Date.now() - 60_000).toISOString(), guid, id, installation_id: '163255060', event: 'issue_comment', request: { payload: { issue: { number: 62 }, repository: { id: '1358455028', full_name: env.GITHUB_REPOSITORY } } } };
const validate = (value, selectedRegistry = registry) => validateCanaryDelivery(value, { guid, deliveryId: id, registry: selectedRegistry, centralRepositoryId: env.GITHUB_REPOSITORY_ID });

test('recovery identity requires main, native central repository ID and correct installation', () => {
  for (const mode of ['inspect', 'inspect_summary', 'inspect_disposition', 'inspect_exhausted', 'inspect_mismatched_attempts', 'preview_mismatched_archive', 'apply_mismatched_archive', 'scan', 'replay_one']) validateRecoveryContext(env, mode);
  for (const change of [{ GITHUB_REF: 'refs/heads/feature' }, { GITHUB_REPOSITORY_ID: '2' }, { CODEX_DELIVERY_APP_INSTALLATION_ID: '2' }]) {
    assert.throws(() => validateRecoveryContext({ ...env, ...change }, 'scan'));
  }
  assert.throws(() => validateRecoveryContext(env, 'apply'));
});

test('fresh delivery identity only admits the exact enrolled recovery canaries', () => {
  validate(delivery);
  validate({ ...delivery, request: { payload: { issue: { number: 11 }, repository: { id: '2', full_name: 'agentic-delivery-lab/.github' } } } });
  for (const change of [{ guid: 'wrong' }, { id: '3847041198202052609' }, { installation_id: '2' }, { event: 'issues' }, { event: 'pull_request' },
    { request: { payload: { pull_request: { number: 62 }, repository: delivery.request.payload.repository } } },
    { request: { payload: { ...delivery.request.payload, issue: { number: 62, pull_request: {} } } } },
    { request: { payload: { ...delivery.request.payload, issue: { number: 60 } } } },
    { request: { payload: { ...delivery.request.payload, repository: { id: '1358455028', full_name: 'another/repo' } } } }]) {
    assert.throws(() => validate({ ...delivery, ...change }));
  }
  assert.throws(() => validate(delivery, { ...registry, valid: false }));
  assert.throws(() => validate(delivery, { ...registry, participants: new Map([['1358455028', { ...participant, mode: 'disabled' }]]) }));
});

test('bounded fetch prohibits scan POSTs, foreign endpoints, wrong targets and a second replay', async () => {
  const calls = [];
  const fetchImpl = async (...args) => { calls.push(args); return { ok: true }; };
  const scan = boundedFetch({ fetchImpl });
  await scan('https://api.github.com/app/hook/deliveries?per_page=100');
  await assert.rejects(scan(`https://api.github.com/app/hook/deliveries/${id}/attempts`, { method: 'POST' }));
  const replay = boundedFetch({ fetchImpl, targetId: id });
  for (const url of ['https://example.com/app/hook/deliveries', 'https://api.github.com/repos/a/b/issues', 'https://user@api.github.com/app/hook/deliveries']) await assert.rejects(replay(url));
  await assert.rejects(replay('https://api.github.com/app/hook/deliveries/1/attempts', { method: 'POST' }));
  await replay(`https://api.github.com/app/hook/deliveries/${id}/attempts`, { method: 'POST' });
  await assert.rejects(replay(`https://api.github.com/app/hook/deliveries/${id}/attempts`, { method: 'POST' }));
  assert.equal(calls.length, 2);
});

function recordingSql(results) {
  const calls = [];
  const sql = (strings, ...values) => { const query = { statement: strings.join('?'), values }; calls.push(query); return Promise.resolve(results ?? [{ id }]); };
  sql.query = (statement, values) => { const query = { statement, values }; calls.push(query); return query; };
  sql.transaction = async (queries, options) => { calls.push({ queries, options }); return [[], [], [], [{ delivery_guid: guid }]]; };
  return { sql, calls };
}

test('one replay preparation preserves exact 64-bit IDs and snapshots before a serializable targeted requeue', async () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
  const { sql, calls } = recordingSql();
  const raw = JSON.stringify(delivery).replace(`"id":"${id}"`, `"id":${id}`);
  const chosen = await prepareOneReplay(sql, { ...env, CODEX_DELIVERY_APP_PRIVATE_KEY: privateKey }, guid,
    async (url, options) => { assert.equal(url, `https://api.github.com/app/hook/deliveries/${id}`); assert.notEqual(options.method, 'POST'); return { ok: true, text: async () => raw }; }, async () => registry);
  assert.equal(chosen, id);
  const operation = calls.find((call) => call.statement?.startsWith('WITH candidates'));
  assert.deepEqual(operation.values.slice(0, 4), [`163255060:${guid}`, guid, id, '123']);
  assert.equal(JSON.parse(operation.values[4]).repository_id, '1358455028');
  assert.match(operation.statement, /FOR UPDATE OF q, c/);
  assert.match(operation.statement, /github_delivery_id = \$3::bigint/);
  assert.match(operation.statement, /c.github_delivery_id::text = \$3/);
  assert.doesNotMatch(operation.statement, /q.github_delivery_id::text = \$3/);
  assert.match(operation.statement, /queue_before, receipt_before/);
  assert.equal(calls.at(-1).options.isolationLevel, 'Serializable');
  const expired = recordingSql();
  await assert.rejects(prepareOneReplay(expired.sql, { ...env, CODEX_DELIVERY_APP_PRIVATE_KEY: privateKey }, guid,
    async () => ({ ok: true, text: async () => JSON.stringify({ ...delivery, delivered_at: new Date(Date.now() - 3 * 24 * 60 * 60_000).toISOString() }) }), async () => registry));
  assert.equal(expired.calls.length, 1, 'Old delivery rejection must precede any audit, DDL or counter reset.');

});

test('ineligible or unavailable receipt preparation cannot create audit or reset counters', async () => {
  const { sql, calls } = recordingSql([]);
  await assert.rejects(prepareOneReplay(sql, env, guid, async () => assert.fail('No API expected.')));
  assert.equal(calls.length, 1);
  assert.doesNotMatch(calls[0].statement, /UPDATE|INSERT/);
});

test('independent recovery inspection uses a read-only repeatable snapshot and reports archive guard', async () => {
  const { sql, calls } = recordingSql();
  sql.transaction = async (queries, options) => { assert.equal(options.readOnly, true); assert.equal(options.isolationLevel, 'RepeatableRead'); return [[{ count: '161' }], [], [], [], [{ archive_guard_enabled: true }], []]; };
  const inspected = await inspectRecovery(sql, { includeUnlinked: true });
  assert.equal(inspected.archived, '161');
  assert.equal(inspected.archive_guard_enabled, true);
  assert.equal(calls.length, 6);
  assert.ok(calls.every((call) => call.statement.startsWith('SELECT')));
  const receipts = calls.find((call) => call.statement.includes('FROM public.webhook_controller_receipts c'));
  assert.match(receipts.statement, /source_attributed/);
  assert.match(receipts.statement, /webhook_redelivery_archive/);
  assert.match(receipts.statement, /webhook_reconciler_observations/);
  assert.match(receipts.statement, /webhook_redelivery_requests/);
  assert.match(receipts.statement, /c\.github_delivery_id IS NULL/);
  assert.deepEqual(inspected.unlinked_receipts, []);
});

test('ordinary recovery readback does not expose the unlinked receipt sample', async () => {
  const { sql, calls } = recordingSql();
  sql.transaction = async (queries) => { assert.equal(queries.length, 5); return [[{ count: '0' }], [], [], [], [{ archive_guard_enabled: true }]]; };
  const inspected = await inspectRecovery(sql);
  assert.equal('unlinked_receipts' in inspected, false);
  assert.equal(calls.length, 5);
});

test('receipt summary reports only aggregate recovery state from a read-only snapshot', async () => {
  const { sql, calls } = recordingSql();
  let queries;
  sql.transaction = async (selected, options) => {
    queries = selected;
    assert.equal(options.readOnly, true);
    assert.equal(options.isolationLevel, 'RepeatableRead');
    return [
      [{ status: 'completed', count: '42' }, { status: 'retryable', count: '6' }],
      [{ attempt_count: 2, count: '3' }, { attempt_count: 5, count: '3' }],
      [{ request_status: 'archived', count: '163' }],
      [{ checkpoint_at: '2026-12-16T00:08:57.532Z', updated_at: '2026-12-16T00:08:57.532Z', scan_pending: false }],
      [{ count: '163' }],
      [{ archive_guard_enabled: true }],
    ];
  };
  const inspected = await inspectRecoverySummary(sql);
  assert.deepEqual(inspected, {
    archived: '163', archive_guard_enabled: true, non_completed_receipt_count: '6',
    queue_status_counts: [{ status: 'archived', count: '163' }],
    receipt_status_counts: [{ status: 'completed', count: '42' }, { status: 'retryable', count: '6' }],
    retryable_receipt_attempt_counts: [{ attempt_count: 2, count: '3' }, { attempt_count: 5, count: '3' }],
    scan: { checkpoint_at: '2026-12-16T00:08:57.532Z', updated_at: '2026-12-16T00:08:57.532Z', scan_pending: false },
    total_receipt_count: '48',
  });
  assert.equal(queries.length, 6);
  assert.equal(calls.length, 6);
  assert.ok(calls.every(call => call.statement.startsWith('SELECT')));
  assert.doesNotMatch(calls.map(call => call.statement).join('\n'), /delivery_guid|delivery_id|replay_key|payload/i);
  assert.doesNotMatch(JSON.stringify(inspected), /guid|delivery_id|replay_key|12345678-1234/);
  const followUpSummary = await followUp({ env: { ...env, AGENTIC_DELIVERY_REPLAY_DATABASE_URL: 'postgres://readonly.example/receipts' },
    mode: 'inspect_summary', sql, fetchImpl: async () => assert.fail('Aggregate receipt inspection must not call GitHub.') });
  assert.equal(followUpSummary.mode, 'inspect_summary');
  assert.equal(followUpSummary.non_completed_receipt_count, '6');
  assert.deepEqual(followUpSummary.retryable_receipt_attempt_counts, [
    { attempt_count: 2, count: '3' }, { attempt_count: 5, count: '3' },
  ]);
});

test('receipt summary holds when retryable attempt buckets do not reconcile to the status total', async () => {
  const { sql } = recordingSql();
  sql.transaction = async () => [
    [{ status: 'retryable', count: '2' }],
    [{ attempt_count: 1, count: '1' }],
    [], [], [], [],
  ];
  await assert.rejects(inspectRecoverySummary(sql), /attempt summary is incomplete/);
});

test('all secret-bearing follow-up modes are main-only, mutually exclusive and serialized with archive', async () => {
  const workflow = parse(await readFile(new URL('../../.github/workflows/self-hosted-runner-smoke.yml', import.meta.url), 'utf8'));
  const job = workflow.jobs['reconciliation-followup'];
  assert.match(job.if, /github.ref == 'refs\/heads\/main'/);
  assert.match(job.if, /inputs.reconciliation_recovery == 'disabled'/);
  assert.equal(job.concurrency.group, workflow.jobs['reconciliation-recovery'].concurrency.group);
  assert.equal(job['timeout-minutes'], 7, 'The validated delivery-age margin covers the job timeout.');
  assert.equal(workflow.on.workflow_dispatch.inputs.reconciliation_followup.default, 'disabled');
  for (const mode of ['inspect_summary', 'inspect_mismatched_attempts', 'preview_mismatched_archive', 'apply_mismatched_archive']) {
    assert.ok(workflow.on.workflow_dispatch.inputs.reconciliation_followup.options.includes(mode));
  }
  assert.equal(workflow.on.workflow_dispatch.inputs.recovery_archive_sha256.default, '');
  assert.equal(job.steps.filter((step) => step.env?.CODEX_DELIVERY_APP_PRIVATE_KEY).length, 1);
  assert.ok(job.steps.every((step) => !String(step.run).includes('codex-preflight')));
});


test('delivery age must remain within three days with a seven-minute execution margin', () => {
  const now = Date.now();
  for (const delivered_at of [undefined, 'invalid', new Date(now + 1).toISOString(),
    new Date(now - 3 * 24 * 60 * 60_000).toISOString(), new Date(now - (3 * 24 * 60 - 7) * 60_000).toISOString()]) {
    assert.throws(() => validateCanaryDelivery({ ...delivery, delivered_at }, { guid, deliveryId: id, registry,
      centralRepositoryId: env.GITHUB_REPOSITORY_ID, now }));
  }
  validateCanaryDelivery({ ...delivery, delivered_at: new Date(now - (3 * 24 * 60 - 8) * 60_000).toISOString() },
    { guid, deliveryId: id, registry, centralRepositoryId: env.GITHUB_REPOSITORY_ID, now });
});

test('full follow-up composes audit preparation, exact target selection and one POST; scan sends zero', async () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
  for (const mode of ['scan', 'replay_one']) {
    const statements = [];
    const sql = (strings, ...values) => sql.query(strings.join('?'), values);
    sql.query = async (statement, values) => {
      statements.push({ statement, values });
      if (statement.includes('webhook_redelivery_archive') && statement.startsWith('SELECT count')) return [{ count: '161' }];
      if (statement.includes('pg_trigger')) return [{ archive_guard_enabled: true }];
      if (statement.startsWith('SELECT github_delivery_id::text AS id')) return [{ id }];
      if (statement.startsWith('WITH candidates')) return [{ delivery_guid: guid }];
      if (statement.startsWith('SELECT delivery_guid, github_delivery_id::text')) {
        assert.deepEqual(values, [guid, id]);
        return [{ delivery_guid: guid, github_delivery_id: id, attempt_count: 0 }];
      }
      return [];
    };
    sql.transaction = async (queries) => Promise.all(queries);
    const observations = new Map();
    const receipts = [{ replay_key: `163255060:${guid}`, github_delivery_id: id, attempt_count: 0, status: 'pending' }];
    let claims = 0;
    const store = {
      async reconcilerCheckpoint() { return null; },
      async mergeReconcilerObservations(values) { for (const value of values) observations.set(value.guid, { delivery_guid: value.guid,
        newest_delivery_at: value.deliveredAt, newest_delivery_id: value.deliveryId, has_success: value.hasSuccess, installation_id: value.installationId }); },
      async reconcilerObservations() { return [...observations.values()]; },
      async dueControllerReceipts() { return receipts; },
      async linkGithubDeliveries() {}, async queueRedeliveryRequests() {},
      async completeRedelivery() {},
      async claimRedeliveryRequest(selectedGuid, selectedId) { assert.equal(selectedGuid, guid); assert.equal(selectedId, id); claims += 1; return { claimed: true }; },
      async markRedeliveryAccepted() {},
      async exhaustExpiredRedeliveryRequests() { return 0; },
      async hasPendingRedeliveryRequests() { return true; },
      async advanceReconcilerCheckpoint() { assert.fail('Pending receipt must hold the checkpoint.'); },
      async dueRedeliveryRequests() { assert.fail('Scan must select no replay; targeted mode must override selection.'); },
    };
    const posts = [];
    const result = await followUp({ env: { ...env, CODEX_DELIVERY_APP_PRIVATE_KEY: privateKey,
      AGENTIC_DELIVERY_REPLAY_DATABASE_URL: 'postgresql://fixture:fixture@localhost/recovery_test' }, mode, guid, sql, store,
      fetchImpl: async (url, options) => {
        assert.equal(options.redirect, 'error');
        if (options.method === 'POST') { posts.push(url); return { ok: true, status: 202, headers: { get() { return null; } } }; }
        const payload = url.endsWith(`/${id}`) ? delivery : [
          { id, guid, delivered_at: delivery.delivered_at, status: 'OK', installation_id: '163255060' },
          { id: '3847041198202052609', guid: '22345678-1234-4234-8234-123456789012', delivered_at: delivery.delivered_at, status: 'FAIL', installation_id: '163255060' },
        ];
        return { ok: true, status: 200, headers: { get() { return null; } }, text: async () => JSON.stringify(payload) };
      } });
    assert.equal(result.result.redelivery_requests, mode === 'scan' ? 0 : 1);
    assert.equal(claims, mode === 'scan' ? 0 : 1);
    assert.deepEqual(posts, mode === 'scan' ? [] : [`https://api.github.com/app/hook/deliveries/${id}/attempts`]);
    assert.equal(statements.filter(({ statement }) => statement.startsWith('WITH candidates')).length, mode === 'scan' ? 0 : 1);
    assert.equal(result.after.archive_guard_enabled, true);
  }
});

test('exhausted inspection reads bounded state and emits only aggregate absence evidence', async () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
  const sql = (strings, ...values) => {
    assert.match(strings.join('?'), /SELECT.*delivery_guid/s);
    assert.deepEqual(values, [11]);
    return {};
  };
  sql.transaction = async (queries, options) => {
    assert.equal(queries.length, 1);
    assert.equal(options.readOnly, true);
    const candidate = { delivery_guid: guid, stored_delivery_id: id, observed_delivery_id: id,
      observation_installation_id: env.CODEX_DELIVERY_APP_INSTALLATION_ID, has_success: false, has_observation: true, has_receipt: false };
    return [[candidate, { ...candidate, has_receipt: true }, { ...candidate, observed_delivery_id: '42' }]];
  };
  const observations = [[], [{ guid: '22345678-1234-4234-8234-123456789012' }]];
  const checked = [];
  const inspectionEnv = { ...env, CODEX_DELIVERY_APP_ID: '5011055', CODEX_DELIVERY_APP_PRIVATE_KEY: privateKey };
  const installation = { id: 163255060, app_id: 5011055, target_type: 'Organization',
    target_id: 327861320, suspended_at: null };
  const installationUrl = 'https://api.github.com/app/installations/163255060';
  const report = await inspectExhaustedDeliveries(sql, inspectionEnv,
    async (url, options) => {
      assert.equal(options.redirect, 'error');
      assert.equal(options.method ?? 'GET', 'GET');
      if (url === installationUrl) return new Response(JSON.stringify(installation));
      checked.push(url);
      const next = checked.length === 1 ? { link: '<https://api.github.com/app/hook/deliveries?cursor=next>; rel="next"' } : {};
      return new Response(JSON.stringify(observations.shift()), { headers: next });
    });
  assert.equal(checked.length, 2);
  assert.equal(report.exhausted, 3);
  assert.equal(report.with_receipt, 1);
  assert.equal(report.absent_from_history, 1);
  assert.deepEqual(report.observation_gaps, { with_controller_receipt: 1, different_observation_delivery_id: 1 });
  assert.match(report.candidate_snapshot_sha256, /^[0-9a-f]{64}$/);
  assert.ok(!JSON.stringify(report).includes(guid));
  assert.ok(!JSON.stringify(report).includes(id));
  await assert.rejects(inspectExhaustedDeliveries(sql, inspectionEnv,
    async (url) => new Response(JSON.stringify(url === installationUrl ? installation : [{ guid }]))),
  /available in fresh history/);
  const wrongInstallationCalls = [];
  await assert.rejects(inspectExhaustedDeliveries(sql, inspectionEnv, async (url) => {
    wrongInstallationCalls.push(url);
    return new Response(JSON.stringify({ ...installation, app_id: 123 }));
  }), /installation could not be verified/);
  assert.deepEqual(wrongInstallationCalls, [installationUrl]);
});

test('exhausted inspection holds on an incomplete local inventory before using GitHub', async () => {
  const sql = () => ({});
  sql.transaction = async () => [Array(11).fill({})];
  await assert.rejects(inspectExhaustedDeliveries(sql, env,
    async () => assert.fail('Out-of-bound inventory must not call GitHub.')), /exceeds the inspection bound/);
});

test('exhausted inspection explains unmatched records without querying GitHub', async () => {
  const clean = { delivery_guid: guid, stored_delivery_id: id, observed_delivery_id: id,
    observation_installation_id: env.CODEX_DELIVERY_APP_INSTALLATION_ID, has_success: false,
    has_observation: true, has_receipt: false };
  const rows = [
    { ...clean, has_observation: false },
    { ...clean, has_success: true },
    { ...clean, has_success: null },
    { ...clean, observation_installation_id: null },
    { ...clean, observation_installation_id: '42' },
    { ...clean, stored_delivery_id: 'invalid' },
    { ...clean, observed_delivery_id: null },
    { ...clean, observed_delivery_id: '42' },
  ];
  const sql = () => ({});
  sql.transaction = async () => [rows];
  const report = await inspectExhaustedDeliveries(sql, env,
    async () => assert.fail('Unmatched records must not reach GitHub history.'));
  assert.deepEqual(report, {
    exhausted: 8, with_receipt: 0, matched_without_receipt: 0,
    observation_gaps: {
      missing_observation: 1, successful_observation: 1, unknown_observation_outcome: 1,
      missing_observation_installation: 1, different_observation_installation: 1,
      invalid_queue_identity: 1, invalid_observation_delivery_id: 1, different_observation_delivery_id: 1,
    },
  });
});

test('mismatched attempts require exact reads and complete history under the verified App', async () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
  const observedId = '3847041198202052609';
  const installation = { id: 163255060, app_id: 5011055, target_type: 'Organization',
    target_id: 327861320, suspended_at: null };
  const row = { delivery_guid: guid, stored_delivery_id: id, observed_delivery_id: observedId,
    observation_installation_id: '163255060', has_receipt: false, has_observation: true, has_success: false };
  const sql = (strings) => {
    assert.match(strings.join('?'), /^SELECT/i);
    return {};
  };
  sql.transaction = async (queries, options) => {
    assert.equal(queries.length, 1);
    assert.equal(options.readOnly, true);
    assert.equal(options.isolationLevel, 'RepeatableRead');
    return [[row, { ...row, has_receipt: true }]];
  };
  const absent = () => new Response(null, { status: 404 });
  const attempt = (attemptId) => new Response(`{"id":${attemptId},"guid":"${guid.toUpperCase()}","installation_id":163255060}`);
  const root = 'https://api.github.com';
  const historyUrl = `${root}/app/hook/deliveries?per_page=100`;
  const nextUrl = `${root}/app/hook/deliveries?cursor=next`;
  const calls = [];
  const run = (stored, observed, history, installed = installation) => {
    calls.length = 0;
    return followUp({ env: { ...env, CODEX_DELIVERY_APP_ID: '5011055', CODEX_DELIVERY_APP_PRIVATE_KEY: privateKey,
      AGENTIC_DELIVERY_REPLAY_DATABASE_URL: 'postgresql://fixture:fixture@localhost/recovery_test' },
    mode: 'inspect_mismatched_attempts', sql, fetchImpl: async (url, options) => {
      assert.equal(options.method ?? 'GET', 'GET');
      assert.equal(options.redirect, 'error');
      calls.push(url);
      if (url === `${root}/app/installations/163255060`) return Response.json(installed);
      if (url === `${root}/app/hook/deliveries/${id}`) return stored();
      if (url === `${root}/app/hook/deliveries/${observedId}`) return observed();
      if (url === historyUrl) return Response.json([], { headers: { link: `<${nextUrl}>; rel="next"` } });
      if (url === nextUrl) return Response.json(history);
      assert.fail('Unexpected destination.');
    } });
  };

  const missing = await run(absent, absent, []);
  assert.deepEqual(calls, [`${root}/app/installations/163255060`, `${root}/app/hook/deliveries/${id}`,
    `${root}/app/hook/deliveries/${observedId}`, historyUrl, nextUrl]);
  assert.equal(missing.exhausted, 2);
  assert.equal(missing.mismatched_attempts, 1);
  assert.equal(missing.absent_from_history, 1);
  assert.equal(missing.history_pages, 2);
  assert.match(missing.absence_snapshot_sha256, /^[0-9a-f]{64}$/);
  for (const value of [guid, id, observedId]) assert.ok(!JSON.stringify(missing).includes(value));

  const live = await run(() => attempt(id), absent, []);
  assert.equal(live.with_available_attempt, 1);
  assert.equal(live.absent_from_history, 0);
  assert.equal(calls.length, 3);

  await assert.rejects(run(() => attempt(observedId), absent, []), /different identity/);
  await assert.rejects(run(() => new Response(null, { status: 403 }), absent, []), /lookup failed/);
  await assert.rejects(run(absent, absent, [{ guid: guid.toUpperCase() }]), /available in fresh history/);
  await assert.rejects(run(absent, absent, [], { ...installation, suspended_at: '2026-12-01' }), /installation could not be verified/);
  assert.deepEqual(calls, [`${root}/app/installations/163255060`]);
});

test('two-record archive binds the reviewed digest and fresh absence before any write', async () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
  const selectedEnv = { ...env, GITHUB_ACTOR_ID: '42', GITHUB_RUN_ATTEMPT: '1',
    CODEX_DELIVERY_APP_ID: '5011055', CODEX_DELIVERY_APP_PRIVATE_KEY: privateKey };
  const rows = [guid, '22345678-1234-4234-8234-123456789012'].map((delivery_guid, index) => ({
    delivery_guid, stored_delivery_id: String(BigInt(id) + BigInt(index * 2)),
    observed_delivery_id: String(BigInt(id) + BigInt(index * 2 + 1)), observation_installation_id: '163255060',
    has_success: false, has_observation: true, has_receipt: false,
  }));
  const digest = createHash('sha256').update(JSON.stringify(rows)).digest('hex');
  const policy = { snapshotSha256: digest, inspectionRunId: '1234', operatorId: '42', approvalCommentId: '1234' };
  const timestamp = '2026-12-13 21:55:11.123456+00';
  const transactions = [];
  const sql = (strings, ...values) => ({ statement: strings.join('?'), values });
  sql.query = (statement, values) => ({ statement, values });
  let inventory = rows;
  sql.transaction = async (queries, options) => {
    transactions.push({ queries, options });
    if (options.readOnly) return [inventory, [{ updated_at: timestamp }]];
    return [[], [], [], [], [], [{ archived: 2 }]];
  };
  const calls = [];
  let history = [];
  const fetchImpl = async (url, options) => {
    calls.push(url);
    assert.equal(options.method ?? 'GET', 'GET');
    assert.equal(options.redirect, 'error');
    if (url.endsWith('/installations/163255060')) return Response.json({
      id: 163255060, app_id: 5011055, target_type: 'Organization', target_id: 327861320, suspended_at: null,
    });
    if (url.endsWith('/deliveries?per_page=100')) return Response.json(history);
    assert.match(url, /^https:\/\/api\.github\.com\/app\/hook\/deliveries\/[1-9][0-9]*$/);
    return new Response(null, { status: 404 });
  };
  const input = { sql, env: selectedEnv, fetchImpl, digest, policy };
  await assert.rejects(recoverMismatchedArchive({ ...input, apply: true, policy: { ...policy, approvalCommentId: null } }), /authorization/);
  await assert.rejects(recoverMismatchedArchive({ ...input, apply: true,
    policy: { ...policy, approvalCommentId: 'not-a-comment' } }), /authorization/);
  await assert.rejects(followUp({ env: { ...selectedEnv,
    AGENTIC_DELIVERY_REPLAY_DATABASE_URL: 'postgresql://fixture:fixture@localhost/recovery_test' },
  mode: 'apply_mismatched_archive', archiveDigest: 'ff79c53c5cbfd8147922361db743a0933a615bbba714e9149fde945b85eb4382',
  sql, fetchImpl }), /authorization/);
  await assert.rejects(recoverMismatchedArchive({ ...input, apply: true,
    env: { ...selectedEnv, GITHUB_ACTOR_ID: '43' } }), /authorization/);
  await assert.rejects(recoverMismatchedArchive({ ...input, apply: true,
    env: { ...selectedEnv, GITHUB_RUN_ATTEMPT: '2' } }), /authorization/);
  await assert.rejects(recoverMismatchedArchive({ ...input, digest: '0'.repeat(64), apply: true }), /reviewed policy/);
  assert.equal(transactions.length, 0);
  assert.equal(calls.length, 0);

  inventory = [rows[0], { ...rows[1], has_receipt: true }];
  await assert.rejects(recoverMismatchedArchive({ ...input, apply: true }), /reviewed scope/);
  assert.equal(calls.length, 0);
  inventory = rows;
  history = [{ guid }];
  await assert.rejects(recoverMismatchedArchive({ ...input, apply: true }), /available in fresh history/);
  assert.ok(transactions.every(({ options }) => options.readOnly));

  history = [];
  const preview = await recoverMismatchedArchive({ ...input, apply: false });
  assert.equal(preview.absence_snapshot_sha256, digest);
  assert.equal(preview.archived, undefined);
  assert.ok(transactions.every(({ options }) => options.readOnly));

  const result = await recoverMismatchedArchive({ ...input, apply: true });
  assert.equal(result.archived, 2);
  assert.ok(!JSON.stringify(result).includes(guid));
  const { queries, options } = transactions.at(-1);
  assert.equal(options.isolationLevel, 'Serializable');
  assert.match(queries[0].statement, /^SET LOCAL lock_timeout/);
  assert.match(queries[1].statement, /^SET LOCAL statement_timeout/);
  assert.match(queries[2].statement, /^LOCK TABLE.*ACCESS EXCLUSIVE MODE/s);
  assert.match(queries[3].statement, /ALTER TABLE public.webhook_redelivery_archive/);
  assert.match(queries[4].statement, /CREATE OR REPLACE FUNCTION pg_temp/);
  assert.deepEqual(JSON.parse(queries[5].values[0]), rows);
  assert.equal(JSON.parse(queries[5].values[1]).approval,
    `https://github.com/${env.GITHUB_REPOSITORY}/issues/60#issuecomment-${policy.approvalCommentId}`);
  assert.equal(JSON.parse(queries[5].values[1]).operator_id, '42');
  assert.equal(queries[5].values[2], timestamp);
});
