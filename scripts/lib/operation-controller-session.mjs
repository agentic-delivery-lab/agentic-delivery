// agentic-primitive: {"id":"durable-operation-controller-session","kind":"validator","enforcement":"deterministic","adrs":["ADR-0009","ADR-0018"],"domains":["agentic-delivery-governance","agentic-delivery-control-plane"]}
// The caller must independently admit the source, runtime, profile and receipt
// fence. This adapter does not provide that authority or activate a runtime.
import { createHash, randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { isDeepStrictEqual } from 'node:util';
import { currentOperationPolicyReference, INITIAL_OPERATION_LIMITS } from './operation-budget-policy.mjs';
import { recoverHostExecution } from './operation-host-recovery.mjs';
import { runReservedProtectedAction } from './operation-protected-action.mjs';

const hold = () => Object.assign(new Error('Durable operation evidence requires owner reconciliation.'), {
  code: 'OPERATION_BUDGET_HOLD',
});
const hash = value => createHash('sha256').update(value).digest('hex');
const hex = (value, size) => typeof value === 'string' && new RegExp('^[0-9a-f]{' + size + '}$').test(value);
const uuid = value => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
const requireTrue = condition => { if (!condition) throw hold(); };

export class DurableOperationSession {
  constructor({ store, scope, fence, profileReference, confirmShutdown, mode, hostRoot, executionRoot }) {
    requireTrue(store && ['initialize', 'recoverBudgetIdentity', 'claimExecutionOwnership', 'startActiveTime',
      'remainingActiveTime', 'reserve', 'reserveProtectedAction', 'settleActiveTime', 'releaseExecutionOwnership']
      .every(name => typeof store[name] === 'function'));
    requireTrue(scope && (uuid(scope.operationId) || (mode === 'recover' && scope.operationId === null)) && /^[1-9][0-9]*$/.test(scope.repositoryId)
      && Number.isSafeInteger(scope.issue) && scope.issue > 0 && hex(scope.controllerCommit, 40)
      && hex(scope.policySha256, 64) && hex(scope.contextSha256, 64) && hex(scope.runtimeSha256, 64)
      && scope.policySha256 === currentOperationPolicyReference().sha256);
    requireTrue(fence && typeof fence.replayKey === 'string' && fence.replayKey.length > 0
      && /^[1-9][0-9]*$/.test(fence.workflowRunId) && Number.isSafeInteger(fence.workflowRunAttempt)
      && fence.workflowRunAttempt > 0 && fence.leaseToken === fence.workflowRunId + ':' + fence.workflowRunAttempt
      && typeof confirmShutdown === 'function' && ['new', 'resume', 'recover'].includes(mode)
      && profileReference && typeof profileReference === 'object');
    this.store = store;
    this.scope = Object.freeze({ ...scope });
    this.fence = Object.freeze({ ...fence });
    this.profileReference = structuredClone(profileReference);
    this.confirmShutdown = confirmShutdown;
    this.mode = mode;
    this.hostRoot = hostRoot;
    this.executionRoot = executionRoot;
    this.started = false;
    this.bound = false;
    this.deadline = 0;
  }

  validateController({ repositoryId, issue, controllerCommit, operationId, saved }) {
    const s = this.scope;
    requireTrue(s.repositoryId === repositoryId && s.issue === Number(issue) && s.controllerCommit === controllerCommit
      && (!saved || s.operationId === null || s.operationId === operationId)
      && (this.mode === 'recover' || (this.mode === 'new') === !saved));
  }

  bindContext(contextSha256, profileReference) {
    requireTrue(contextSha256 === this.scope.contextSha256
      && isDeepStrictEqual(profileReference, this.profileReference));
    this.bound = true;
  }

  snapshot(row) {
    const number = (value, max = Number.MAX_SAFE_INTEGER) => {
      requireTrue(typeof value === 'number' || (typeof value === 'string' && /^(0|[1-9][0-9]*)$/.test(value)));
      const n = Number(value);
      requireTrue(Number.isSafeInteger(n) && n >= 0 && n <= max);
      return n;
    };
    requireTrue(row);
    return { model: number(row.model_turns, 8), validation: number(row.validation_attempts, 3),
      controller: number(row.controller_attempts, 8), activeTimeMs: number(row.active_time_spent_ms) };
  }

  async recoverIdentity() {
    requireTrue(this.mode === 'recover');
    const { operationId, ...identity } = this.scope;
    const recovered = await this.store.recoverBudgetIdentity(identity, this.fence);
    requireTrue(uuid(recovered.scope?.operationId) && (!operationId || operationId === recovered.scope.operationId));
    this.scope = Object.freeze({ ...identity, operationId: recovered.scope.operationId });
    return recovered;
  }

  async start() {
    requireTrue(!this.started);
    this.admissionAttempted = true;
    const { store, scope, fence } = this;
    const { operationId, ...identity } = scope;
    if (this.mode === 'new') {
      // A lost local root must not create or adopt an existing ledger as new.
      await store.initialize(scope, { model: 0, validation: 0, controller: 0, activeTimeMs: 0 }, fence, { requireNew: true });
    } else {
      const recovered = await store.recoverBudgetIdentity(identity, fence);
      requireTrue(recovered.scope.operationId === operationId);
      // Recovery must settle the previous owner even when no new work remains.
      // A normal resume has no previous owner to reconcile.
      if (this.mode === 'resume') requireTrue(Number.isSafeInteger(recovered.consumption?.controller)
        && recovered.consumption.controller < INITIAL_OPERATION_LIMITS.controllerAttempts
        && Number.isSafeInteger(recovered.consumption.activeTimeMs)
        && recovered.consumption.activeTimeMs < INITIAL_OPERATION_LIMITS.activeTimeMs);
    }
    const ownership = this.mode === 'recover'
      ? await recoverHostExecution({ store, scope: identity, fence, hostRoot: this.hostRoot, executionRoot: this.executionRoot })
      : await store.claimExecutionOwnership(scope, fence);
    requireTrue(ownership?.allowed === true);
    const started = await store.startActiveTime(scope, hash(randomUUID()), fence);
    if (started?.allowed === false) {
      // A confirmed denial can follow a concurrent budget change or recovery
      // settlement. Release only with exact host proof and an empty segment.
      await this.requireShutdownProof();
      const released = await store.releaseExecutionOwnership(scope, fence, {
        shutdownConfirmed: true, tokenRevocationConfirmed: true,
      });
      requireTrue(released?.released === true);
      this.admissionReleased = true;
    }
    requireTrue(started?.allowed === true);
    // An uncertain start retains ownership and must be reconciled by the host.
    this.started = true;
    const observedAt = performance.now();
    const remaining = await store.remainingActiveTime(scope, fence);
    requireTrue(Number.isSafeInteger(remaining.remainingMs) && remaining.remainingMs > 0
      && Number.isSafeInteger(remaining.receiptRemainingMs) && remaining.receiptRemainingMs > 0);
    this.deadline = observedAt + Math.min(remaining.remainingMs, remaining.receiptRemainingMs);
    return started.consumption;
  }

  remainingMs() {
    requireTrue(this.started);
    const ms = Math.floor(this.deadline - performance.now());
    if (ms < 1) throw hold();
    return ms;
  }

  async reserve(kind) {
    requireTrue(this.started && this.bound && ['model', 'validation'].includes(kind));
    this.remainingMs();
    const result = await this.store.reserve(this.scope, kind, hash(randomUUID()), this.fence);
    requireTrue(result?.allowed === true);
    return result.consumption;
  }

  async protectedAction(kind, actionId, target, payload, execute, signal) {
    requireTrue(this.started && this.bound);
    this.remainingMs();
    // The controller supplies an identity independent of the payload.
    return runReservedProtectedAction({ store: this.store, scope: this.scope, fence: this.fence,
      actionId, kind, target, payload, signal }, execute);
  }

  async requireShutdownProof() {
    // The trusted host must attest the exact operation and fence after stopping
    // all owned processes and revoking attempt-issued credentials.
    const proof = await this.confirmShutdown({ scope: this.scope, fence: this.fence });
    requireTrue(isDeepStrictEqual(proof?.scope, this.scope) && isDeepStrictEqual(proof?.fence, this.fence)
      && proof.shutdownConfirmed === true && proof.tokenRevocationConfirmed === true);
  }

  async finish({ shutdownConfirmed, tokenRevocationConfirmed }) {
    requireTrue(this.started && shutdownConfirmed === true && tokenRevocationConfirmed === true);
    await this.requireShutdownProof();
    const settled = await this.store.settleActiveTime(this.scope, this.fence, { shutdownConfirmed: true });
    const released = await this.store.releaseExecutionOwnership(this.scope, this.fence, {
      shutdownConfirmed: true, tokenRevocationConfirmed: true,
    });
    requireTrue(released?.released === true);
    this.started = false;
    return settled;
  }
}
