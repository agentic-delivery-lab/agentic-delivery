import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { test } from 'node:test';
import { retireControllerReceipts } from '../../scripts/lib/controller-receipt-retirement.mjs';
import { migrateReceiptRetirement, receiptRetirementStatements } from '../../scripts/migrate-receipt-retirement.mjs';
import { advanceReceiptCleanup, runReceiptRetirement, verifyProductionReceiptTarget } from '../../scripts/run-receipt-retirement.mjs';
import { receiptTargetProof } from '../../scripts/lib/receipt-target-proof.mjs';
import { receiptTargetResponse } from '../../api/cron/receipt-target.mjs';

test('production target proof binds the exact connection without exposing it', async () => {
  const connectionUrl = 'postgresql://fixture:synthetic-password@fixture.neon.tech/test';
  const nonce = 'a'.repeat(64);
  const proof = receiptTargetProof(connectionUrl, 'request', nonce);
  assert.equal(receiptTargetResponse({ method: 'GET', nonce, proof, connectionUrl }).status, 404);
  assert.equal(receiptTargetResponse({ method: 'POST', nonce, proof, connectionUrl: connectionUrl + 'x' }).status, 404);
  assert.equal(receiptTargetResponse({ method: 'POST', nonce, proof, connectionUrl }).status, 200);
  await verifyProductionReceiptTarget(connectionUrl, async (_url, options) => {
    const result = receiptTargetResponse({ method: options.method, nonce: options.headers['x-receipt-nonce'],
      proof: options.headers['x-receipt-proof'], connectionUrl });
    return { ok: result.status === 200, json: async () => result.body };
  });
  await assert.rejects(verifyProductionReceiptTarget(connectionUrl, async () => ({
    ok: true, json: async () => ({ proof: '0'.repeat(64) }),
  })), /Production receipt target/);
});

test('retirement migration and scheduled cleanup require their authorized boundaries', async () => {
  const statements = await receiptRetirementStatements();
  assert.equal(statements.length, 7);
  assert.match(statements[1], /END \$guard\$;/);
  assert.match(statements[5], /REVOKE ALL/);
  await assert.rejects(migrateReceiptRetirement({ env: {} }), /owner action/);
  await assert.rejects(runReceiptRetirement({ env: {} }), /authorized workflow/);
  const env = { GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'schedule',
    GITHUB_REPOSITORY_ID: '1358455028', GITHUB_REF: 'refs/heads/main', GITHUB_SHA: 'a'.repeat(40) };
  await assert.rejects(runReceiptRetirement({ env, connectionUrl: 'postgresql://test@other.neon.tech/db' }), /target/);
});

test('scheduled cleanup advances retained batches and revisits shifted rows after deletion', async () => {
  let position = 0;
  const seen = [];
  const sql = (parts, ...values) => {
    const query = parts.join('?');
    if (query.includes('AS ready')) return [{ ready: true }];
    if (query.includes('SELECT next_offset')) return [{ next_offset: position }];
    if (query.includes('UPDATE public.controller_receipt_cleanup_progress')) {
      assert.equal(values[1], position);
      position = values[0];
      return [{ next_offset: position }];
    }
    return [];
  };
  const retire = async ({ offset, apply }) => {
    seen.push([offset, Boolean(apply)]);
    if (apply) return { retired: 2 };
    return offset === 0 ? { inspected: 20, eligible: 0, nextOffset: 20 }
      : { inspected: 3, eligible: 2, nextOffset: null, sha256: 'a'.repeat(64) };
  };
  const result = await advanceReceiptCleanup({ sql, env: {}, retire });
  assert.deepEqual(seen, [[0, false], [20, false], [20, true], [20, false], [20, true]]);
  assert.deepEqual(result, { inspected: 26, retired: 4, nextOffset: 20 });
});

const snapshot = { replay_key: '123:fixture', status: 'retryable' };
const row = { replay_key: snapshot.replay_key, origin_repository: 'fixture/repo', origin_repository_id: '123',
  source_issue_number: 4, snapshot };

function fakeSql(rows) {
  const calls = [];
  const sql = (strings, ...values) => {
    calls.push({ text: strings.join('?'), values });
    return strings.join('').includes('retire_verified_closed_controller_receipt') ? [{ retired: true }] : rows;
  };
  sql.transaction = async queries => { calls.push({ transaction: true }); return queries; };
  return { sql, calls };
}

test('receipt cleanup previews only independently verified closed sources', async () => {
  const { sql, calls } = fakeSql([row, { ...row, source_issue_number: 5 }, { ...row, source_issue_number: 6 }]);
  const result = await retireControllerReceipts({ sql, env: {}, verify: async ({ identity }) => {
    if (identity.sourceIssueNumber === 6) throw new Error('unavailable');
    return identity.sourceIssueNumber === 4 ? 'closed' : 'open';
  } });
  assert.deepEqual(result, { inspected: 3, outcomes: { closed: 1, open: 1, 'source-unavailable': 1 }, eligible: 1,
    offset: 0, nextOffset: null,
    sha256: createHash('sha256').update(JSON.stringify({ offset: 0, snapshots: [snapshot] })).digest('hex') });
  assert.equal(calls.length, 1);
  assert.match(calls[0].text, /expires_at <= clock_timestamp\(\)/);
  assert.match(calls[0].text, /github_delivery_id IS NULL/);
  assert.match(calls[0].text, /lease_token IS NULL AND lease_expires_at IS NULL/);
  assert.match(calls[0].text, /LIMIT 20/);
});

test('receipt cleanup advances past retained rows and binds the batch offset to its digest', async () => {
  const { sql, calls } = fakeSql(Array(20).fill(row));
  const first = await retireControllerReceipts({ sql, env: {}, verify: async () => 'open' });
  assert.equal(first.nextOffset, 20);
  assert.equal(first.eligible, 0);
  assert.match(calls[0].text, /OFFSET \?/);
  assert.equal(calls[0].values[0], 0);
  const options = { sql, env: {}, verify: async () => 'closed', offset: 20 };
  const later = await retireControllerReceipts(options);
  assert.equal(calls.at(-1).values[0], 20);
  await assert.rejects(retireControllerReceipts({ ...options, offset: 0, apply: true, digest: later.sha256 }), /preview/);
  for (const offset of [-1, 1.5, '20', 2147483628]) {
    await assert.rejects(retireControllerReceipts({ ...options, offset }), /offset/);
  }
});

test('receipt cleanup rejects stale previews and locks exact verified snapshots on apply', async () => {
  const { sql, calls } = fakeSql([row]);
  const options = { sql, env: {}, verify: async () => 'closed' };
  const preview = await retireControllerReceipts(options);
  await assert.rejects(retireControllerReceipts({ ...options, apply: true, digest: '0'.repeat(64) }), /preview/);
  assert.equal(calls.some(call => call.transaction), false);
  const result = await retireControllerReceipts({ ...options, apply: true, digest: preview.sha256 });
  assert.equal(result.retired, 1);
  assert.equal(result.unchanged, 0);
  assert.deepEqual(calls.at(-2).values, [row.replay_key, JSON.stringify(snapshot)]);
  assert.equal(calls.at(-1).transaction, true);
  await assert.rejects(retireControllerReceipts({ ...options, verify: async () => 'open', apply: true, digest: preview.sha256 }), /preview/);
});

const databaseUrl = process.env.AGENTIC_RECEIPT_RETENTION_TEST_DATABASE_URL;
function psql(url, statement) {
  return new Promise((resolve, reject) => {
    const child = execFile('psql', ['-X', '-q', '-v', 'ON_ERROR_STOP=1', '--dbname', url],
      { timeout: 30000 }, (error, stdout) => error ? reject(error) : resolve(stdout));
    child.stdin.end(statement);
  });
}

test('receipt retirement guard preserves unresolved rows and audits only eligible expiry', {
  skip: databaseUrl ? false : 'Requires a disposable local PostgreSQL database.',
}, async () => {
  const base = new URL(databaseUrl);
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(base.hostname));
  assert.equal(base.pathname, '/operation_budget_test');
  const name = 'receipt_retention_' + randomUUID().replaceAll('-', '');
  await psql(base.toString(), `CREATE DATABASE ${name};`);
  const target = new URL(base); target.pathname = '/' + name;
  try {
    const migration = (await receiptRetirementStatements()).join('\n');
    await psql(target.toString(), `CREATE TABLE public.webhook_controller_receipts (
      replay_key text PRIMARY KEY, status text NOT NULL, lease_token text, lease_expires_at timestamptz,
      expires_at timestamptz NOT NULL, github_delivery_id bigint, origin_repository text,
      origin_repository_id bigint, source_issue_number integer);
      ${migration}
      INSERT INTO public.controller_receipt_cleanup_progress VALUES (true,20);
      DO $progress$ BEGIN
        IF (SELECT next_offset FROM public.controller_receipt_cleanup_progress WHERE singleton) <> 20 THEN
          RAISE EXCEPTION 'missing cleanup progress';
        END IF;
      END $progress$;
      INSERT INTO public.webhook_controller_receipts VALUES
        ('done','completed',NULL,NULL,now()-interval '1 day',NULL,'fixture/repo',123,4),
        ('open','retryable',NULL,NULL,now()-interval '1 day',NULL,'fixture/repo',123,5),
        ('active','running','lease',now()+interval '1 hour',now()-interval '1 day',NULL,'fixture/repo',123,6),
        ('fresh','completed',NULL,NULL,now()+interval '1 day',NULL,'fixture/repo',123,7),
        ('linked','retryable',NULL,NULL,now()-interval '1 day',123,'fixture/repo',123,8);
      DELETE FROM public.webhook_controller_receipts;
      DO $test$ DECLARE snap jsonb; BEGIN
        IF EXISTS (SELECT 1 FROM public.webhook_controller_receipts WHERE replay_key='done') THEN RAISE EXCEPTION 'completed not retired'; END IF;
        IF (SELECT count(*) FROM public.webhook_controller_receipt_archive WHERE reason='completed_expired') <> 1 THEN RAISE EXCEPTION 'missing audit'; END IF;
        IF (SELECT count(*) FROM public.webhook_controller_receipts) <> 4 THEN RAISE EXCEPTION 'unsafe deletion'; END IF;
        BEGIN
          UPDATE public.webhook_controller_receipts SET status='pending', expires_at=now()+interval '1 day' WHERE replay_key='open';
          RAISE EXCEPTION 'unexpected reset';
        EXCEPTION WHEN raise_exception THEN
          IF SQLERRM <> 'Unresolved controller receipt requires verified retirement' THEN RAISE; END IF;
        END;
        IF public.retire_verified_closed_controller_receipt('active','{}',clock_timestamp()) THEN RAISE EXCEPTION 'active retired'; END IF;
        SELECT to_jsonb(r)-'lease_token' INTO snap FROM public.webhook_controller_receipts r WHERE replay_key='open';
        IF public.retire_verified_closed_controller_receipt('open','{}',clock_timestamp()) THEN RAISE EXCEPTION 'changed snapshot retired'; END IF;
        IF public.retire_verified_closed_controller_receipt('open',snap,clock_timestamp()-interval '11 minutes') THEN RAISE EXCEPTION 'stale verification retired'; END IF;
        IF NOT public.retire_verified_closed_controller_receipt('open',snap,clock_timestamp()) THEN RAISE EXCEPTION 'verified row not retired'; END IF;
        IF (SELECT count(*) FROM public.webhook_controller_receipt_archive WHERE reason='closed_source_expired' AND source_verified_at IS NOT NULL AND NOT receipt_snapshot ? 'lease_token') <> 1 THEN RAISE EXCEPTION 'missing safe audit'; END IF;
        SELECT to_jsonb(r)-'lease_token' INTO snap FROM public.webhook_controller_receipts r WHERE replay_key='linked';
        IF public.retire_verified_closed_controller_receipt('linked',snap,clock_timestamp()) THEN RAISE EXCEPTION 'linked row retired'; END IF;
      END $test$;`);
  } finally { await psql(base.toString(), `DROP DATABASE ${name};`); }
});
