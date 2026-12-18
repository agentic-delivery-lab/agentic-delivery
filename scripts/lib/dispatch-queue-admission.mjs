// agentic-primitive: {"id":"dispatch-queue-admission","kind":"validator","enforcement":"deterministic","adrs":["ADR-0018"],"domains":["agentic-delivery-control-plane"]}
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { validateDispatchEnvelopeSignature, observationEventSupported } from './agent-invocation.mjs';
import { validateReceivedAt } from './replay-protection.mjs';

// A hosted admission can survive a runner queue delay within the existing
// controller lease. It cannot admit an envelope that was stale on arrival.
export const MAX_DISPATCH_QUEUE_MS = 6 * 60 * 60 * 1000;
const domain = 'agentic-delivery:dispatch-queue-admission:v1:';
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const mac = (secret, payload) => createHmac('sha256', secret).update(domain + payload).digest('hex');
const validRun = (runId, attempt) => /^[1-9][0-9]*$/.test(String(runId ?? ''))
  && /^[1-9][0-9]*$/.test(String(attempt ?? '')) && Number.isSafeInteger(Number(attempt));
function timely(envelope, secret, now) {
  if (observationEventSupported(envelope?.event, envelope?.action)) return false;
  return validateReceivedAt(envelope?.received_at, { now }).valid
    && validateDispatchEnvelopeSignature({ secret, envelope, now }).valid;
}

export function issueDispatchQueueAdmission({ envelope, secret, runId, attempt, now = Date.now() }) {
  if (!secret || !validRun(runId, attempt) || !Number.isSafeInteger(now) || !timely(envelope, secret, now)) {
    throw new Error('The dispatch is not eligible for hosted queue admission.');
  }
  const payload = Buffer.from(JSON.stringify({
    version: 1, runId: String(runId), attempt: String(attempt), admittedAt: now, envelopeSha256: hash(envelope),
  })).toString('base64url');
  return payload + '.' + mac(secret, payload);
}

export function verifyDispatchQueueAdmission({ admission, envelope, secret, runId, attempt, now = Date.now() }) {
  try {
    if (!secret || !validRun(runId, attempt) || typeof admission !== 'string' || admission.length > 1024) return false;
    const parts = admission.split('.');
    if (parts.length !== 2 || !/^[A-Za-z0-9_-]+$/.test(parts[0]) || !/^[0-9a-f]{64}$/.test(parts[1])) return false;
    const expected = mac(secret, parts[0]);
    if (!timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(parts[1], 'hex'))) return false;
    const proof = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    // GitHub retains successful job outputs when only failed jobs are rerun.
    // The receipt still fences each attempt independently.
    return proof.version === 1 && proof.runId === String(runId) && validRun(proof.runId, proof.attempt)
      && Number(proof.attempt) <= Number(attempt)
      && proof.envelopeSha256 === hash(envelope) && Number.isSafeInteger(proof.admittedAt)
      && Number.isSafeInteger(now) && now >= proof.admittedAt && now - proof.admittedAt <= MAX_DISPATCH_QUEUE_MS
      && timely(envelope, secret, proof.admittedAt);
  } catch { return false; }
}
