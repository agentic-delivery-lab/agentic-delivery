import test from 'node:test';
import assert from 'node:assert/strict';
import { dispatchEnvelopeSignature } from '../../scripts/lib/agent-invocation.mjs';
import { issueDispatchQueueAdmission, verifyDispatchQueueAdmission, MAX_DISPATCH_QUEUE_MS } from '../../scripts/lib/dispatch-queue-admission.mjs';

const now = 1_800_000_000_000;
const secret = 'fixture-dispatch-secret';
function envelope(at = now) {
  const value = { event: 'issue_comment', action: 'created', delivery_id: '92345678-1234-4234-8234-123456789012',
    received_at: new Date(at).toISOString(), dispatch_timestamp: String(at) };
  return { ...value, dispatch_signature: dispatchEnvelopeSignature({ secret, envelope: value }) };
}
const request = () => ({ envelope: envelope(), secret, runId: '123', attempt: '1', now });

test('hosted admission preserves timely signed events across a bounded runner queue', () => {
  const input = request();
  const admission = issueDispatchQueueAdmission(input);
  assert.equal(verifyDispatchQueueAdmission({ ...input, admission, now: now + 600_000 }), true);
  assert.equal(verifyDispatchQueueAdmission({ ...input, admission, attempt: '2', now: now + 600_000 }), true);
  const later = issueDispatchQueueAdmission({ ...input, attempt: '2' });
  assert.equal(verifyDispatchQueueAdmission({ ...input, admission: later }), false);
  assert.equal(verifyDispatchQueueAdmission({ ...input, admission, now: now + MAX_DISPATCH_QUEUE_MS }), true);
  for (const change of [
    { now: now + MAX_DISPATCH_QUEUE_MS + 1 }, { now: now - 1 }, { runId: '124' },
    { attempt: '0' }, { secret: 'other' }, { envelope: { ...input.envelope, action: 'edited' } },
    { admission: admission.slice(0, -1) + (admission.endsWith('0') ? '1' : '0') },
  ]) assert.equal(verifyDispatchQueueAdmission({ ...input, admission, ...change }), false);
});

test('stale, future, unsigned and observation events cannot obtain admission', () => {
  const input = request();
  for (const change of [
    { envelope: envelope(now - 300_001) }, { envelope: envelope(now + 30_001) },
    { envelope: { ...input.envelope, dispatch_signature: undefined } },
    { envelope: { ...input.envelope, received_at: undefined } }, { runId: 'local' },
    { envelope: { ...input.envelope, event: 'pull_request', action: 'opened' } },
  ]) assert.throws(() => issueDispatchQueueAdmission({ ...input, ...change }));
});
