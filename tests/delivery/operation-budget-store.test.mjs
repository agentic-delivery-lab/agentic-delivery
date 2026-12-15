import assert from 'node:assert/strict';
import { test } from 'node:test';
import { OperationBudgetStore } from '../../scripts/lib/operation-budget-store.mjs';

const scope = { operationId:'12345678-1234-4234-8234-123456789012', repositoryId:'101', issue:7,
  controllerCommit:'a'.repeat(40), policySha256:'b'.repeat(64), contextSha256:'c'.repeat(64), runtimeSha256:'d'.repeat(64) };
const fence = { replayKey:'fixture:operation', leaseToken:'123:1', workflowRunId:'123', workflowRunAttempt:1 };
const consumed = { model:0, validation:0, controller:0 };

test('unknown consumption or unsupported resources hold before reaching storage', async () => {
  let calls = 0;
  const store = new OperationBudgetStore({ client:{ query:async () => { calls++; return []; } } });
  await assert.rejects(() => store.initialize(scope, { ...consumed, model:null }, fence), /consumption/i);
  await assert.rejects(() => store.reserve(scope, 'child', 'e'.repeat(64), fence), /resource/i);
  await assert.rejects(() => store.reserve(scope, 'model', 'e'.repeat(64), { ...fence, leaseToken:'wrong' }), /lease/i);
  assert.equal(calls, 0);
});

test('storage uncertainty never returns a fresh allowance or leaks diagnostics', async () => {
  const store = new OperationBudgetStore({ client:{ query:async () => { throw new Error('credential=secret-value'); } } });
  await assert.rejects(() => store.initialize(scope, consumed, fence), (error) => {
    assert.equal(error.code, 'OPERATION_BUDGET_HOLD');
    assert.doesNotMatch(error.message, /secret-value/); return true;
  });
});


test('withdrawn universal tool budget cannot reserve or query storage', async () => {
  let calls = 0;
  const store = new OperationBudgetStore({ client: { query: async () => { calls++; return []; } } });
  await assert.rejects(() => store.reserve(scope, 'tool', 'e'.repeat(64), fence), /resource/);
  assert.equal(calls, 0);
});

test('withdrawn native transport budget cannot reserve or query storage', async () => {
  let calls = 0;
  const store = new OperationBudgetStore({ client: { query: async () => { calls++; return []; } } });
  await assert.rejects(() => store.reserve(scope, 'transport', 'e'.repeat(64), fence), /resource/);
  assert.equal(calls, 0);
});

test('recovery observation requires exact native scope and never invents a missing operation', async () => {
  const { operationId, ...identity } = scope;
  let calls = 0;
  const store = new OperationBudgetStore({ client: { query: async () => { calls++; return []; } } });
  await assert.rejects(() => store.observeForRecovery({ ...identity, operationId }, fence), /scope/i);
  await assert.rejects(() => store.observeForRecovery({ ...identity, repositoryId: '0' }, fence), /scope/i);
  await assert.rejects(() => store.observeForRecovery(identity, { ...fence, leaseToken: 'wrong' }), /lease/i);
  assert.equal(calls, 0);
  await assert.rejects(() => store.observeForRecovery(identity, fence), /readmission/i);
  assert.equal(calls, 1);
});

test('recovery observation returns only an existing matched record and redacts storage failures', async () => {
  const { operationId, ...identity } = scope;
  const row = { operation_id: operationId, model_turns: 2, validation_attempts: 1, controller_attempts: 3 };
  const store = new OperationBudgetStore({ client: { query: async () => [row] } });
  assert.deepEqual(await store.observeForRecovery(identity, fence), row);
  const uncertain = new OperationBudgetStore({ client: { query: async () => { throw new Error('credential=secret-value'); } } });
  await assert.rejects(() => uncertain.observeForRecovery(identity, fence), (error) => {
    assert.equal(error.code, 'OPERATION_BUDGET_HOLD');
    assert.doesNotMatch(error.message, /secret-value/); return true;
  });
});
