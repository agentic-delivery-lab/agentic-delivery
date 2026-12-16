// agentic-primitive: {"id":"operation-protected-action-runner","kind":"validator","enforcement":"deterministic","adrs":["ADR-0009","ADR-0018"],"domains":["agentic-delivery-governance","agentic-delivery-control-plane"]}
// The controller must authorize the action before calling this runner. A
// reservation prevents duplicate execution; it does not grant authorization.
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';

const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const hold = () => Object.assign(new Error('Protected action requires owner reconciliation; preserve its reservation.'), {
  code: 'OPERATION_BUDGET_HOLD',
});

export async function runReservedProtectedAction({ store, scope, fence, actionId, kind, target, payload, signal }, execute) {
  if (!store || typeof store.reserveProtectedAction !== 'function' || typeof store.remainingActiveTime !== 'function'
    || !scope || typeof scope.operationId !== 'string' || !fence || typeof execute !== 'function'
    || typeof actionId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9:._/-]{0,255}$/u.test(actionId)
    || !['protected-github-write', 'protected-git-push'].includes(kind)
    || typeof target !== 'string' || target.length < 1 || target.length > 4096 || /[\x00-\x1f\x7f]/u.test(target)
    || !Buffer.isBuffer(payload) || payload.length > 4 * 1024 * 1024
    || (signal !== undefined && !(signal instanceof AbortSignal))) throw hold();
  // Capture the exact bytes before awaiting storage. The executor receives
  // this snapshot, so a caller cannot change the reserved payload in flight.
  const bytes = Buffer.from(payload);
  const savedScope = Object.freeze({ ...scope });
  const savedFence = Object.freeze({ ...fence });
  // The controller assigns the same action ID on retry. Changing the payload
  // or target cannot create a second reservation for that logical action.
  const requestKey = hash(JSON.stringify([1, savedScope.operationId, actionId]));
  const actionSha256 = hash(JSON.stringify([1, kind, target, hash(bytes)]));
  if (signal?.aborted) throw hold();
  const reservation = await store.reserveProtectedAction(savedScope, kind, requestKey, actionSha256, savedFence);
  if (reservation?.allowed !== true) throw hold();
  const observedAt = performance.now();
  const { remainingMs, receiptRemainingMs } = await store.remainingActiveTime(savedScope, savedFence);
  if (!Number.isSafeInteger(remainingMs) || remainingMs < 1 || remainingMs > 30 * 60_000
    || !Number.isSafeInteger(receiptRemainingMs) || receiptRemainingMs < 1 || signal?.aborted) throw hold();
  const deadlineMs = Math.floor(Math.min(remainingMs, receiptRemainingMs) - (performance.now() - observedAt));
  if (deadlineMs < 1) throw hold();
  const deadline = AbortSignal.timeout(deadlineMs);
  const actionSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  // Failure, cancellation and lost responses retain the reservation. Recovery
  // must reconcile the external outcome before any further attempt.
  return execute({ kind, target, payload: bytes, signal: actionSignal });
}
