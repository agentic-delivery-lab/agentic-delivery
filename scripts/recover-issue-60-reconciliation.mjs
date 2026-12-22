// agentic-primitive: {"id":"issue-60-bounded-reconciliation-recovery","kind":"script","enforcement":"deterministic","adrs":["ADR-0018"],"domains":["agentic-delivery-control-plane"]}
import { createHash, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { neon } from '@neondatabase/serverless';
import { createGithubAppJwt } from './lib/github-app.mjs';
import { loadParticipantRegistry, participantForRepository } from './lib/participant-registry.mjs';
import { inspectClosedSourceIssue } from './finalize-agent-invocation.mjs';
import { MANIFEST_SHA256, verifyAbsentHistory } from './archive-issue-60-deliveries.mjs';
import { retireControllerReceipts } from './lib/controller-receipt-retirement.mjs';

export function validateRecoveryContext(env, mode) {
  if (!['inspect', 'inspect_summary', 'inspect_disposition', 'inspect_exhausted', 'inspect_mismatched_attempts', 'preview_mismatched_archive', 'apply_mismatched_archive', 'preview_receipt_cleanup', 'apply_receipt_cleanup', 'scan', 'replay_one', 'cron_once'].includes(mode)
    || env.GITHUB_REF !== 'refs/heads/main' || env.GITHUB_REPOSITORY_ID !== '1358455028'
    || env.CODEX_DELIVERY_APP_INSTALLATION_ID !== '163255060') throw new Error('Invalid recovery context.');
}

// This mode exercises the reconciler without resetting any receipt or selecting
// a delivery for replay. Only the owner may invoke it, including on reruns.
export function validateManualCronOwner(env) {
  if (env.GITHUB_ACTOR_ID !== '14937399' || env.GITHUB_ACTOR !== 'sjefsharp'
    || env.GITHUB_TRIGGERING_ACTOR !== 'sjefsharp'
    || env.CODEX_DELIVERY_APP_ID !== '5011055') throw new Error('Invalid manual cron owner.');
}

export function boundedCronFetch({ fetchImpl = fetch, onRedeliveryStatus = () => {} } = {}) {
  let posts = 0;
  return async (url, options = {}) => {
    const parsed = new URL(url);
    const method = options.method ?? 'GET';
    if (parsed.origin !== 'https://api.github.com' || parsed.username || parsed.password
      || (method === 'GET' && parsed.pathname !== '/app/hook/deliveries')
      || !['GET', 'POST'].includes(method)) throw new Error('Unexpected cron API endpoint.');
    if (method === 'POST') {
      if (!/^\/app\/hook\/deliveries\/[1-9][0-9]*\/attempts$/.test(parsed.pathname)
        || parsed.search || posts !== 0) throw new Error('Manual cron exceeded its one-redelivery limit.');
      posts += 1;
    }
    const result = await fetchImpl(url, { ...options, redirect: 'error' });
    if (method === 'POST' && Number.isInteger(result.status)) onRedeliveryStatus(result.status);
    return result;
  };
}

export function cronStatusReporter(write = line => console.log(line)) {
  const statuses = [];
  return { statuses, record(status) {
    if (!Number.isInteger(status) || status < 100 || status > 599 || statuses.length) return;
    statuses.push(status);
    // Write immediately so a later reconciliation or readback failure cannot hide it.
    write(JSON.stringify({ event: 'manual_cron_redelivery_status', http_status: status }));
  } };
}

export function validateCanaryDelivery(delivery, { guid, deliveryId, registry, centralRepositoryId, now = Date.now() }) {
  // GitHub's window is three days; retain the operator job's seven-minute margin.
  const age = now - Date.parse(delivery?.delivered_at);
  if (!Number.isFinite(age) || age < 0 || age >= (3 * 24 * 60 - 7) * 60_000) {
    throw new Error('The delivery is outside the safe redelivery window.');
  }
  const payload = delivery?.request?.payload;
  const repository = payload?.repository;
  const participant = participantForRepository(registry, repository?.id);
  const number = String(payload?.issue?.number ?? '');
  const canary = (String(repository?.id) === centralRepositoryId && number === '62')
    || (participant?.expectedFullName === 'agentic-delivery-lab/.github' && number === '11');
  if (!registry.valid || delivery.guid !== guid || String(delivery.id) !== deliveryId
    || !participant || participant.expectedFullName !== repository?.full_name
    || participant.mode === 'disabled' || !participant.events.includes(delivery.event) || !canary
    || String(delivery.installation_id) !== '163255060'
    || !payload?.issue || Object.hasOwn(payload.issue, 'pull_request')
    || !['issues', 'issue_comment'].includes(delivery.event)) {
    throw new Error('The selected delivery is outside the approved recovery canaries.');
  }
}

export function boundedFetch({ fetchImpl = fetch, targetId = null } = {}) {
  let posts = 0;
  return async (url, options = {}) => {
    const parsed = new URL(url);
    const method = options.method ?? 'GET';
    if (parsed.origin !== 'https://api.github.com' || parsed.username || parsed.password
      || !/^\/app\/hook\/deliveries(?:\/[1-9][0-9]*(?:\/attempts)?)?$/.test(parsed.pathname)) throw new Error('Unexpected recovery API endpoint.');
    if (method !== 'GET') {
      if (method !== 'POST' || !targetId || parsed.pathname !== `/app/hook/deliveries/${targetId}/attempts`
        || posts !== 0) throw new Error('Recovery exceeded its exact one-delivery boundary.');
      posts += 1;
    }
    return fetchImpl(url, { ...options, redirect: 'error' });
  };
}

export async function inspectRecovery(sql, { includeUnlinked = false } = {}) {
  const rows = await sql.transaction([
    sql`SELECT count(*)::text AS count FROM public.webhook_redelivery_archive
      WHERE operator_evidence->>'manifest_sha256' = ${MANIFEST_SHA256}`,
    sql`SELECT request_status, count(*)::text AS count FROM public.webhook_redelivery_requests GROUP BY request_status`,
    sql`SELECT checkpoint_at, checkpoint_delivery_id::text, updated_at, scan_cursor IS NOT NULL AS scan_pending FROM public.webhook_reconciler_state WHERE state_key = 'github-app-deliveries'`,
    sql`SELECT split_part(replay_key, ':', 2) AS guid, status, github_delivery_id::text AS delivery_id,
      attempt_count, expires_at FROM public.webhook_controller_receipts
      WHERE status <> 'completed' ORDER BY created_at LIMIT 20`,
    sql`SELECT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.webhook_redelivery_requests'::regclass
      AND tgname = 'webhook_redelivery_archive_guard' AND tgenabled = 'O') AS archive_guard_enabled`,
    ...(includeUnlinked ? [sql`SELECT split_part(c.replay_key, ':', 2) AS guid, c.status, c.attempt_count, c.created_at,
      c.expires_at, (count(*) OVER ())::text AS total_unlinked,
      c.origin_repository_id IS NOT NULL AS source_attributed,
      c.origin_repository, c.origin_repository_id::text, c.source_issue_number,
      (SELECT q.request_status FROM public.webhook_redelivery_requests q
        WHERE q.delivery_guid = split_part(c.replay_key, ':', 2)) AS queue_status,
      EXISTS (SELECT 1 FROM public.webhook_redelivery_archive a
        WHERE a.delivery_guid = split_part(c.replay_key, ':', 2)) AS archived,
      EXISTS (SELECT 1 FROM public.webhook_reconciler_observations o
        WHERE o.delivery_guid = split_part(c.replay_key, ':', 2)) AS observed
      FROM public.webhook_controller_receipts c
      WHERE c.status <> 'completed' AND c.github_delivery_id IS NULL ORDER BY c.created_at LIMIT 20`] : []),
  ], { readOnly: true, isolationLevel: 'RepeatableRead', fetchOptions: { signal: AbortSignal.timeout(30000) } });
  return { archived: rows[0][0]?.count, queue: rows[1], scan: rows[2], pending_receipts: rows[3],
    archive_guard_enabled: rows[4][0]?.archive_guard_enabled,
    ...(includeUnlinked ? { unlinked_receipts: rows[5] } : {}) };
}

// Keep source identities out of Actions logs, including private repositories.
// A failed read is unknown, and never evidence that an issue is open.
export async function inspectUnlinkedSourceIssues(rows, env, verify = inspectClosedSourceIssue) {
  if (!Array.isArray(rows) || rows.length > 20) throw new Error('Unlinked receipt inspection exceeds its bound.');
  const summaryKeys = ['guid', 'status', 'attempt_count', 'created_at', 'expires_at', 'total_unlinked',
    'source_attributed', 'queue_status', 'archived', 'observed'];
  const summarize = row => Object.fromEntries(summaryKeys.filter(key => Object.hasOwn(row, key)).map(key => [key, row[key]]));
  const inspect = async (row) => {
    const { origin_repository, origin_repository_id, source_issue_number } = row;
    const valid = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(origin_repository ?? '')
      && !origin_repository.split('/').some(part => part === '.' || part === '..')
      && /^[1-9][0-9]*$/.test(origin_repository_id ?? '')
      && Number.isSafeInteger(source_issue_number) && source_issue_number > 0;
    let outcome = 'invalid-identity';
    if (valid) {
      try {
        outcome = await verify({
          env, envelope: { source: { kind: 'issue' } },
          identity: { originRepository: origin_repository, originRepositoryId: origin_repository_id,
            sourceIssueNumber: source_issue_number },
        });
      } catch { outcome = 'source-unavailable'; }
    }
    const allowed = ['unsupported-source', 'invalid-identity', 'token-unavailable', 'repository-unavailable',
      'repository-mismatch', 'issue-unavailable', 'issue-mismatch', 'pull-request', 'closed', 'open',
      'revocation-unconfirmed', 'source-unavailable'];
    if (!allowed.includes(outcome)) outcome = 'source-unavailable';
    return { ...summarize(row), closed_verified: outcome === 'closed', source_readback: outcome };
  };
  // One batch leaves time for token revocation within the seven-minute job.
  const result = await Promise.all(rows.slice(0, 4).map(inspect));
  for (const row of rows.slice(4)) {
    result.push({ ...summarize(row), closed_verified: null });
  }
  return result;
}

// Inspect current source state and controller pin drift without changing receipts.
// The report contains counts only, including for private source repositories.
export async function inspectReceiptDisposition(sql, { env, registry, verify = inspectClosedSourceIssue,
  fetchImpl = fetch, now = Date.now }) {
  if (!registry?.valid) throw new Error('The participant registry is invalid.');
  const [rows] = await sql.transaction([
    sql`SELECT status, origin_repository, origin_repository_id::text, source_issue_number, controller_commit
      FROM public.webhook_controller_receipts WHERE status <> 'completed'
      ORDER BY created_at LIMIT 21`,
  ], { readOnly: true, isolationLevel: 'RepeatableRead', fetchOptions: { signal: AbortSignal.timeout(30000) } });
  if (rows.length > 20) throw new Error('Receipt disposition inspection exceeds its bound.');
  const counts = { total: rows.length, source: {}, controller_pin: {}, status: {} };
  const increment = (group, key) => { group[key] = (group[key] ?? 0) + 1; };
  // Leave time for token revocation and the workflow's final readback.
  const deadline = now() + 180_000;
  const boundedRead = async (url, options = {}) => {
    if (options.method === 'DELETE') return fetchImpl(url, options);
    const remaining = Math.min(5_000, deadline - now() - 30_000);
    if (!Number.isSafeInteger(remaining) || remaining < 1) throw new Error('Source inspection deadline reached.');
    const signal = AbortSignal.timeout(remaining);
    return fetchImpl(url, { ...options, signal: options.signal ? AbortSignal.any([options.signal, signal]) : signal });
  };
  const boundedVerify = options => verify({ ...options, fetchImpl: boundedRead });
  for (let offset = 0; offset < rows.length; offset += 4) {
    const batch = rows.slice(offset, offset + 4);
    const results = deadline - now() >= 45_000
      ? await inspectUnlinkedSourceIssues(batch, env, boundedVerify) : null;
    for (let i = 0; i < batch.length; i += 1) {
      const row = batch[i];
      const participant = participantForRepository(registry, row.origin_repository_id);
      const pin = !participant || participant.expectedFullName !== row.origin_repository ? 'unverified'
        : !row.controller_commit ? 'missing'
        : participant.controller.commit.toLowerCase() === row.controller_commit.toLowerCase() ? 'current' : 'different';
      increment(counts.controller_pin, pin);
      increment(counts.source, results ? results[i].source_readback ?? 'source-unavailable' : 'not-inspected');
      increment(counts.status, row.status);
    }
  }
  return counts;
}

export async function inspectRecoverySummary(sql) {
  const rows = await sql.transaction([
    sql`SELECT status, count(*)::text AS count FROM public.webhook_controller_receipts GROUP BY status ORDER BY status`,
    sql`SELECT attempt_count, count(*)::text AS count FROM public.webhook_controller_receipts
      WHERE status = 'retryable' GROUP BY attempt_count ORDER BY attempt_count`,
    sql`SELECT request_status, count(*)::text AS count FROM public.webhook_redelivery_requests GROUP BY request_status ORDER BY request_status`,
    sql`SELECT checkpoint_at, updated_at, scan_cursor IS NOT NULL AS scan_pending FROM public.webhook_reconciler_state WHERE state_key = 'github-app-deliveries'`,
    sql`SELECT count(*)::text AS count FROM public.webhook_redelivery_archive
      WHERE operator_evidence->>'manifest_sha256' = ${MANIFEST_SHA256}`,
    sql`SELECT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.webhook_redelivery_requests'::regclass
      AND tgname = 'webhook_redelivery_archive_guard' AND tgenabled = 'O') AS archive_guard_enabled`,
  ], { readOnly: true, isolationLevel: 'RepeatableRead', fetchOptions: { signal: AbortSignal.timeout(30000) } });
  const receiptStatusCounts = rows[0].map(row => ({ status: row.status, count: String(row.count) }));
  const totalReceipts = receiptStatusCounts.reduce((sum, row) => sum + BigInt(row.count), 0n);
  const nonCompletedReceipts = receiptStatusCounts
    .filter(row => row.status !== 'completed')
    .reduce((sum, row) => sum + BigInt(row.count), 0n);
  const retryableReceiptAttemptCounts = rows[1].map(row => ({
    attempt_count: Number(row.attempt_count), count: String(row.count),
  }));
  const retryableReceiptCount = BigInt(receiptStatusCounts.find(row => row.status === 'retryable')?.count ?? '0');
  const retryableAttemptBucketCount = retryableReceiptAttemptCounts
    .reduce((sum, row) => sum + BigInt(row.count), 0n);
  if (retryableAttemptBucketCount !== retryableReceiptCount) {
    throw new Error('The retryable receipt attempt summary is incomplete.');
  }
  const scan = rows[3][0];
  return {
    archived: rows[4][0]?.count ?? '0',
    archive_guard_enabled: rows[5][0]?.archive_guard_enabled === true,
    non_completed_receipt_count: nonCompletedReceipts.toString(),
    queue_status_counts: rows[2].map(row => ({ status: row.request_status, count: String(row.count) })),
    receipt_status_counts: receiptStatusCounts,
    retryable_receipt_attempt_counts: retryableReceiptAttemptCounts,
    scan: scan ? { checkpoint_at: scan.checkpoint_at, updated_at: scan.updated_at, scan_pending: scan.scan_pending === true } : null,
    total_receipt_count: totalReceipts.toString(),
  };
}

const EXHAUSTED_INSPECTION_LIMIT = 10;
const RECOVERY_APP_ID = 5011055;
const RECOVERY_ORGANIZATION_ID = 327861320;
const PRODUCTION_CRON_COMMIT = '5385056ebbdd2e5bcde17f00a30ef40b61d17ec7';
const MISMATCHED_ARCHIVE_POLICY = {
  snapshotSha256: 'ff79c53c5cbfd8147922361db743a0933a615bbba714e9149fde945b85eb4382',
  inspectionRunId: '49645495634',
  // Set through review only after the owner authorizes these two records.
  approvalCommentId: '7749530150',
  operatorId: '14937399',
};

async function verifyRecoveryInstallation(env, jwt, fetchImpl) {
  const installationId = env.CODEX_DELIVERY_APP_INSTALLATION_ID;
  if (env.CODEX_DELIVERY_APP_ID !== String(RECOVERY_APP_ID) || installationId !== '163255060') {
    throw new Error('The recovery App or installation is unexpected.');
  }
  const response = await fetchImpl(`https://api.github.com/app/installations/${installationId}`, {
    headers: { Authorization: `Bearer ${jwt}`, Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2026-03-10' },
    redirect: 'error',
    signal: AbortSignal.timeout(15000),
  });
  const installation = response.ok ? await response.json() : null;
  if (installation?.id !== Number(installationId) || installation.app_id !== RECOVERY_APP_ID
    || installation.target_type !== 'Organization' || installation.target_id !== RECOVERY_ORGANIZATION_ID
    || installation.suspended_at !== null) {
    throw new Error('The recovery installation could not be verified.');
  }
}

function exhaustedObservationGap(row, installationId) {
  if (row.has_receipt === true) return 'with_controller_receipt';
  if (row.has_receipt !== false) return 'unknown_controller_receipt';
  if (row.has_observation !== true) return 'missing_observation';
  if (row.has_success === true) return 'successful_observation';
  if (row.has_success !== false) return 'unknown_observation_outcome';
  if (row.observation_installation_id == null) return 'missing_observation_installation';
  if (row.observation_installation_id !== installationId) return 'different_observation_installation';
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(row.delivery_guid ?? '')
    || !/^[1-9][0-9]*$/.test(row.stored_delivery_id ?? '')) return 'invalid_queue_identity';
  if (!/^[1-9][0-9]*$/.test(row.observed_delivery_id ?? '')) return 'invalid_observation_delivery_id';
  if (row.observed_delivery_id !== row.stored_delivery_id) return 'different_observation_delivery_id';
  return null;
}

function exhaustedInventoryQuery(sql) {
  return sql`SELECT q.delivery_guid, q.github_delivery_id::text AS stored_delivery_id,
      o.newest_delivery_id::text AS observed_delivery_id,
      o.installation_id::text AS observation_installation_id, o.has_success,
      o.delivery_guid IS NOT NULL AS has_observation,
      EXISTS (SELECT 1 FROM public.webhook_controller_receipts c
        WHERE split_part(c.replay_key, ':', 2) = q.delivery_guid) AS has_receipt
      FROM public.webhook_redelivery_requests q
      LEFT JOIN public.webhook_reconciler_observations o USING (delivery_guid)
      WHERE q.request_status = 'exhausted'
      ORDER BY q.delivery_guid LIMIT ${EXHAUSTED_INSPECTION_LIMIT + 1}`;
}

async function exhaustedInventory(sql) {
  const [rows] = await sql.transaction([exhaustedInventoryQuery(sql)], { readOnly: true, isolationLevel: 'RepeatableRead', fetchOptions: { signal: AbortSignal.timeout(30000) } });
  if (rows.length > EXHAUSTED_INSPECTION_LIMIT) throw new Error('The exhausted delivery inventory exceeds the inspection bound.');

  return rows;
}

export async function inspectExhaustedDeliveries(sql, env, fetchImpl) {
  const rows = await exhaustedInventory(sql);
  const candidates = [];
  const observationGaps = {};
  for (const row of rows) {
    const gap = exhaustedObservationGap(row, env.CODEX_DELIVERY_APP_INSTALLATION_ID);
    if (gap) observationGaps[gap] = (observationGaps[gap] ?? 0) + 1;
    else candidates.push(row);
  }
  const summary = { exhausted: rows.length, with_receipt: observationGaps.with_controller_receipt ?? 0,
    matched_without_receipt: candidates.length, observation_gaps: observationGaps };
  if (!candidates.length) return summary;

  const jwt = createGithubAppJwt({ appId: env.CODEX_DELIVERY_APP_ID, privateKey: env.CODEX_DELIVERY_APP_PRIVATE_KEY });
  await verifyRecoveryInstallation(env, jwt, fetchImpl);
  const history = await verifyAbsentHistory(candidates, jwt, boundedFetch({ fetchImpl }));
  return { ...summary, absent_from_history: candidates.length, history_pages: history.pages,
    history_captured_at: history.captured_at,
    candidate_snapshot_sha256: createHash('sha256').update(JSON.stringify(candidates)).digest('hex') };
}

function parseDelivery(body) {
  return JSON.parse(body, (key, value, context) => {
    if (key !== 'id' || typeof value !== 'number') return value;
    if (!/^[1-9][0-9]*$/.test(context?.source ?? '')) throw new Error('Invalid exact delivery identity.');
    return context.source;
  });
}

async function deliveryAttemptAvailable(id, row, jwt, fetchImpl) {
  const response = await fetchImpl(`https://api.github.com/app/hook/deliveries/${id}`, {
    headers: { Authorization: `Bearer ${jwt}`, Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2026-03-10' }, signal: AbortSignal.timeout(15000),
  });
  if (response.status === 404) return false;
  if (response.status !== 200) throw new Error('The exact delivery lookup failed.');
  const delivery = parseDelivery(await response.text());
  if (delivery?.id !== id || delivery?.guid?.toLowerCase() !== row.delivery_guid
    || String(delivery.installation_id) !== row.observation_installation_id) {
    throw new Error('The exact delivery lookup returned a different identity.');
  }
  return true;
}

async function verifyMismatchedAttempts(rows, env, fetchImpl) {
  const candidates = rows.filter((row) =>
    exhaustedObservationGap(row, env.CODEX_DELIVERY_APP_INSTALLATION_ID) === 'different_observation_delivery_id');
  const summary = { exhausted: rows.length, mismatched_attempts: candidates.length,
    with_available_attempt: 0, absent_from_history: 0 };
  if (!candidates.length) return { summary, missing: [] };

  const jwt = createGithubAppJwt({ appId: env.CODEX_DELIVERY_APP_ID, privateKey: env.CODEX_DELIVERY_APP_PRIVATE_KEY });
  await verifyRecoveryInstallation(env, jwt, fetchImpl);
  const safeFetch = boundedFetch({ fetchImpl });
  const missing = [];
  for (const row of candidates) {
    const storedAvailable = await deliveryAttemptAvailable(row.stored_delivery_id, row, jwt, safeFetch);
    const observedAvailable = await deliveryAttemptAvailable(row.observed_delivery_id, row, jwt, safeFetch);
    if (storedAvailable || observedAvailable) summary.with_available_attempt += 1;
    else missing.push(row);
  }
  if (!missing.length) return { summary, missing };

  const history = await verifyAbsentHistory(missing, jwt, safeFetch);
  return { missing, summary: { ...summary, absent_from_history: missing.length, history_pages: history.pages,
    history_captured_at: history.captured_at, absence_snapshot_sha256: snapshotDigest(missing) } };
}

function snapshotDigest(rows) {
  return createHash('sha256').update(JSON.stringify(rows)).digest('hex');
}

export async function inspectMismatchedAttempts(sql, env, fetchImpl) {
  const rows = await exhaustedInventory(sql);
  const { summary } = await verifyMismatchedAttempts(rows, env, fetchImpl);
  return summary;
}

export async function recoverMismatchedArchive({ sql, env, fetchImpl, digest, apply, policy }) {
  if (!/^[0-9a-f]{64}$/.test(digest ?? '') || digest !== policy.snapshotSha256) {
    throw new Error('The recovery snapshot does not match the reviewed policy.');
  }
  const sourceIssue = `https://github.com/${env.GITHUB_REPOSITORY}/issues/60`;
  const approvalUrl = `${sourceIssue}#issuecomment-${policy.approvalCommentId ?? ''}`;
  if (apply && (!/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(env.GITHUB_REPOSITORY ?? '')
    || !/^[1-9][0-9]*$/.test(policy.approvalCommentId ?? '')
    || !/^[1-9][0-9]*$/.test(env.GITHUB_ACTOR_ID ?? '') || env.GITHUB_ACTOR_ID !== policy.operatorId
    || env.GITHUB_RUN_ATTEMPT !== '1' || !/^[1-9][0-9]*$/.test(env.GITHUB_RUN_ID ?? '')
    || !/^[0-9a-f]{40}$/.test(env.GITHUB_SHA ?? '') || !/^[a-zA-Z0-9-]+$/.test(env.GITHUB_ACTOR ?? ''))) {
    throw new Error('The reviewed owner authorization or audit identity is missing.');
  }

  const [rows, scan] = await sql.transaction([
    exhaustedInventoryQuery(sql),
    sql`SELECT updated_at::text AS updated_at FROM public.webhook_reconciler_state WHERE state_key = 'github-app-deliveries'`,
  ], { readOnly: true, isolationLevel: 'RepeatableRead', fetchOptions: { signal: AbortSignal.timeout(30000) } });
  if (rows.length !== 2 || new Set(rows.map((row) => row.delivery_guid)).size !== 2 || snapshotDigest(rows) !== digest
    || scan.length !== 1 || typeof scan[0].updated_at !== 'string') {
    throw new Error('The exhausted requests or the scan state no longer match the reviewed scope.');
  }
  const { missing, summary } = await verifyMismatchedAttempts(rows, env, fetchImpl);
  if (missing.length !== 2 || summary.absence_snapshot_sha256 !== digest) {
    throw new Error('GitHub no longer confirms absence for the exact recovery scope.');
  }
  if (!apply) return summary;

  const migration = await readFile(new URL('../api/github/migrations/0010-archive-unavailable-mismatched-attempts.sql', import.meta.url), 'utf8');
  const operation = await readFile(new URL('./issue-60-archive-mismatched-attempts.sql', import.meta.url), 'utf8');
  const evidence = JSON.stringify({ operator: env.GITHUB_ACTOR, operator_id: env.GITHUB_ACTOR_ID,
    run_id: env.GITHUB_RUN_ID, commit: env.GITHUB_SHA,
    source_issue: sourceIssue, approval: approvalUrl,
    initial_inspection_run_id: policy.inspectionRunId, snapshot_sha256: digest,
    history_pages: summary.history_pages, history_captured_at: summary.history_captured_at });

  const results = await sql.transaction([
    sql`SET LOCAL lock_timeout = '5s'`,
    sql`SET LOCAL statement_timeout = '15s'`,
    sql`LOCK TABLE public.webhook_reconciler_state, public.webhook_reconciler_observations,
      public.webhook_redelivery_requests, public.webhook_controller_receipts IN ACCESS EXCLUSIVE MODE`,
    sql.query(migration, []),
    sql.query(operation, []),
    sql`SELECT pg_temp.archive_issue_60_mismatched_attempts(${JSON.stringify(missing)}::jsonb,
      ${evidence}::jsonb, ${scan[0].updated_at}::timestamptz) AS archived`,
  ], { isolationLevel: 'Serializable', fetchOptions: { signal: AbortSignal.timeout(30000) } });
  if (results.at(-1)[0]?.archived !== 2) throw new Error('The archive disposition could not be verified.');
  return { ...summary, archived: 2, scan_restarted: true };
}

export async function prepareOneReplay(sql, env, guid, fetchImpl, registryLoader = loadParticipantRegistry) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(guid ?? '') || !/^[0-9]+$/.test(env.GITHUB_RUN_ID ?? '')
    || !/^[0-9a-f]{40}$/.test(env.GITHUB_SHA ?? '') || !/^[a-zA-Z0-9-]+$/.test(env.GITHUB_ACTOR ?? '')) throw new Error('Invalid recovery identity.');
  const receipts = await sql`SELECT github_delivery_id::text AS id FROM public.webhook_controller_receipts
    WHERE replay_key = ${`163255060:${guid}`} AND status IN ('pending', 'retryable')
      AND attempt_count < 8 AND expires_at > clock_timestamp() AND github_delivery_id IS NOT NULL`;
  const id = receipts[0]?.id;
  if (receipts.length !== 1 || !/^[1-9][0-9]*$/.test(id ?? '')) throw new Error('No eligible linked controller receipt.');
  const jwt = createGithubAppJwt({ appId: env.CODEX_DELIVERY_APP_ID, privateKey: env.CODEX_DELIVERY_APP_PRIVATE_KEY });
  const response = await fetchImpl(`https://api.github.com/app/hook/deliveries/${id}`, {
    headers: { Authorization: `Bearer ${jwt}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2026-03-10' }, signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error('The selected delivery is unavailable.');
  const delivery = parseDelivery(await response.text());
  const registry = await registryLoader();
  validateCanaryDelivery(delivery, { guid, deliveryId: id, registry, centralRepositoryId: env.GITHUB_REPOSITORY_ID });
  const migration = await readFile(new URL('../api/github/migrations/0007-audit-targeted-reconciliation-recovery.sql', import.meta.url), 'utf8');
  const evidence = JSON.stringify({ operator: env.GITHUB_ACTOR, commit: env.GITHUB_SHA,
    source_issue: `https://github.com/${env.GITHUB_REPOSITORY}/issues/60`, delivery_id: id,
    repository_id: String(delivery.request.payload.repository.id), event: delivery.event,
    source_number: String(delivery.request.payload.issue.number) });
  const operation = await readFile(new URL('./issue-60-prepare-one-replay.sql', import.meta.url), 'utf8');
  const result = await sql.transaction([
    sql`SET LOCAL lock_timeout = '5s'`, sql`SET LOCAL statement_timeout = '15s'`, sql.query(migration, []),
    sql.query(operation, [`163255060:${guid}`, guid, id, env.GITHUB_RUN_ID, evidence]),
  ], { isolationLevel: 'Serializable', fetchOptions: { signal: AbortSignal.timeout(30000) } });
  if (result[3].length !== 1) throw new Error('The selected recovery state changed; no retry prepared.');
  return id;
}

export async function followUp({ env = process.env, mode, guid, archiveDigest, receiptDigest, receiptOffset = '0', sql, store, fetchImpl = fetch } = {}) {
  validateRecoveryContext(env, mode);
  if (['preview_receipt_cleanup', 'apply_receipt_cleanup'].includes(mode)) validateManualCronOwner(env);
  let reconcile;
  let Store;
  if (mode === 'cron_once') {
    validateManualCronOwner(env);
    const root = fileURLToPath(new URL('../production-cron/', import.meta.url));
    const git = (...args) => execFileSync('git', ['--no-replace-objects', '-C', root, ...args],
      { encoding: 'utf8', timeout: 10000 }).trim();
    if (git('rev-parse', 'HEAD') !== PRODUCTION_CRON_COMMIT || git('status', '--porcelain', '--untracked-files=all')) {
      throw new Error('The reviewed production checkout changed.');
    }
    for (const file of ['package.json', 'pnpm-lock.yaml']) {
      const current = await readFile(new URL(`../${file}`, import.meta.url));
      const production = await readFile(new URL(`../production-cron/${file}`, import.meta.url));
      if (!current.equals(production)) throw new Error('The production dependency lock changed.');
    }
    reconcile = (await import('../production-cron/api/cron/reconcile-webhooks.mjs')).reconcileWebhookDeliveries;
    Store = (await import('../production-cron/scripts/lib/neon-replay-store.mjs')).NeonReplayStore;
    const jwt = createGithubAppJwt({ appId: env.CODEX_DELIVERY_APP_ID, privateKey: env.CODEX_DELIVERY_APP_PRIVATE_KEY });
    await verifyRecoveryInstallation(env, jwt, fetchImpl);
  } else {
    reconcile = (await import('../api/cron/reconcile-webhooks.mjs')).reconcileWebhookDeliveries;
    Store = (await import('./lib/neon-replay-store.mjs')).NeonReplayStore;
  }
  const databaseUrl = new URL(env.AGENTIC_DELIVERY_REPLAY_DATABASE_URL);
  databaseUrl.hostname = databaseUrl.hostname.replace('-pooler.', '.');
  const client = sql ?? neon(databaseUrl.toString());
  if (['preview_receipt_cleanup', 'apply_receipt_cleanup'].includes(mode)) {
    if (typeof receiptOffset !== 'string' || !/^(?:0|[1-9][0-9]{0,9})$/.test(receiptOffset)) {
      throw new Error('Invalid receipt cleanup offset.');
    }
    return { mode, ...await retireControllerReceipts({ sql: client, env, fetchImpl,
      apply: mode === 'apply_receipt_cleanup', digest: receiptDigest, offset: Number(receiptOffset) }) };
  }
  if (mode === 'inspect') {
    const inspection = await inspectRecovery(client, { includeUnlinked: true });
    return { mode, ...inspection, unlinked_receipts: await inspectUnlinkedSourceIssues(inspection.unlinked_receipts, env) };
  }
  if (mode === 'inspect_summary') return { mode, ...await inspectRecoverySummary(client) };
  if (mode === 'inspect_disposition') return { mode, ...await inspectReceiptDisposition(client, { env, registry: await loadParticipantRegistry() }) };
  if (mode === 'inspect_exhausted') return { mode, ...await inspectExhaustedDeliveries(client, env, fetchImpl) };
  if (mode === 'inspect_mismatched_attempts') return { mode, ...await inspectMismatchedAttempts(client, env, fetchImpl) };
  if (mode === 'preview_mismatched_archive' || mode === 'apply_mismatched_archive') {
    return { mode, ...await recoverMismatchedArchive({ sql: client, env, fetchImpl, digest: archiveDigest,
      apply: mode === 'apply_mismatched_archive', policy: MISMATCHED_ARCHIVE_POLICY }) };
  }
  const before = await inspectRecovery(client);
  if (before.archived !== '161' || !before.archive_guard_enabled) throw new Error('The archive recovery prerequisite is missing.');
  const safeFetch = boundedFetch({ fetchImpl });
  const targetId = mode === 'replay_one' ? await prepareOneReplay(client, env, guid, safeFetch) : null;
  const replayStore = store ?? new Store({ client });
  const selectedStore = targetId ? new Proxy(replayStore, { get(target, property) {
    if (property === 'dueRedeliveryRequests') return async () => client`SELECT delivery_guid, github_delivery_id::text AS github_delivery_id, attempt_count
      FROM public.webhook_redelivery_requests WHERE delivery_guid = ${guid} AND github_delivery_id::text = ${targetId}
      AND attempt_count < 8 AND (request_status = 'queued' OR (request_status IN ('accepted', 'requesting') AND next_attempt_at <= clock_timestamp()))`;
    const member = Reflect.get(target, property);
    return typeof member === 'function' ? member.bind(target) : member;
  } }) : replayStore;
  const cronSecret = randomBytes(32).toString('hex');
  const cronStatus = cronStatusReporter();
  const output = { statusCode: null, setHeader() {}, end(value) { this.body = JSON.parse(value); } };
  await reconcile({ req: { method: 'GET', headers: { authorization: `Bearer ${cronSecret}` } },
    res: output, env: { ...env, CRON_SECRET: cronSecret }, store: selectedStore,
    fetchImpl: mode === 'cron_once' ? boundedCronFetch({ fetchImpl,
      onRedeliveryStatus: cronStatus.record }) : boundedFetch({ fetchImpl, targetId }),
    redeliveryLimit: targetId || mode === 'cron_once' ? 1 : 0 });
  if (output.statusCode !== 200 || (targetId && output.body.redelivery_requests !== 1)) throw new Error('The bounded reconciliation did not complete.');
  return { mode, result: output.body, ...(mode === 'cron_once' ? { redelivery_http_statuses: cronStatus.statuses } : {}),
    after: mode === 'cron_once' ? await inspectRecoverySummary(client) : await inspectRecovery(client) };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const event = JSON.parse(await readFile(process.env.GITHUB_EVENT_PATH, 'utf8'));
    console.log(JSON.stringify(await followUp({ mode: event.inputs?.reconciliation_followup, guid: event.inputs?.recovery_delivery_guid,
      archiveDigest: event.inputs?.recovery_archive_sha256, receiptDigest: event.inputs?.receipt_cleanup_sha256,
      receiptOffset: event.inputs?.receipt_cleanup_offset || '0' })));
  } catch { console.error('Bounded recovery failed; inspect the protected state before retrying.'); process.exitCode = 1; }
}
