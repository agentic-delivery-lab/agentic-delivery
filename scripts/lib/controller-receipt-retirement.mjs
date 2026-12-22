// agentic-primitive: {"id":"controller-receipt-retirement","kind":"script","enforcement":"deterministic","adrs":["ADR-0018"],"domains":["agentic-delivery-control-plane"]}
import { createHash } from 'node:crypto';
import { inspectClosedSourceIssue } from '../finalize-agent-invocation.mjs';

// A preview never changes the database. Only expired, unlinked, unleased
// receipts with independently verified closed source issues can be retired.
export async function retireControllerReceipts({ sql, env, digest, offset = 0, apply = false,
  verify = inspectClosedSourceIssue, fetchImpl = fetch }) {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > 2147483627) {
    throw new Error('The receipt cleanup offset is invalid.');
  }
  const rows = await sql`SELECT replay_key, origin_repository, origin_repository_id::text,
      source_issue_number, to_jsonb(r) - 'lease_token' AS snapshot
    FROM public.webhook_controller_receipts r
    WHERE expires_at <= clock_timestamp() AND status IN ('retryable', 'exhausted')
      AND github_delivery_id IS NULL AND lease_token IS NULL AND lease_expires_at IS NULL
      AND origin_repository IS NOT NULL AND origin_repository_id IS NOT NULL AND source_issue_number IS NOT NULL
    ORDER BY expires_at, replay_key LIMIT 20 OFFSET ${offset}`;
  const verified = [];
  const outcomes = {};
  for (let offset = 0; offset < rows.length; offset += 4) {
    const batch = await Promise.all(rows.slice(offset, offset + 4).map(async row => {
      let outcome = 'source-unavailable';
      try {
        outcome = await verify({ env, fetchImpl, envelope: { source: { kind: 'issue' } }, identity: {
          originRepository: row.origin_repository, originRepositoryId: row.origin_repository_id,
          sourceIssueNumber: row.source_issue_number,
        } });
      } catch { /* An unavailable source is never proof of closure. */ }
      return { row, outcome };
    }));
    for (const { row, outcome } of batch) {
      const safe = ['closed', 'open', 'unsupported-source', 'invalid-identity', 'token-unavailable',
        'repository-unavailable', 'repository-mismatch', 'issue-unavailable', 'issue-mismatch',
        'pull-request', 'revocation-unconfirmed', 'source-unavailable'].includes(outcome) ? outcome : 'source-unavailable';
      outcomes[safe] = (outcomes[safe] ?? 0) + 1;
      if (safe === 'closed') verified.push(row);
    }
  }
  const previewDigest = createHash('sha256').update(JSON.stringify({ offset, snapshots: verified.map(row => row.snapshot) })).digest('hex');
  if (!apply) return { inspected: rows.length, outcomes, eligible: verified.length, offset,
    nextOffset: rows.length === 20 ? offset + rows.length : null, sha256: previewDigest };
  if (!/^[0-9a-f]{64}$/.test(digest ?? '') || digest !== previewDigest || verified.length === 0) {
    throw new Error('The receipt cleanup preview is missing or has changed.');
  }
  // Each function call locks and compares the exact snapshot before writing
  // the audit record and deleting. Changed rows remain untouched.
  const queries = verified.map(row => sql`SELECT public.retire_verified_closed_controller_receipt(
    ${row.replay_key}, ${JSON.stringify(row.snapshot)}::jsonb, clock_timestamp()) AS retired`);
  const results = await sql.transaction(queries, { isolationLevel: 'Serializable',
    fetchOptions: { signal: AbortSignal.timeout(30000) } });
  const retired = results.filter(result => result[0]?.retired === true).length;
  return { inspected: rows.length, outcomes, eligible: verified.length, retired, unchanged: verified.length - retired };
}
