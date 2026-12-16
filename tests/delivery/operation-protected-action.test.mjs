import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runReservedProtectedAction } from '../../scripts/lib/operation-protected-action.mjs';
import { OperationBudgetStore } from '../../scripts/lib/operation-budget-store.mjs';

const scope = { operationId:'12345678-1234-4234-8234-123456789012', repositoryId:'101', issue:7,
  controllerCommit:'a'.repeat(40), policySha256:'b'.repeat(64), contextSha256:'c'.repeat(64), runtimeSha256:'d'.repeat(64) };
const fence = { replayKey:'fixture:operation', leaseToken:'123:1', workflowRunId:'123', workflowRunAttempt:1 };
const action = { scope, fence, actionId:'publish:comment:7', kind:'protected-github-write', target:'POST /issues/7/comments', payload:Buffer.from('original') };

test('reserves the exact payload before execution and never executes a duplicate', async () => {
  const keys = new Set();
  const store = {
    async reserveProtectedAction(_scope, kind, key) {
      assert.equal(kind, action.kind);
      if (keys.has(key)) return { allowed:false };
      keys.add(key); return { allowed:true };
    },
    async remainingActiveTime() { return { remainingMs:10_000, receiptRemainingMs:10_000 }; },
  };
  let executions = 0;
  const execute = async ({ payload, signal }) => {
    executions++; assert.equal(payload.toString(), 'original'); assert.equal(signal.aborted, false); return 'done';
  };
  const payload = Buffer.from('original');
  const result = runReservedProtectedAction({ ...action, store, payload }, execute);
  payload.fill(0);
  assert.equal(await result, 'done');
  await assert.rejects(runReservedProtectedAction({ ...action, store }, execute), /reconciliation/);
  assert.equal(executions, 1);
  await assert.rejects(runReservedProtectedAction({ ...action, store, payload:Buffer.from('different') }, execute), /reconciliation/);
  await runReservedProtectedAction({ ...action, store, actionId:'publish:comment:8', payload:Buffer.from('different') }, async () => { executions++; });
  assert.equal(executions, 2);
});

test('uncertain storage, expired time and cancellation cannot execute', async () => {
  let calls = 0;
  const execute = () => { calls++; };
  const store = { reserveProtectedAction:async () => ({ allowed:true }), remainingActiveTime:async () => ({ remainingMs:0, receiptRemainingMs:1000 }) };
  await assert.rejects(runReservedProtectedAction({ ...action, store }, execute), /reconciliation/);
  await assert.rejects(runReservedProtectedAction({ ...action, store:{ ...store,
    reserveProtectedAction:async () => { throw new Error('uncertain'); } } }, execute), /uncertain/);
  await assert.rejects(runReservedProtectedAction({ ...action, store, signal:AbortSignal.abort() }, execute), /reconciliation/);
  assert.equal(calls, 0);
});

test('scope and fence cannot change while the reservation is in flight', async () => {
  const mutableScope = { ...scope }, mutableFence = { ...fence };
  const store = {
    async reserveProtectedAction(savedScope, _kind, _key, _digest, savedFence) {
      mutableScope.operationId = 'changed'; mutableFence.leaseToken = 'changed';
      assert.deepEqual(savedScope, scope); assert.deepEqual(savedFence, fence);
      return { allowed:true };
    },
    async remainingActiveTime(savedScope, savedFence) {
      assert.deepEqual(savedScope, scope); assert.deepEqual(savedFence, fence);
      return { remainingMs:1000, receiptRemainingMs:500 };
    },
  };
  await runReservedProtectedAction({ ...action, scope:mutableScope, fence:mutableFence, store }, () => {});
  await assert.rejects(runReservedProtectedAction({ ...action, store:{ ...store,
    remainingActiveTime:async () => ({ remainingMs:1000, receiptRemainingMs:0 }) } }, () => assert.fail()), /reconciliation/);
});

test('store requires a valid action and fences its durable insert', async () => {
  let captured;
  const store = new OperationBudgetStore({ client:{ query:async (sql, values) => {
    captured = { sql, values }; return [{ operation_id:scope.operationId }];
  } } });
  const key = 'e'.repeat(64);
  assert.deepEqual(await store.reserveProtectedAction(scope, action.kind, key, 'f'.repeat(64), fence), { allowed:true });
  assert.match(captured.sql, /active_time_started_at/);
  assert.match(captured.sql, /delivery_operation_execution_owners/);
  assert.match(captured.sql, /webhook_controller_receipts/);
  assert.match(captured.sql, /ON CONFLICT \(operation_id,request_key\) DO NOTHING/);
  assert.deepEqual(captured.values.slice(-3), [key, action.kind, 'f'.repeat(64)]);
  await assert.rejects(store.reserveProtectedAction(scope, 'model', key, 'f'.repeat(64), fence));
  await assert.rejects(store.reserveProtectedAction(scope, action.kind, 'invalid', 'f'.repeat(64), fence));
});
