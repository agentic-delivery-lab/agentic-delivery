import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { currentOperationPolicyReference } from '../../scripts/lib/operation-budget-policy.mjs';
import { DurableOperationSession } from '../../scripts/lib/operation-controller-session.mjs';

function fixture(overrides = {}) {
  const scope = { operationId: randomUUID(), repositoryId: '101', issue: 7, controllerCommit: 'a'.repeat(40),
    policySha256: currentOperationPolicyReference().sha256, contextSha256: 'b'.repeat(64), runtimeSha256: 'c'.repeat(64) };
  const fence = { replayKey: 'fixture:1', leaseToken: '1:1', workflowRunId: '1', workflowRunAttempt: 1 };
  const profileReference = { id: 'fixture', version: '1', contentSha256: 'd'.repeat(64), controllerCommit: scope.controllerCommit };
  const row = { model_turns: 0, validation_attempts: 0, controller_attempts: 0, active_time_spent_ms: '0' };
  const events = [], reservations = new Set();
  const store = {
    async initialize(s, consumed, f, options) { events.push('initialize'); assert.equal(options.requireNew, true); return row; },
    async recoverBudgetIdentity() { events.push('recover'); return { scope, consumption: {
      model: row.model_turns, validation: row.validation_attempts, controller: row.controller_attempts, activeTimeMs: Number(row.active_time_spent_ms),
    }, unsettled: false }; },
    async claimExecutionOwnership() { events.push('claim'); return { allowed: true }; },
    async startActiveTime() { events.push('start'); row.controller_attempts++; return { allowed: true, consumption: { ...row } }; },
    async remainingActiveTime() { return { remainingMs: 1800000, receiptRemainingMs: 300000 }; },
    async reserve(s, kind) { events.push(kind); row[kind === 'model' ? 'model_turns' : 'validation_attempts']++; return { allowed: true, consumption: { ...row } }; },
    async reserveProtectedAction(s, kind, key) {
      if (reservations.has(key)) return { allowed: false };
      reservations.add(key); events.push(kind); return { allowed: true };
    },
    async settleActiveTime() { events.push('settle'); return { ...row, active_time_spent_ms: '50' }; },
    async releaseExecutionOwnership() { events.push('release'); return { released: true }; },
  };
  const options = { store, scope, fence, profileReference, mode: 'new',
    async confirmShutdown() { events.push('proof'); return { scope, fence,
      shutdownConfirmed: true, tokenRevocationConfirmed: true }; }, ...overrides };
  return { scope, fence, profileReference, row, events, store, options, session: new DurableOperationSession(options) };
}

test('durable session binds context before reserving work and releases only after exact host proof', async () => {
  const f = fixture();
  f.session.validateController({ repositoryId: '101', issue: 7, controllerCommit: f.scope.controllerCommit, saved: false });
  await f.session.start();
  await assert.rejects(f.session.reserve('model'), /reconciliation/);
  assert.throws(() => f.session.bindContext('e'.repeat(64), f.profileReference), /reconciliation/);
  assert.throws(() => f.session.bindContext(f.scope.contextSha256, { ...f.profileReference, version: '2' }), /reconciliation/);
  f.session.bindContext(f.scope.contextSha256, f.profileReference);
  assert.equal(f.session.snapshot(await f.session.reserve('model')).model, 1);
  assert.equal(f.session.snapshot(await f.session.reserve('validation')).validation, 1);
  let executions = 0;
  const execute = async ({ signal }) => { assert.equal(signal.aborted, false); executions++; };
  await f.session.protectedAction('protected-github-write', 'comment:1', 'POST /issues/7/comments', Buffer.from('{}'), execute);
  await assert.rejects(f.session.protectedAction('protected-github-write', 'comment:1', 'POST /issues/7/comments', Buffer.from('{"changed":true}'), execute), /reconciliation/);
  await f.session.protectedAction('protected-github-write', 'comment:2', 'POST /issues/7/comments', Buffer.from('{}'), execute);
  assert.equal(executions, 2);
  assert.equal(f.session.snapshot(await f.session.finish({ shutdownConfirmed: true, tokenRevocationConfirmed: true })).activeTimeMs, 50);
  assert.deepEqual(f.events.slice(-3), ['proof', 'settle', 'release']);
  assert.throws(() => f.session.remainingMs(), /reconciliation/);
});

test('missing or mismatched shutdown proof never settles or releases ownership', async () => {
  const f = fixture();
  f.session.confirmShutdown = async () => ({ scope: f.scope, fence: { ...f.fence, replayKey: 'other' },
    shutdownConfirmed: true, tokenRevocationConfirmed: true });
  await f.session.start();
  await assert.rejects(f.session.finish({ shutdownConfirmed: true, tokenRevocationConfirmed: true }), /reconciliation/);
  assert.equal(f.events.includes('settle'), false);
  assert.equal(f.events.includes('release'), false);
  assert.equal(f.session.started, true);
});

test('new admission cannot adopt saved state and resume cannot replace its identity', async () => {
  const f = fixture();
  assert.throws(() => f.session.validateController({ repositoryId: '101', issue: 7,
    controllerCommit: f.scope.controllerCommit, operationId: f.scope.operationId, saved: true }), /reconciliation/);
  const resumed = new DurableOperationSession({ ...f.options, mode: 'resume' });
  assert.throws(() => resumed.validateController({ repositoryId: '101', issue: 7,
    controllerCommit: f.scope.controllerCommit, operationId: randomUUID(), saved: true }), /reconciliation/);
  await resumed.start();
  assert.deepEqual(f.events, ['recover', 'claim', 'start']);
});

test('storage denial and uncertain deadlines prevent protected execution', async () => {
  const f = fixture();
  f.store.reserveProtectedAction = async () => ({ allowed: false });
  await f.session.start();
  f.session.bindContext(f.scope.contextSha256, f.profileReference);
  await assert.rejects(f.session.protectedAction('protected-git-push', 'push:1', 'fixture/repo', Buffer.from('commit'),
    async () => assert.fail('denied action ran')), /reconciliation/);
  f.session.deadline = 0;
  await assert.rejects(f.session.reserve('model'), /reconciliation/);
});

test('exhausted resumes do not claim ownership and confirmed start denial releases only with proof', async () => {
  const exhausted = fixture();
  exhausted.row.controller_attempts = 8;
  const resumed = new DurableOperationSession({ ...exhausted.options, mode: 'resume' });
  await assert.rejects(resumed.start(), /reconciliation/);
  assert.deepEqual(exhausted.events, ['recover']);

  const denied = fixture();
  denied.store.startActiveTime = async () => ({ allowed: false });
  await assert.rejects(denied.session.start(), /reconciliation/);
  assert.equal(denied.session.admissionReleased, true);
  assert.deepEqual(denied.events.slice(-2), ['proof', 'release']);

  const uncertain = fixture();
  uncertain.store.startActiveTime = async () => { throw new Error('Storage uncertain'); };
  await assert.rejects(uncertain.session.start(), /Storage uncertain/);
  assert.equal(uncertain.events.includes('release'), false);
});
