import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { OperationBudgetStore } from '../../scripts/lib/operation-budget-store.mjs';

const scope = { operationId:'12345678-1234-4234-8234-123456789012', repositoryId:'101', issue:7,
  controllerCommit:'a'.repeat(40), policySha256:'b'.repeat(64), contextSha256:'c'.repeat(64), runtimeSha256:'d'.repeat(64) };
const fence = { replayKey:'fixture:operation', leaseToken:'123:1', workflowRunId:'123', workflowRunAttempt:1 };
const consumed = { model:0, validation:0, controller:0, activeTimeMs:0 };

test('active-time migration keeps the segment and its exact receipt fence durable', async () => {
  const migration = await readFile(new URL('../../api/github/migrations/0011-operation-active-time.sql', import.meta.url), 'utf8');
  assert.match(migration, /ADD COLUMN IF NOT EXISTS active_time_spent_ms bigint/);
  assert.match(migration, /delivery_operation_active_time_nonnegative CHECK/);
  assert.doesNotMatch(migration, /active_time_spent_ms bigint NOT NULL DEFAULT 0/);
  for (const column of ['active_time_receipt_replay_key', 'active_time_lease_token',
    'active_time_owner_run_id', 'active_time_owner_run_attempt', 'active_time_started_at']) {
    assert.match(migration, new RegExp(`ADD COLUMN IF NOT EXISTS ${column}`));
  }
  assert.match(migration, /active_time_lease_token = active_time_owner_run_id \|\| ':' \|\| active_time_owner_run_attempt::text/);
  assert.match(migration, /active_time_started_at IS NOT NULL/);
  assert.match(migration, /active_time_spent_ms IS NOT NULL/);
  assert.doesNotMatch(migration, /DELETE FROM public\.delivery_operation_budgets/i);
  const ownerMigration = await readFile(new URL('../../api/github/migrations/0012-operation-execution-owner.sql', import.meta.url), 'utf8');
  assert.match(ownerMigration, /CREATE TABLE IF NOT EXISTS public\.delivery_operation_execution_owners/);
  assert.match(ownerMigration, /owner_key = 'factory-account'/);
  assert.match(ownerMigration, /active_time_request_key text/);
  assert.match(ownerMigration, /active_time_started_at timestamptz/);
  assert.match(ownerMigration, /active_time_request_key IS NOT NULL AND active_time_request_key ~/);
  assert.match(ownerMigration, /PRIMARY KEY/);
  assert.doesNotMatch(ownerMigration, /expires_at|DELETE FROM public\.delivery_operation_execution_owners/i);
});

test('unknown consumption or unsupported resources hold before reaching storage', async () => {
  let calls = 0;
  const store = new OperationBudgetStore({ client:{ query:async () => { calls++; return []; } } });
  await assert.rejects(() => store.initialize(scope, { ...consumed, model:null }, fence), /consumption/i);
  await assert.rejects(() => store.initialize(scope, { ...consumed, activeTimeMs:null }, fence), /consumption/i);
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

test('active-time admission binds one live owner before execution', async () => {
  const calls = [];
  const row = { operation_id: scope.operationId, controller_attempts: 1, active_time_owner_run_id: '123', active_time_owner_run_attempt: 1 };
  const store = new OperationBudgetStore({ client: { query: async (statement, values) => { calls.push({ statement, values }); return [row]; } } });
  const result = await store.startActiveTime(scope, 'e'.repeat(64), fence);
  assert.deepEqual(result, { allowed: true, consumption: row });
  assert.match(calls[0].statement, /active_time_started_at IS NULL/);
  assert.match(calls[0].statement, /active_time_receipt_replay_key = \$8/);
  assert.match(calls[0].statement, /active_time_lease_token = \$9/);
  assert.match(calls[0].statement, /delivery_operation_execution_owners/);
  assert.match(calls[0].statement, /FOR UPDATE OF b,e/);
  assert.match(calls[0].statement, /e\.active_time_request_key IS NULL/);
  assert.match(calls[0].statement, /b\.controller_attempts < 8/);
  assert.match(calls[0].statement, /r\.lease_expires_at > clock_timestamp\(\)/);
  assert.equal(calls[0].values.at(-1), 'e'.repeat(64));
});

test('resource reservations hold when active-time history is unknown', async () => {
  let statement;
  const store = new OperationBudgetStore({ client: { query: async (sql) => { statement = sql; return []; } } });
  assert.deepEqual(await store.reserve(scope, 'model', 'f'.repeat(64), fence), { allowed: false });
  assert.match(statement, /b\.active_time_spent_ms IS NOT NULL/);
});

test('resource reservations require the exact active-time owner and positive database-clock time', async () => {
  let statement;
  const store = new OperationBudgetStore({ client: { query: async (sql) => { statement = sql; return []; } } });
  assert.deepEqual(await store.reserve(scope, 'model', 'f'.repeat(64), fence), { allowed: false });
  assert.match(statement, /active_time_receipt_replay_key = \$8/);
  assert.match(statement, /active_time_lease_token = \$9/);
  assert.match(statement, /active_time_owner_run_id = \$10/);
  assert.match(statement, /active_time_owner_run_attempt = \$11::integer/);
  assert.match(statement, /clock_timestamp\(\) >= b\.active_time_started_at/);
  assert.match(statement, /active_time_spent_ms \+ FLOOR\(EXTRACT\(EPOCH FROM \(clock_timestamp\(\) - b\.active_time_started_at\)\) \* 1000\)::bigint < 1800000/);
  assert.match(statement, /delivery_operation_execution_owners/);
});

test('the account execution owner is exclusive and release requires clean shutdown and revocation', async () => {
  const calls = [];
  const ownership = { owner_key:'factory-account', operation_id:scope.operationId };
  const store = new OperationBudgetStore({ client:{ query:async (statement, values) => {
    calls.push({ statement, values });
    return [ownership];
  } } });
  assert.deepEqual(await store.claimExecutionOwnership(scope,fence),{allowed:true,ownership});
  assert.match(calls[0].statement,/ON CONFLICT \(owner_key\) DO NOTHING/);
  assert.match(calls[0].statement,/FOR UPDATE/);
  assert.match(calls[0].statement,/r\.lease_expires_at > clock_timestamp\(\)/);
  await assert.rejects(() => store.releaseExecutionOwnership(scope,fence,{shutdownConfirmed:false,tokenRevocationConfirmed:true}),/unconfirmed/);
  await assert.rejects(() => store.releaseExecutionOwnership(scope,fence,{shutdownConfirmed:true,tokenRevocationConfirmed:false}),/unconfirmed/);
  assert.equal(calls.length,1);
  assert.deepEqual(await store.releaseExecutionOwnership(scope,fence,{shutdownConfirmed:true,tokenRevocationConfirmed:true}),
    {released:true,operationId:scope.operationId,reconciled:false});
  assert.match(calls[1].statement,/active_time_started_at IS NULL/);
  assert.match(calls[1].statement,/delivery_operation_execution_owners/);
  assert.equal(calls[1].values[7],fence.replayKey);
});

test('lost execution-owner release response succeeds only after settled-budget readback', async () => {
  const statements = [];
  const store = new OperationBudgetStore({ client:{ query:async (statement) => {
    statements.push(statement);
    if (statements.length === 1) throw new Error('Fixture response lost after delete commit');
    return [{operation_id:scope.operationId,active_time_spent_ms:12,active_time_started_at:null,owner_operation_id:null}];
  } } });
  assert.deepEqual(await store.releaseExecutionOwnership(scope,fence,
    {shutdownConfirmed:true,tokenRevocationConfirmed:true}),
  {released:true,operationId:scope.operationId,reconciled:true});
  assert.match(statements[0],/^DELETE FROM public\.delivery_operation_execution_owners/);
  assert.match(statements[1],/^SELECT b\.operation_id/);

  const stillOwned = new OperationBudgetStore({ client:{ query:async (statement) => {
    if (statement.startsWith('DELETE FROM')) throw new Error('Fixture response lost');
    return [{operation_id:scope.operationId,active_time_spent_ms:12,active_time_started_at:null,
      owner_operation_id:scope.operationId}];
  } } });
  await assert.rejects(() => stillOwned.releaseExecutionOwnership(scope,fence,
    {shutdownConfirmed:true,tokenRevocationConfirmed:true}),/release is uncertain/);
});

test('renewed-fence recovery settles once and transfers only after shutdown and revocation', async () => {
  const calls = [];
  const ownership = { owner_key:'factory-account', operation_id:scope.operationId, active_time_spent_ms:901 };
  const store = new OperationBudgetStore({ client:{ query:async (statement, values) => {
    calls.push({ statement, values });
    if (statement.startsWith('SELECT b.*')) return [{
      operation_id: scope.operationId, origin_repository_id: scope.repositoryId, source_issue_number: scope.issue,
      controller_commit: scope.controllerCommit, policy_sha256: scope.policySha256, context_sha256: scope.contextSha256,
      runtime_sha256: scope.runtimeSha256, model_turns: 1, validation_attempts: 0, controller_attempts: 1,
      active_time_spent_ms: 901, active_time_receipt_replay_key: null, active_time_lease_token: null,
      active_time_owner_run_id: null, active_time_owner_run_attempt: null, active_time_started_at: null,
    }];
    return [ownership];
  } } });
  const identity = {...scope};
  delete identity.operationId;
  const renewedFence = { replayKey:'fixture:renewed-operation', leaseToken:'124:2', workflowRunId:'124', workflowRunAttempt:2 };
  const previousOwner = { fence, activeTimeRequestKey:'e'.repeat(64), activeTimeStartedAt:'2026-01-01T00:00:00Z' };
  await assert.rejects(() => store.recoverExecutionOwnership(identity,renewedFence,{shutdownConfirmed:false,tokenRevocationConfirmed:true}),/unconfirmed/);
  await assert.rejects(() => store.recoverExecutionOwnership(identity,renewedFence,{shutdownConfirmed:true,tokenRevocationConfirmed:false}),/unconfirmed/);
  assert.equal(calls.length,0);
  await assert.rejects(() => store.recoverExecutionOwnership(identity,renewedFence,
    {shutdownConfirmed:true,tokenRevocationConfirmed:true}),/evidence is incomplete/);
  assert.deepEqual(await store.recoverExecutionOwnership(identity,renewedFence,{previousOwner,shutdownConfirmed:true,tokenRevocationConfirmed:true}),
    {allowed:true,ownership});
  assert.match(calls[0].statement,/SELECT b\.\*/);
  assert.match(calls[1].statement,/FOR UPDATE OF b,e/);
  assert.match(calls[1].statement,/statement_timestamp\(\) - b\.active_time_started_at/);
  assert.match(calls[1].statement,/b\.active_time_receipt_replay_key = e\.receipt_replay_key/);
  assert.match(calls[1].statement,/b\.active_time_started_at = e\.active_time_started_at/);
  assert.match(calls[1].statement,/e\.active_time_request_key ~/);
  assert.match(calls[1].statement,/UPDATE public\.delivery_operation_execution_owners/);
  assert.match(calls[1].statement,/receipt_replay_key = \$7, lease_token = \$8/);
  assert.match(calls[1].statement,/r\.replay_key = \$7 AND r\.status = 'running'/);
  assert.match(calls[1].statement,/b\.operation_id = \$11::uuid/);
  assert.match(calls[1].statement,/e\.receipt_replay_key = \$12/);
  assert.match(calls[1].statement,/e\.active_time_request_key IS NOT DISTINCT FROM \$16::text/);
  assert.match(calls[1].statement,/e\.active_time_started_at IS NOT DISTINCT FROM \$17::timestamptz/);
  assert.doesNotMatch(calls[1].statement,/DELETE FROM public\.delivery_operation_execution_owners/);
  assert.deepEqual(calls[1].values,[identity.repositoryId,identity.issue,identity.controllerCommit,
    identity.policySha256,identity.contextSha256,identity.runtimeSha256,renewedFence.replayKey,
    renewedFence.leaseToken,renewedFence.workflowRunId,renewedFence.workflowRunAttempt,scope.operationId,
    fence.replayKey,fence.leaseToken,fence.workflowRunId,fence.workflowRunAttempt,
    previousOwner.activeTimeRequestKey,previousOwner.activeTimeStartedAt]);
});

test('owner observation retains the exact fence and segment without authorizing transfer', async () => {
  const { operationId, ...identity } = scope;
  const row = { receipt_replay_key: fence.replayKey, lease_token: fence.leaseToken,
    workflow_run_id: fence.workflowRunId, workflow_run_attempt: 1,
    active_time_request_key: 'e'.repeat(64), active_time_started_at: '2026-01-01 00:00:00.123456+00' };
  let statement;
  const store = new OperationBudgetStore({ client: { query: async (sql) => { statement = sql; return [row]; } } });
  assert.deepEqual(await store.observeExecutionOwnerForRecovery(identity, fence), {
    fence, activeTimeRequestKey: row.active_time_request_key, activeTimeStartedAt: row.active_time_started_at,
  });
  assert.match(statement, /e\.operation_id = b\.operation_id/);
  assert.match(statement, /b\.active_time_started_at = e\.active_time_started_at/);
  row.active_time_started_at = null;
  await assert.rejects(store.observeExecutionOwnerForRecovery(identity, fence), /incomplete/);
  assert.equal(operationId, scope.operationId);
});

test('active-time read and settlement require the same live owner and confirmed shutdown', async () => {
  let calls = 0;
  const statements = [];
  const store = new OperationBudgetStore({ client: { query: async (statement) => {
    calls++;
    statements.push(statement);
    return calls === 1 ? [{ active_time_remaining_ms: '456', receipt_remaining_ms:'789' }] : [{ active_time_spent_ms: '900' }];
  } } });
  const remaining = await store.remainingActiveTime(scope, fence);
  assert.equal(remaining.remainingMs, 456);
  assert.equal(remaining.receiptRemainingMs, 789);
  assert.match(statements[0], /statement_timestamp\(\) >= b\.active_time_started_at/);
  assert.match(statements[0], /active_time_receipt_replay_key = \$8/);
  assert.match(statements[0], /active_time_lease_token = \$9/);
  assert.match(statements[0], /delivery_operation_execution_owners/);
  assert.match(statements[0], /e\.active_time_started_at = b\.active_time_started_at/);
  assert.match(statements[0], /e\.active_time_request_key ~/);
  await assert.rejects(() => store.settleActiveTime(scope, fence, { shutdownConfirmed: false }), /shutdown is unconfirmed/);
  assert.equal(calls, 1);
  const settled = await store.settleActiveTime(scope, fence, { shutdownConfirmed: true });
  assert.equal(settled.active_time_spent_ms, '900');
  assert.match(statements[1], /statement_timestamp\(\) >= b\.active_time_started_at/);
  assert.match(statements[1], /active_time_receipt_replay_key = \$8/);
  assert.match(statements[1], /active_time_lease_token = \$9/);
  assert.match(statements[1], /delivery_operation_execution_owners/);
  assert.equal(calls, 2);
});

test('missing active-time state holds and exhausted admission is denied', async () => {
  const store = new OperationBudgetStore({ client: { query: async () => [] } });
  assert.deepEqual(await store.startActiveTime(scope, 'e'.repeat(64), fence), { allowed: false });
  await assert.rejects(() => store.remainingActiveTime(scope, fence), /requires readmission/);
  await assert.rejects(() => store.startActiveTime(scope, 'invalid', fence), /request identity/);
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

test('budget identity recovery uses durable consumption without a local operation ID', async () => {
  const { operationId, ...identity } = scope;
  const row = {
    operation_id: operationId, origin_repository_id: '101', source_issue_number: 7,
    controller_commit: scope.controllerCommit, policy_sha256: scope.policySha256,
    context_sha256: scope.contextSha256, runtime_sha256: scope.runtimeSha256,
    model_turns: 2, validation_attempts: 1, controller_attempts: 3, active_time_spent_ms: '456',
    active_time_receipt_replay_key: null, active_time_lease_token: null, active_time_owner_run_id: null,
    active_time_owner_run_attempt: null, active_time_started_at: null,
  };
  const store = new OperationBudgetStore({ client: { query: async () => [row] } });
  assert.deepEqual(await store.recoverBudgetIdentity(identity, fence), {
    scope, consumption: { model: 2, validation: 1, controller: 3, activeTimeMs: 456 }, unsettled: false,
  });
  Object.assign(row, { active_time_receipt_replay_key: 'fixture:previous', active_time_lease_token: '123:1',
    active_time_owner_run_id: '123', active_time_owner_run_attempt: 1, active_time_started_at: '2026-01-01T00:00:00Z' });
  assert.equal((await store.recoverBudgetIdentity(identity, fence)).unsettled, true);
  for (const change of [
    { operation_id: 'new' }, { origin_repository_id: '102' }, { context_sha256: 'e'.repeat(64) },
    { model_turns: 9 }, { validation_attempts: null }, { active_time_spent_ms: null }, { active_time_spent_ms: '9007199254740992' },
    { active_time_started_at: null }, { active_time_lease_token: '123:2' },
  ]) {
    const invalid = new OperationBudgetStore({ client: { query: async () => [{ ...row, ...change }] } });
    await assert.rejects(invalid.recoverBudgetIdentity(identity, fence), /readmission/i);
  }
  delete row.active_time_started_at;
  await assert.rejects(store.recoverBudgetIdentity(identity, fence), /readmission/i);
});
