import { createHash, randomBytes } from 'node:crypto';
import { neon } from '@neondatabase/serverless';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { retireControllerReceipts } from './lib/controller-receipt-retirement.mjs';
import { targetFingerprint } from './migrate-receipt-retirement.mjs';
import { receiptTargetProof, validReceiptTargetProof } from './lib/receipt-target-proof.mjs';

export async function verifyProductionReceiptTarget(connectionUrl, fetchImpl = fetch) {
  const nonce = randomBytes(32).toString('hex');
  const response = await fetchImpl('https://agentic-delivery.vercel.app/api/cron/receipt-target', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000),
    headers: { 'x-receipt-nonce': nonce, 'x-receipt-proof': receiptTargetProof(connectionUrl, 'request', nonce) },
  });
  if (!response.ok || !validReceiptTargetProof(connectionUrl, 'response', nonce, (await response.json()).proof)) {
    throw new Error('Production receipt target could not be verified.');
  }
}

export async function runReceiptRetirement({ env, connectionUrl, clientFactory = neon,
  retire = retireControllerReceipts, verifyTarget = verifyProductionReceiptTarget } = {}) {
  const scheduled = env?.GITHUB_EVENT_NAME === 'schedule';
  const manual = env?.GITHUB_EVENT_NAME === 'workflow_dispatch' && env.GITHUB_ACTOR_ID === '14937399'
    && env.RETIREMENT_ACTION === 'cleanup' && env.GITHUB_SHA === env.REVIEWED_COMMIT;
  if (env?.GITHUB_ACTIONS !== 'true' || env.GITHUB_REPOSITORY_ID !== '1358455028'
    || env.GITHUB_REF !== 'refs/heads/main' || (!scheduled && !manual)
    || !/^[0-9a-f]{40}$/.test(env.GITHUB_SHA ?? '')) {
    throw new Error('Receipt cleanup requires the scheduled or owner-authorized workflow on main.');
  }
  let url;
  try { url = new URL(connectionUrl); } catch { throw new Error('Unknown cleanup target.'); }
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname.endsWith('.neon.tech')
    || createHash('sha256').update(`${url.hostname.replace('-pooler.', '.')}|${url.pathname}`).digest('hex') !== targetFingerprint) {
    throw new Error('Cleanup target differs from the inspected target.');
  }
  await verifyTarget(connectionUrl);
  const sql = clientFactory(url.toString());
  return advanceReceiptCleanup({ sql, env, retire });
}

export async function advanceReceiptCleanup({ sql, env, retire = retireControllerReceipts }) {
  const [guard] = await sql`SELECT EXISTS (SELECT 1 FROM pg_trigger
    WHERE tgrelid = 'public.webhook_controller_receipts'::regclass
      AND tgname = 'controller_receipt_retirement_guard' AND tgenabled = 'O') AS ready`;
  if (!guard?.ready) throw new Error('Receipt retirement guard is not installed.');
  await sql`INSERT INTO public.controller_receipt_cleanup_progress (singleton, next_offset)
    VALUES (true, 0) ON CONFLICT (singleton) DO NOTHING`;
  const [progress] = await sql`SELECT next_offset FROM public.controller_receipt_cleanup_progress WHERE singleton = true`;
  let offset = progress?.next_offset;
  if (!Number.isSafeInteger(offset)) throw new Error('Receipt cleanup progress is invalid.');
  let retired = 0;
  let inspected = 0;
  // Each run is bounded. Retained rows are revisited after the scan wraps.
  for (let batch = 0; batch < 3; batch++) {
    const preview = await retire({ sql, env, offset });
    inspected += preview.inspected;
    let removed = 0;
    if (preview.eligible) {
      const applied = await retire({ sql, env, offset, apply: true, digest: preview.sha256 });
      removed = applied.retired;
      retired += removed;
    }
    const next = removed > 0 ? offset : (preview.nextOffset !== null && preview.nextOffset <= 2147483627 ? preview.nextOffset : 0);
    const updated = await sql`UPDATE public.controller_receipt_cleanup_progress SET next_offset = ${next}
      WHERE singleton = true AND next_offset = ${offset} RETURNING next_offset`;
    if (updated.length !== 1) throw new Error('Receipt cleanup progress changed concurrently.');
    offset = next;
    if (removed === 0 && preview.nextOffset === null) break;
  }
  return { inspected, retired, nextOffset: offset };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    console.log(JSON.stringify(await runReceiptRetirement({ env: process.env,
      connectionUrl: process.env.AGENTIC_DELIVERY_REPLAY_DATABASE_URL })));
  } catch {
    console.error('Receipt cleanup stopped; inspect durable progress before retry.');
    process.exitCode = 1;
  }
}
