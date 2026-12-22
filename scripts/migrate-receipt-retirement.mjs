import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { neon } from '@neondatabase/serverless';

const hash = value => createHash('sha256').update(value).digest('hex');
export const targetFingerprint = 'b93ef7f3088d12b7b5858ba8ea059e480b2c0676365ffb9f8f0917c854c98e8a';
const files = [
  ['0014-controller-receipt-retention.sql', 'bebdbe6e6a06e5c424cc38041e82862aa1a947910217556333a203423c387df8'],
  ['0015-controller-receipt-cleanup-progress.sql', '09fe4acbf3e567ab696049c3b828462d80290f53a7174ebaddc32c34d485eb5a'],
];

export async function receiptRetirementStatements() {
  const statements = [];
  for (const [file, digest] of files) {
    const source = (await readFile(new URL(`../api/github/migrations/${file}`, import.meta.url), 'utf8')).replace(/\r\n/g, '\n');
    if (hash(source) !== digest) throw new Error('Migration source differs from the reviewed digest.');
    // These fixed files have dollar-quoted function bodies.
    statements.push(...source.trim().split(/(?<=;)\s*(?=CREATE OR REPLACE FUNCTION|DROP TRIGGER|CREATE TRIGGER|-- Only the reviewed operator path|REVOKE ALL)/));
  }
  return statements;
}

export async function migrateReceiptRetirement({ env, connectionUrl, clientFactory = neon } = {}) {
  if (env?.GITHUB_ACTIONS !== 'true' || env.GITHUB_EVENT_NAME !== 'workflow_dispatch'
    || env.GITHUB_ACTOR_ID !== '14937399' || env.GITHUB_REPOSITORY_ID !== '1358455028'
    || env.GITHUB_REF !== 'refs/heads/main' || !/^[0-9a-f]{40}$/.test(env.GITHUB_SHA ?? '')
    || env.GITHUB_SHA !== env.REVIEWED_COMMIT || env.RETIREMENT_ACTION !== 'migrate') {
    throw new Error('The receipt migration requires the exact reviewed main commit and owner action.');
  }
  let url;
  try { url = new URL(connectionUrl); } catch { throw new Error('Unknown migration target.'); }
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname.endsWith('.neon.tech')) throw new Error('Unknown migration target.');
  url.hostname = url.hostname.replace('-pooler.', '.');
  if (hash(`${url.hostname}|${url.pathname}`) !== targetFingerprint) throw new Error('Migration target differs from the inspected target.');
  const statements = await receiptRetirementStatements();
  const precondition = `DO $$ BEGIN
    IF to_regclass('public.webhook_controller_receipt_archive') IS NOT NULL
      OR to_regclass('public.controller_receipt_cleanup_progress') IS NOT NULL
      OR EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid='public.webhook_controller_receipts'::regclass
        AND tgname='controller_receipt_retirement_guard') THEN
      RAISE EXCEPTION 'Receipt retirement schema already exists; inspect before retry';
    END IF;
  END $$`;
  try {
    const sql = clientFactory(url.toString());
    const queries = ["SET LOCAL lock_timeout = '2s'", "SET LOCAL statement_timeout = '10s'",
      'LOCK TABLE public.webhook_controller_receipts IN ACCESS EXCLUSIVE MODE', precondition, ...statements];
    await sql.transaction(queries.map(statement => sql.query(statement)), {
      isolationLevel: 'Serializable', fetchOptions: { signal: AbortSignal.timeout(30000) },
    });
    const [rows] = await sql.transaction([sql.query(`SELECT
      to_regclass('public.webhook_controller_receipt_archive') IS NOT NULL AS archive,
      to_regclass('public.controller_receipt_cleanup_progress') IS NOT NULL AS progress,
      EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid='public.webhook_controller_receipts'::regclass
        AND tgname='controller_receipt_retirement_guard' AND tgenabled='O') AS guarded,
      to_regprocedure('public.retire_verified_closed_controller_receipt(text,jsonb,timestamptz)') IS NOT NULL AS retirement`)], { readOnly: true });
    if (!rows?.[0]?.archive || !rows[0].progress || !rows[0].guarded || !rows[0].retirement) throw new Error('Readback failed.');
    return { operation: 'receipt-retirement-migration', targetFingerprint, implementationCommit: env.GITHUB_SHA,
      runId: env.GITHUB_RUN_ID, runAttempt: env.GITHUB_RUN_ATTEMPT, operatorId: env.GITHUB_ACTOR_ID, verified: true };
  } catch { throw new Error('Migration outcome requires read-only reconciliation before retry.'); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { console.log(JSON.stringify(await migrateReceiptRetirement({ env: process.env, connectionUrl: process.env.AGENTIC_DELIVERY_REPLAY_DATABASE_URL }))); }
  catch { console.error('Receipt migration was not verified. Reconcile read-only before retry.'); process.exitCode = 1; }
}
