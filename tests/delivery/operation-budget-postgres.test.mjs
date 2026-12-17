import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { OperationBudgetStore } from '../../scripts/lib/operation-budget-store.mjs';
import { runReservedProtectedAction } from '../../scripts/lib/operation-protected-action.mjs';
import { hostRecoveryScope, recoverHostExecution } from '../../scripts/lib/operation-host-recovery.mjs';
import { NeonReplayStore } from '../../scripts/lib/neon-replay-store.mjs';
import { DurableOperationSession } from '../../scripts/lib/operation-controller-session.mjs';
import { currentOperationPolicyReference } from '../../scripts/lib/operation-budget-policy.mjs';

const socket = process.env.AGENTIC_OPERATION_BUDGET_TEST_SOCKET;
const databaseUrl = process.env.AGENTIC_OPERATION_BUDGET_TEST_DATABASE_URL;
if (databaseUrl) {
  const target = new URL(databaseUrl);
  if (!['localhost','127.0.0.1','[::1]'].includes(target.hostname) || target.pathname !== '/operation_budget_test') throw new Error('Operation budget SQL tests require their dedicated local disposable database.');
}
const enabled = Boolean(socket || databaseUrl);
function literal(value) {
  if (value === null) return 'NULL';
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
  if (typeof value === 'string') return `'${value.replaceAll("'", "''")}'`;
  throw new Error('Unsupported disposable-fixture parameter.');
}
// Feed stdin explicitly so SQL values never enter process arguments or shell syntax.
async function databaseQuery(statement, values = []) {
  const sql = values.length ? `PREPARE operation_fixture AS ${statement}; EXECUTE operation_fixture(${values.map(literal).join(',')});` : statement;
  const args = ['-X','-q','--csv','-v','ON_ERROR_STOP=1'];
  if (socket) args.push('-h',socket,'-U','adl_fixture','-d','postgres'); else args.push('--dbname',databaseUrl);
  return new Promise((resolve,reject) => {
    const child = execFile('psql',args,{timeout:15000,maxBuffer:1024*1024},(error,stdout) => error ? reject(error) : resolve(stdout.trim()));
    child.stdin.end(sql);
  });
}
const client = { query:async (statement,values) => {
  const output = await databaseQuery(statement,values);
  if (!output) return [];
  // The fixture returns only UUID/hex/numeric/timestamp columns, never CSV text payloads.
  const [header,...lines] = output.split(/\r?\n/);
  const columns = header.split(',');
  const nullableBudgetFields = new Set(['active_time_receipt_replay_key','active_time_lease_token',
    'active_time_owner_run_id','active_time_owner_run_attempt','active_time_started_at','active_time_spent_ms','active_time_request_key']);
  return lines.filter(Boolean).map((line) => Object.fromEntries(line.split(',').map((value,index) =>
    [columns[index], value === '' && (statement.startsWith('SELECT b.* FROM public.delivery_operation_budgets AS b')
      || statement.startsWith('SELECT e.receipt_replay_key,e.lease_token,e.workflow_run_id,e.workflow_run_attempt'))
      && nullableBudgetFields.has(columns[index]) ? null
      : /^(model_turns|validation_attempts|controller_attempts|active_time_spent_ms|active_time_remaining_ms|receipt_remaining_ms)$/.test(columns[index]) ? Number(value) : value])));
} };
const key = (value) => createHash('sha256').update(value).digest('hex');

test('real PostgreSQL receipt retry resumes the same durable session without replaying protected actions', {skip:!enabled}, async () => {
  await migrateBudgetFixture();
  const scope = { operationId:randomUUID(), repositoryId:'101', issue:7311, controllerCommit:'a'.repeat(40),
    policySha256:currentOperationPolicyReference().sha256, contextSha256:'c'.repeat(64), runtimeSha256:'d'.repeat(64) };
  const replayKey = `receipt-resume:${randomUUID()}`;
  const first = {replayKey, leaseToken:'7311:1', workflowRunId:'7311', workflowRunAttempt:1};
  const next = {replayKey, leaseToken:'7312:1', workflowRunId:'7312', workflowRunAttempt:1};
  const profileReference = {id:'fixture', controllerCommit:scope.controllerCommit};
  const receipts = new NeonReplayStore({client});
  const store = new OperationBudgetStore({client});
  const identity = fence => ({ originRepository:'fixture/repo', originRepositoryId:scope.repositoryId,
    sourceIssueNumber:scope.issue, controllerCommit:scope.controllerCommit, workflowRunId:fence.workflowRunId,
    workflowRunAttempt:fence.workflowRunAttempt });
  const session = (fence, mode) => new DurableOperationSession({store, scope, fence, profileReference, mode,
    async confirmShutdown() { return {scope, fence, shutdownConfirmed:true, tokenRevocationConfirmed:true}; } });
  const admit = async fence => {
    await receipts.ensureControllerReceipt(replayKey);
    assert.equal((await receipts.claimController(replayKey,{leaseToken:fence.leaseToken})).status,'claimed');
    await receipts.recordControllerIdentity(replayKey,{leaseToken:fence.leaseToken,identity:identity(fence)});
  };
  let executions = 0;
  const publish = async () => { executions++; };
  const action = s => s.protectedAction('protected-github-write','comment:plan','POST /issues/7311/comments',Buffer.from('{}'),publish);
  const finish = s => s.finish({shutdownConfirmed:true,tokenRevocationConfirmed:true});
  try {
    await admit(first);
    const original = session(first,'new');
    await original.start(); original.bindContext(scope.contextSha256,profileReference);
    await original.reserve('model'); await original.reserve('validation'); await action(original);
    const settled = original.snapshot(await finish(original));
    await receipts.retryController(replayKey,{leaseToken:first.leaseToken,identity:identity(first),baseDelayMs:0,maxDelayMs:0});
    await admit(next);
    const resumed = session(next,'resume');
    const consumed = resumed.snapshot(await resumed.start());
    resumed.bindContext(scope.contextSha256,profileReference);
    assert.equal(consumed.model,1); assert.equal(consumed.validation,1); assert.equal(consumed.controller,2);
    assert.ok(consumed.activeTimeMs >= settled.activeTimeMs);
    await assert.rejects(action(resumed), /reconciliation/);
    assert.equal(executions,1, 'a retried receipt cannot repeat a protected write');
    assert.equal((await store.reserve(scope,'model',key('stale-receipt'),first)).allowed,false);
    await resumed.reserve('model');
    await resumed.protectedAction('protected-github-write','comment:result','POST /issues/7311/comments',Buffer.from('{}'),publish);
    assert.equal(executions,2);
    const final = resumed.snapshot(await finish(resumed));
    assert.equal(final.model,2); assert.equal(final.validation,1); assert.equal(final.controller,2);
    await receipts.completeController(replayKey,{leaseToken:next.leaseToken,identity:identity(next)});
    assert.equal((await receipts.controllerReceipt(replayKey)).status,'completed');
    assert.equal((await receipts.claimController(replayKey,{leaseToken:'7313:1'})).status,'completed');
  } finally {
    await databaseQuery('DELETE FROM public.delivery_operation_execution_owners WHERE operation_id=$1::uuid',[scope.operationId]);
    await databaseQuery('DELETE FROM public.delivery_operation_reservations WHERE operation_id=$1::uuid',[scope.operationId]);
    await databaseQuery('DELETE FROM public.delivery_operation_budgets WHERE operation_id=$1::uuid',[scope.operationId]);
    await databaseQuery('DELETE FROM public.webhook_controller_receipts WHERE replay_key=$1',[replayKey]);
  }
});

async function migrateBudgetFixture() {
  const migrations = new URL('../../api/github/migrations/',import.meta.url);
  for (const file of (await readdir(migrations)).filter((name) => name.endsWith('.sql')).sort()) await databaseQuery(await readFile(new URL(file,migrations),'utf8'));
  await databaseQuery(await readFile(new URL('0009-operation-resource-budgets.sql',migrations),'utf8'));
  await databaseQuery(await readFile(new URL('0011-operation-active-time.sql',migrations),'utf8'));
  await databaseQuery(await readFile(new URL('0012-operation-execution-owner.sql',migrations),'utf8'));
}

test('real PostgreSQL protected actions require the live owner and cannot be replayed', {skip:!enabled}, async () => {
  await migrateBudgetFixture();
  const scope = { operationId:randomUUID(), repositoryId:'101', issue:7291, controllerCommit:'a'.repeat(40),
    policySha256:'b'.repeat(64), contextSha256:'c'.repeat(64), runtimeSha256:'d'.repeat(64) };
  const fence = { replayKey:'protected-fixture:'+randomUUID(), leaseToken:'729:1', workflowRunId:'729', workflowRunAttempt:1 };
  const store = new OperationBudgetStore({client});
  await databaseQuery(`INSERT INTO public.webhook_controller_receipts
    (replay_key,status,lease_token,lease_expires_at,expires_at,origin_repository,origin_repository_id,
     source_issue_number,controller_commit,workflow_run_id,workflow_run_attempt)
    VALUES ($1,'running',$2,clock_timestamp()+interval '5 minutes',clock_timestamp()+interval '1 day',
      'fixture/protected',$3::bigint,$4::integer,$5,$6,$7::integer)`,
  [fence.replayKey,fence.leaseToken,scope.repositoryId,scope.issue,scope.controllerCommit,fence.workflowRunId,1]);
  try {
    await store.initialize(scope,{model:0,validation:0,controller:0,activeTimeMs:0},fence);
    assert.equal((await store.claimExecutionOwnership(scope,fence)).allowed,true);
    assert.equal((await store.reserveProtectedAction(scope,'protected-github-write',key('before'),key('payload'),fence)).allowed,false);
    assert.equal((await store.startActiveTime(scope,key('segment'),fence)).allowed,true);
    await assert.rejects(store.initialize(scope,{model:0,validation:0,controller:0,activeTimeMs:0},fence,
      {requireNew:true}),/readmission/);
    assert.ok((await store.remainingActiveTime(scope,fence)).remainingMs > 0);
    assert.equal((await store.reserveProtectedAction({...scope,repositoryId:'102'},'protected-github-write',key('wrong'),key('payload'),fence)).allowed,false);
    assert.equal((await store.reserveProtectedAction(scope,'protected-github-write',key('wrong-fence'),key('payload'),
      {...fence,leaseToken:'729:2',workflowRunAttempt:2})).allowed,false);
    let executions = 0;
    const request = { store,scope,fence,actionId:'publish:comment:7291',kind:'protected-github-write',target:'POST /issues/7291/comments',payload:Buffer.from('{}') };
    const execute = async ({ signal }) => { assert.equal(signal.aborted,false); executions++; };
    // Each query uses a separate psql connection. Only one contender may run.
    const contenders = await Promise.allSettled([
      runReservedProtectedAction(request,execute),
      runReservedProtectedAction(request,execute),
    ]);
    assert.equal(contenders.filter((result) => result.status === 'fulfilled').length,1);
    assert.equal(contenders.filter((result) => result.status === 'rejected').length,1);
    await assert.rejects(runReservedProtectedAction(request,execute),/reconciliation/);
    await assert.rejects(runReservedProtectedAction({...request,payload:Buffer.from('changed')},execute),/reconciliation/);
    assert.equal(executions,1);
    const budget = await store.initialize(scope,{model:0,validation:0,controller:0,activeTimeMs:0},fence);
    assert.equal(budget.model_turns,0); assert.equal(budget.validation_attempts,0); assert.equal(budget.controller_attempts,1);
    await store.settleActiveTime(scope,fence,{shutdownConfirmed:true});
    assert.equal((await store.reserveProtectedAction(scope,'protected-git-push',key('after'),key('payload'),fence)).allowed,false);
    await store.releaseExecutionOwnership(scope,fence,{shutdownConfirmed:true,tokenRevocationConfirmed:true});
    await databaseQuery('UPDATE public.delivery_operation_budgets SET controller_attempts=8 WHERE operation_id=$1::uuid', [scope.operationId]);
    assert.equal((await store.claimExecutionOwnership(scope,fence)).allowed,false);
  } finally {
    await databaseQuery('DELETE FROM public.delivery_operation_execution_owners WHERE operation_id=$1::uuid',[scope.operationId]);
    await databaseQuery('DELETE FROM public.delivery_operation_reservations WHERE operation_id=$1::uuid',[scope.operationId]);
    await databaseQuery('DELETE FROM public.delivery_operation_budgets WHERE operation_id=$1::uuid',[scope.operationId]);
    await databaseQuery('DELETE FROM public.webhook_controller_receipts WHERE replay_key=$1',[fence.replayKey]);
  }
});

test('real PostgreSQL execution-owner check rejects either partial active-segment pair', {skip:!enabled}, async () => {
  await migrateBudgetFixture();
  const scope = {operationId:randomUUID(),repositoryId:'101',issue:7235,controllerCommit:'a'.repeat(40),
    policySha256:'b'.repeat(64),contextSha256:'c'.repeat(64),runtimeSha256:'d'.repeat(64)};
  const fence = {replayKey:'budget-owner-check:'+randomUUID(),leaseToken:'723:1',workflowRunId:'723',workflowRunAttempt:1};
  await databaseQuery("INSERT INTO public.webhook_controller_receipts " +
    "(replay_key,status,lease_token,lease_expires_at,expires_at,origin_repository,origin_repository_id," +
    "source_issue_number,controller_commit,workflow_run_id,workflow_run_attempt) " +
    "VALUES ($1,'running',$2,clock_timestamp()+interval '5 minutes',clock_timestamp()+interval '1 day'," +
    "'fixture/owner-check',$3::bigint,$4::integer,$5,$6,$7::integer)",
  [fence.replayKey,fence.leaseToken,scope.repositoryId,scope.issue,scope.controllerCommit,fence.workflowRunId,fence.workflowRunAttempt]);
  const store = new OperationBudgetStore({client});
  await store.initialize(scope,{model:0,validation:0,controller:0,activeTimeMs:0},fence);
  const partialOwner = "INSERT INTO public.delivery_operation_execution_owners " +
    "(owner_key,operation_id,origin_repository_id,source_issue_number,receipt_replay_key,lease_token," +
    "workflow_run_id,workflow_run_attempt,active_time_request_key,active_time_started_at) ";
  const checkViolation = (error) => {
    assert.match(String(error.stderr ?? '')+' '+String(error.message),/violates check constraint/i);
    return true;
  };
  try {
    await assert.rejects(databaseQuery(partialOwner +
      "VALUES ('factory-account',$1::uuid,$2::bigint,$3::integer,$4,$5,$6,$7::integer,NULL,clock_timestamp())",
    [scope.operationId,scope.repositoryId,scope.issue,fence.replayKey,fence.leaseToken,fence.workflowRunId,fence.workflowRunAttempt]),checkViolation);
    await assert.rejects(databaseQuery(partialOwner +
      "VALUES ('factory-account',$1::uuid,$2::bigint,$3::integer,$4,$5,$6,$7::integer,$8,NULL)",
    [scope.operationId,scope.repositoryId,scope.issue,fence.replayKey,fence.leaseToken,fence.workflowRunId,fence.workflowRunAttempt,key('owner-check')]),checkViolation);
  } finally {
    await databaseQuery("DELETE FROM public.delivery_operation_execution_owners WHERE operation_id=$1::uuid",[scope.operationId]);
  }
});

test('real PostgreSQL budgets fence origin/attempt, serialize limits and survive duplicate/restarted calls', {skip:!enabled}, async () => {
  await migrateBudgetFixture();
  const scope = {operationId:randomUUID(),repositoryId:'101',issue:7001,controllerCommit:'a'.repeat(40),policySha256:'b'.repeat(64),contextSha256:'c'.repeat(64),runtimeSha256:'d'.repeat(64)};
  const fence = {replayKey:`budget-fixture:${randomUUID()}`,leaseToken:'123:1',workflowRunId:'123',workflowRunAttempt:1};
  await databaseQuery(`INSERT INTO public.webhook_controller_receipts(replay_key,status,lease_token,lease_expires_at,expires_at,origin_repository,origin_repository_id,source_issue_number,controller_commit,workflow_run_id,workflow_run_attempt) VALUES ($1,'running',$2,clock_timestamp()+interval '5 minutes',clock_timestamp()+interval '1 day','fixture/repo',$3::bigint,$4::integer,$5,$6,$7::integer)`,[fence.replayKey,fence.leaseToken,scope.repositoryId,scope.issue,scope.controllerCommit,fence.workflowRunId,fence.workflowRunAttempt]);
  const store = new OperationBudgetStore({client});
  const consumed = {model:0,validation:0,controller:0,activeTimeMs:0};
  await store.initialize(scope,consumed,fence);
  assert.equal((await store.claimExecutionOwnership(scope,fence)).allowed,true);
  assert.deepEqual(await store.claimExecutionOwnership(scope,fence),{allowed:false});
  assert.equal((await store.reserve(scope,'model',key('before-active-owner'),fence)).allowed,false);
  assert.equal((await store.startActiveTime(scope,key('initial-active-owner'),fence)).allowed,true);
  assert.equal((await store.reserve({...scope,repositoryId:'102'},'controller',key('wrong-origin'),fence)).allowed,false);
  assert.equal((await store.reserve(scope,'controller',key('wrong-attempt'),{...fence,workflowRunAttempt:2,leaseToken:'123:2'})).allowed,false);
  const wrongOwner = {replayKey:`budget-wrong-owner:${randomUUID()}`,leaseToken:'124:1',workflowRunId:'124',workflowRunAttempt:1};
  await databaseQuery(`INSERT INTO public.webhook_controller_receipts(replay_key,status,lease_token,lease_expires_at,expires_at,origin_repository,origin_repository_id,source_issue_number,controller_commit,workflow_run_id,workflow_run_attempt) VALUES ($1,'running',$2,clock_timestamp()+interval '5 minutes',clock_timestamp()+interval '1 day','fixture/repo',$3::bigint,$4::integer,$5,$6,$7::integer)`,[wrongOwner.replayKey,wrongOwner.leaseToken,scope.repositoryId,scope.issue,scope.controllerCommit,wrongOwner.workflowRunId,wrongOwner.workflowRunAttempt]);
  assert.deepEqual(await store.claimExecutionOwnership(scope,wrongOwner),{allowed:false});
  assert.equal((await store.reserve(scope,'model',key('wrong-active-owner'),wrongOwner)).allowed,false);
  const concurrentScope = {...scope,operationId:randomUUID(),repositoryId:'102',issue:7002};
  const concurrentFence = {replayKey:`budget-concurrent-owner:${randomUUID()}`,leaseToken:'125:1',workflowRunId:'125',workflowRunAttempt:1};
  await databaseQuery(`INSERT INTO public.webhook_controller_receipts(replay_key,status,lease_token,lease_expires_at,expires_at,origin_repository,origin_repository_id,source_issue_number,controller_commit,workflow_run_id,workflow_run_attempt) VALUES ($1,'running',$2,clock_timestamp()+interval '5 minutes',clock_timestamp()+interval '1 day','fixture/repo-2',$3::bigint,$4::integer,$5,$6,$7::integer)`,[concurrentFence.replayKey,concurrentFence.leaseToken,concurrentScope.repositoryId,concurrentScope.issue,concurrentScope.controllerCommit,concurrentFence.workflowRunId,concurrentFence.workflowRunAttempt]);
  await store.initialize(concurrentScope,consumed,concurrentFence);
  assert.deepEqual(await store.claimExecutionOwnership(concurrentScope,concurrentFence),{allowed:false});
  const attempts = [];
  for (let offset=0; offset<12; offset+=4) attempts.push(...await Promise.all(
    Array.from({length:Math.min(4,12-offset)},(_,i) => store.reserve(scope,'controller',key(`controller-${offset+i}`),fence))));
  assert.equal(attempts.filter((value) => value.allowed).length,7);
  const restarted = new OperationBudgetStore({client});
  const saved = await restarted.initialize(scope,consumed,fence);
  assert.equal(saved.controller_attempts,8);
  assert.equal(Object.hasOwn(saved, 'tool_invocations'), false);
  assert.equal(Object.hasOwn(saved, 'transport_attempts'), false);
  await assert.rejects(() => restarted.reserve(scope,'tool',key('withdrawn-tool-budget'),fence), /resource/);
  await assert.rejects(() => restarted.reserve(scope,'transport',key('withdrawn-native-transport-budget'),fence), /resource/);
  assert.equal((await restarted.reserve(scope,'controller',key('controller-0'),fence)).allowed,false);
  assert.equal((await restarted.reserve(scope,'controller',key('over-limit'),fence)).allowed,false);
  for (const changed of [{policySha256:'e'.repeat(64)},{contextSha256:'e'.repeat(64)},{runtimeSha256:'e'.repeat(64)},{operationId:randomUUID()}]) {
    await assert.rejects(() => restarted.initialize({...scope,...changed},consumed,fence),/readmission/);
  }
  const lostKey = key('lost-model-response');
  const uncertain = new OperationBudgetStore({client:{query:async (sql,values) => {
    await client.query(sql,values); throw new Error('Fixture response lost after commit');
  }}});
  await assert.rejects(() => uncertain.reserve(scope,'model',lostKey,fence),/uncertain/);
  assert.equal((await restarted.reserve(scope,'model',lostKey,fence)).allowed,false);
  assert.equal((await restarted.initialize(scope,consumed,fence)).model_turns,1);
  await databaseQuery(`UPDATE public.webhook_controller_receipts SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE replay_key=$1`,[fence.replayKey]);
  assert.equal((await restarted.reserve(scope,'validation',key('expired-lease'),fence)).allowed,false);
  await databaseQuery(`UPDATE public.webhook_controller_receipts SET lease_expires_at=clock_timestamp()+interval '5 minutes' WHERE replay_key=$1`,[fence.replayKey]);
  assert.equal((await restarted.initialize(scope,consumed,fence)).validation_attempts,0);
  for (const [resource,remaining] of [['model',7],['validation',3]]) {
    for (let i=0;i<remaining;i++) assert.equal((await restarted.reserve(scope,resource,key(`${resource}-${i}`),fence)).allowed,true);
    assert.equal((await restarted.reserve(scope,resource,key(`${resource}-over`),fence)).allowed,false);
  }
  await databaseQuery(`WITH segment AS (
      UPDATE public.delivery_operation_budgets
      SET active_time_started_at=clock_timestamp()-interval '30 minutes 1 millisecond'
      WHERE operation_id=$1::uuid
      RETURNING operation_id,active_time_started_at
    ) UPDATE public.delivery_operation_execution_owners AS e
      SET active_time_started_at=segment.active_time_started_at
      FROM segment WHERE e.operation_id=segment.operation_id`,[scope.operationId]);
  assert.equal((await restarted.reserve(scope,'model',key('after-active-time-deadline'),fence)).allowed,false);
  await restarted.settleActiveTime(scope,fence,{shutdownConfirmed:true});
  await restarted.releaseExecutionOwnership(scope,fence,{shutdownConfirmed:true,tokenRevocationConfirmed:true});
});

test('real PostgreSQL active time has fenced single-owner start and confirmed settlement', {skip:!enabled}, async () => {
  await migrateBudgetFixture();
  const scope = {operationId:randomUUID(),repositoryId:'101',issue:7200,controllerCommit:'a'.repeat(40),
    policySha256:'b'.repeat(64),contextSha256:'c'.repeat(64),runtimeSha256:'d'.repeat(64)};
  const fence = {replayKey:`budget-active-time:${randomUUID()}`,leaseToken:'720:1',workflowRunId:'720',workflowRunAttempt:1};
  await databaseQuery(`INSERT INTO public.webhook_controller_receipts(replay_key,status,lease_token,lease_expires_at,expires_at,origin_repository,origin_repository_id,source_issue_number,controller_commit,workflow_run_id,workflow_run_attempt) VALUES ($1,'running',$2,clock_timestamp()+interval '5 minutes',clock_timestamp()+interval '1 day','fixture/repo',$3::bigint,$4::integer,$5,$6,$7::integer)`,[fence.replayKey,fence.leaseToken,scope.repositoryId,scope.issue,scope.controllerCommit,fence.workflowRunId,fence.workflowRunAttempt]);
  const store = new OperationBudgetStore({client});
  await store.initialize(scope,{model:0,validation:0,controller:0,activeTimeMs:0},fence);
  assert.equal((await store.claimExecutionOwnership(scope,fence)).allowed,true);
  const starts = await Promise.all(['active-owner-a','active-owner-b'].map((name) =>
    store.startActiveTime(scope,key(name),fence)));
  assert.equal(starts.filter((value) => value.allowed).length,1);
  assert.equal((await store.reserve(scope,'model',key('active-owner-model'),fence)).allowed,true);
  const wrongFence = {...fence,replayKey:`other:${randomUUID()}`};
  assert.equal((await store.reserve(scope,'validation',key('wrong-active-owner'),wrongFence)).allowed,false);
  await assert.rejects(store.remainingActiveTime(scope,wrongFence),/requires readmission/);
  await assert.rejects(store.settleActiveTime(scope,wrongFence,{shutdownConfirmed:true}),/settlement is uncertain/);
  const remaining = await store.remainingActiveTime(scope,fence);
  assert.ok(remaining.remainingMs > 0 && remaining.remainingMs <= 1800000);
  await assert.rejects(store.settleActiveTime(scope,fence,{shutdownConfirmed:false}),/shutdown is unconfirmed/);
  await new Promise((resolve) => setTimeout(resolve,25));
  const settled = await store.settleActiveTime(scope,fence,{shutdownConfirmed:true});
  assert.ok(!settled.active_time_owner_run_id);
  assert.ok(!settled.active_time_owner_run_attempt);
  assert.ok(Number(settled.active_time_spent_ms) > 0);
  assert.equal(Number(settled.controller_attempts),1);
  await assert.rejects(store.remainingActiveTime(scope,fence),/requires readmission/);

  const uncertain = new OperationBudgetStore({client:{query:async (statement,values) => {
    const result = await client.query(statement,values);
    throw new Error(result.length ? 'Fixture response lost after active-time commit' : 'Fixture response lost after denial');
  }}});
  const lostRequestKey = key('lost-active-time-response');
  await assert.rejects(uncertain.startActiveTime(scope,lostRequestKey,fence),/uncertain/);
  assert.deepEqual(await store.startActiveTime(scope,lostRequestKey,fence),{allowed:false});
  await store.settleActiveTime(scope,fence,{shutdownConfirmed:true});
  assert.equal((await store.initialize(scope,{model:0,validation:0,controller:0,activeTimeMs:0},fence)).controller_attempts,2);

  await databaseQuery(`UPDATE public.delivery_operation_budgets SET active_time_spent_ms=1800000 WHERE operation_id=$1::uuid`,[scope.operationId]);
  assert.deepEqual(await store.startActiveTime(scope,key('at-active-limit'),fence),{allowed:false});
  await databaseQuery(`UPDATE public.delivery_operation_budgets SET active_time_spent_ms=1800001 WHERE operation_id=$1::uuid`,[scope.operationId]);
  assert.deepEqual(await store.startActiveTime(scope,key('over-active-limit'),fence),{allowed:false});
  await databaseQuery(`WITH segment AS (
      UPDATE public.delivery_operation_budgets
    SET active_time_spent_ms=0,active_time_started_at=clock_timestamp()-interval '30 minutes 1 millisecond',
        active_time_receipt_replay_key=$2,active_time_lease_token=$3,active_time_owner_run_id=$4,
        active_time_owner_run_attempt=$5::integer
      WHERE operation_id=$1::uuid
      RETURNING operation_id,active_time_started_at
    ) UPDATE public.delivery_operation_execution_owners AS e
      SET active_time_request_key=$6,active_time_started_at=segment.active_time_started_at
      FROM segment WHERE e.owner_key='factory-account' AND e.operation_id=segment.operation_id`,
  [scope.operationId,fence.replayKey,fence.leaseToken,fence.workflowRunId,fence.workflowRunAttempt,key('overrun-segment')]);
  assert.equal((await store.reserve(scope,'validation',key('after-active-time-deadline'),fence)).allowed,false);
  const overrun = await store.settleActiveTime(scope,fence,{shutdownConfirmed:true});
  assert.ok(Number(overrun.active_time_spent_ms) > 1800000);
  await store.releaseExecutionOwnership(scope,fence,{shutdownConfirmed:true,tokenRevocationConfirmed:true});
  await databaseQuery(`UPDATE public.delivery_operation_budgets SET active_time_spent_ms=NULL WHERE operation_id=$1::uuid`,[scope.operationId]);
  await assert.rejects(store.initialize(scope,{model:0,validation:0,controller:0,activeTimeMs:0},fence),/readmission/);
  const {operationId, ...recoveryScope} = scope;
  await assert.rejects(store.recoverBudgetIdentity(recoveryScope,fence),/readmission/);
  assert.equal((await store.reserve(scope,'model',key('unknown-active-time'),fence)).allowed,false);
});

test('real PostgreSQL release cannot delete an owner while a concurrent start owns its active segment', {skip:!enabled}, async () => {
  await migrateBudgetFixture();
  const scope = {operationId:randomUUID(),repositoryId:'101',issue:7240,controllerCommit:'a'.repeat(40),
    policySha256:'b'.repeat(64),contextSha256:'c'.repeat(64),runtimeSha256:'d'.repeat(64)};
  const fence = {replayKey:`budget-start-release-race:${randomUUID()}`,leaseToken:'724:1',workflowRunId:'724',workflowRunAttempt:1};
  await databaseQuery(`INSERT INTO public.webhook_controller_receipts
    (replay_key,status,lease_token,lease_expires_at,expires_at,origin_repository,origin_repository_id,
     source_issue_number,controller_commit,workflow_run_id,workflow_run_attempt)
    VALUES ($1,'running',$2,clock_timestamp()+interval '5 minutes',clock_timestamp()+interval '1 day',
     'fixture/start-release-race',$3::bigint,$4::integer,$5,$6,$7::integer)`,
  [fence.replayKey,fence.leaseToken,scope.repositoryId,scope.issue,scope.controllerCommit,fence.workflowRunId,fence.workflowRunAttempt]);
  const store = new OperationBudgetStore({client});
  await store.initialize(scope,{model:0,validation:0,controller:0,activeTimeMs:0},fence);
  assert.equal((await store.claimExecutionOwnership(scope,fence)).allowed,true);
  const suffix = randomUUID().replaceAll('-','');
  const triggerName = `operation_budget_start_race_${suffix}`;
  const functionName = `${triggerName}_pause`;
  await databaseQuery(`CREATE FUNCTION public.${functionName}() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      PERFORM pg_advisory_xact_lock(hashtext('adl-operation-budget-start-release-race'));
      PERFORM pg_sleep(3);
      RETURN NEW;
    END $$;
    CREATE TRIGGER ${triggerName} BEFORE UPDATE OF active_time_started_at
    ON public.delivery_operation_budgets FOR EACH ROW
    WHEN (OLD.operation_id = '${scope.operationId}'::uuid AND OLD.active_time_started_at IS NULL
      AND NEW.active_time_started_at IS NOT NULL)
    EXECUTE FUNCTION public.${functionName}()`);
  try {
    const requestKey = key('start-release-race');
    const starting = store.startActiveTime(scope,requestKey,fence);
    const startDeadline = Date.now()+5000;
    let startEnteredTrigger = false;
    while (Date.now()<startDeadline && !startEnteredTrigger) {
      const state = await client.query("SELECT CASE WHEN pg_try_advisory_lock(hashtext($1)) " +
        "THEN (pg_advisory_unlock(hashtext($1)) AND false) ELSE true END AS start_holds_lock",
      ['adl-operation-budget-start-release-race']);
      startEnteredTrigger = state[0]?.start_holds_lock === 't';
      if (!startEnteredTrigger) await new Promise((resolve) => setTimeout(resolve,10));
    }
    assert.equal(startEnteredTrigger,true,'start query did not enter the synchronized trigger');
    const releasing = store.releaseExecutionOwnership(scope,fence,
      {shutdownConfirmed:true,tokenRevocationConfirmed:true})
      .then(() => ({released:true}), (error) => ({released:false,error}));
    const releaseDeadline = Date.now()+2000;
    let releaseBlockedByStart = false;
    while (Date.now()<releaseDeadline && !releaseBlockedByStart) {
      // databaseQuery runs the DELETE through PREPARE/EXECUTE, so identify
      // that blocked command by its unique receipt key.
      const state = await client.query("SELECT COUNT(*) AS waiting FROM pg_stat_activity " +
        "WHERE datname=current_database() AND usename=current_user " +
        "AND position($1 in query)>0 AND wait_event_type='Lock'",
      [fence.replayKey]);
      releaseBlockedByStart = Number(state[0]?.waiting)>0;
      if (!releaseBlockedByStart) await new Promise((resolve) => setTimeout(resolve,10));
    }
    assert.equal(releaseBlockedByStart,true,'release did not wait for the active start row lock');
    const [started,release] = await Promise.all([starting,releasing]);
    const readback = await client.query(`SELECT b.active_time_started_at AS budget_started_at,
        e.active_time_started_at AS owner_started_at,e.active_time_request_key,e.operation_id AS owner_operation_id
      FROM public.delivery_operation_budgets AS b
      LEFT JOIN public.delivery_operation_execution_owners AS e ON e.owner_key='factory-account'
      WHERE b.operation_id=$1::uuid`,[scope.operationId]);
    assert.equal(readback.length,1);
    if (started.allowed) {
      assert.equal(readback[0].owner_operation_id,scope.operationId);
      assert.equal(readback[0].owner_started_at,readback[0].budget_started_at);
      assert.equal(readback[0].active_time_request_key,requestKey);
      assert.equal(release.released,false);
      assert.match(release.error.message,/release is uncertain/);
    } else {
      assert.equal(readback[0].budget_started_at,'');
      assert.equal(readback[0].owner_operation_id,'');
      assert.equal(release.released,true);
    }
  } finally {
    try {
      const state = await client.query(`SELECT b.active_time_started_at AS budget_started_at,
          e.operation_id AS owner_operation_id
        FROM public.delivery_operation_budgets AS b
        LEFT JOIN public.delivery_operation_execution_owners AS e ON e.owner_key='factory-account'
        WHERE b.operation_id=$1::uuid`,[scope.operationId]);
      if (state.length === 1 && state[0].owner_operation_id === scope.operationId) {
        if (state[0].budget_started_at) await store.settleActiveTime(scope,fence,{shutdownConfirmed:true});
        await store.releaseExecutionOwnership(scope,fence,{shutdownConfirmed:true,tokenRevocationConfirmed:true});
      }
    } finally {
      await databaseQuery(`DROP TRIGGER IF EXISTS ${triggerName} ON public.delivery_operation_budgets;
        DROP FUNCTION IF EXISTS public.${functionName}()`);
    }
  }
});

test('real PostgreSQL account execution owner recovery settles an interrupted segment once under a renewed fence', {skip:!enabled}, async () => {
  await migrateBudgetFixture();
  const scope = {operationId:randomUUID(),repositoryId:'101',issue:7250,controllerCommit:'a'.repeat(40),
    policySha256:'b'.repeat(64),contextSha256:'c'.repeat(64),runtimeSha256:'d'.repeat(64)};
  const oldFence = {replayKey:`budget-recovery-old:${randomUUID()}`,leaseToken:'725:1',workflowRunId:'725',workflowRunAttempt:1};
  const newFence = {replayKey:`budget-recovery-new:${randomUUID()}`,leaseToken:'726:2',workflowRunId:'726',workflowRunAttempt:2};
  const zero = {model:0,validation:0,controller:0,activeTimeMs:0};
  const {operationId,...identity} = scope;
  async function insertReceipt(fence) {
    await databaseQuery(`INSERT INTO public.webhook_controller_receipts
      (replay_key,status,lease_token,lease_expires_at,expires_at,origin_repository,origin_repository_id,
       source_issue_number,controller_commit,workflow_run_id,workflow_run_attempt)
      VALUES ($1,'running',$2,clock_timestamp()+interval '5 minutes',clock_timestamp()+interval '1 day',
       'fixture/recovery',$3::bigint,$4::integer,$5,$6,$7::integer)`,
    [fence.replayKey,fence.leaseToken,scope.repositoryId,scope.issue,scope.controllerCommit,fence.workflowRunId,fence.workflowRunAttempt]);
  }
  await insertReceipt(oldFence);
  const store = new OperationBudgetStore({client});
  await store.initialize(scope,zero,oldFence);
  assert.equal((await store.claimExecutionOwnership(scope,oldFence)).allowed,true);
  assert.equal((await store.startActiveTime(scope,key('recovery-old-segment'),oldFence)).allowed,true);
  let previousOwner = await store.observeExecutionOwnerForRecovery(identity,oldFence);
  assert.deepEqual(previousOwner.fence,oldFence);
  assert.equal(previousOwner.activeTimeRequestKey,key('recovery-old-segment'));
  const confirmed = {previousOwner,shutdownConfirmed:true,tokenRevocationConfirmed:true};
  await databaseQuery("UPDATE public.delivery_operation_execution_owners " +
    "SET active_time_started_at=active_time_started_at+interval '1 millisecond' " +
    "WHERE owner_key='factory-account' AND operation_id=$1::uuid",[operationId]);
  await assert.rejects(store.remainingActiveTime(scope,oldFence),/requires readmission/);
  await databaseQuery("UPDATE public.delivery_operation_execution_owners AS e " +
    "SET active_time_started_at=b.active_time_started_at " +
    "FROM public.delivery_operation_budgets AS b " +
    "WHERE e.owner_key='factory-account' AND e.operation_id=b.operation_id AND e.operation_id=$1::uuid",
  [operationId]);
  assert.equal((await store.recoverExecutionOwnership(identity,oldFence,
    confirmed)).allowed,false);
  const staleSegment = previousOwner;
  await store.settleActiveTime(scope,oldFence,{shutdownConfirmed:true});
  assert.equal((await store.startActiveTime(scope,key('recovery-second-segment'),oldFence)).allowed,true);
  previousOwner = await store.observeExecutionOwnerForRecovery(identity,oldFence);
  confirmed.previousOwner = previousOwner;
  await new Promise((resolve) => setTimeout(resolve,20));
  await databaseQuery(`UPDATE public.webhook_controller_receipts
    SET lease_expires_at=clock_timestamp()-interval '1 second',expires_at=clock_timestamp()-interval '1 second'
    WHERE replay_key=$1`,[oldFence.replayKey]);
  await insertReceipt(newFence);
  assert.equal((await store.recoverExecutionOwnership(identity,newFence,
    {...confirmed,previousOwner:staleSegment})).allowed,false, 'a stale segment cannot settle a later segment of the same owner');
  assert.deepEqual(await store.observeExecutionOwnerForRecovery(identity,newFence),previousOwner);
  await assert.rejects(store.recoverExecutionOwnership({...identity,runtimeSha256:'e'.repeat(64)},newFence,
    confirmed),/readmission/);
  await databaseQuery("UPDATE public.delivery_operation_execution_owners " +
    "SET active_time_started_at=active_time_started_at+interval '1 millisecond' " +
    "WHERE owner_key='factory-account' AND operation_id=$1::uuid",[operationId]);
  assert.equal((await store.recoverExecutionOwnership(identity,newFence,
    confirmed)).allowed,false);
  await databaseQuery("UPDATE public.delivery_operation_execution_owners AS e " +
    "SET active_time_started_at=b.active_time_started_at " +
    "FROM public.delivery_operation_budgets AS b " +
    "WHERE e.owner_key='factory-account' AND e.operation_id=b.operation_id AND e.operation_id=$1::uuid",
  [operationId]);

  const uncertain = new OperationBudgetStore({client:{query:async (statement,values) => {
    const result = await client.query(statement,values);
    if (statement.startsWith('WITH candidate')) throw new Error('Fixture response lost after ownership recovery');
    return result;
  }} });
  await assert.rejects(uncertain.recoverExecutionOwnership(identity,newFence,
    confirmed),/uncertain/);
  const recovered = await store.recoverExecutionOwnership(identity,newFence,
    confirmed);
  assert.equal(recovered.allowed,true);
  const settledMs = Number(recovered.ownership.active_time_spent_ms);
  assert.ok(settledMs > 0);
  const replayed = await store.recoverExecutionOwnership(identity,newFence,
    confirmed);
  assert.equal(Number(replayed.ownership.active_time_spent_ms),settledMs);
  const ownerReadback = await client.query(`SELECT e.receipt_replay_key,e.lease_token,e.workflow_run_id,
      e.workflow_run_attempt,e.active_time_request_key,b.active_time_started_at,b.active_time_spent_ms
    FROM public.delivery_operation_execution_owners AS e
    JOIN public.delivery_operation_budgets AS b USING (operation_id)
    WHERE e.owner_key='factory-account' AND e.operation_id=$1::uuid`,[operationId]);
  assert.equal(ownerReadback.length,1);
  assert.equal(ownerReadback[0].receipt_replay_key,newFence.replayKey);
  assert.equal(ownerReadback[0].lease_token,newFence.leaseToken);
  assert.equal(ownerReadback[0].workflow_run_id,newFence.workflowRunId);
  assert.equal(Number(ownerReadback[0].workflow_run_attempt),newFence.workflowRunAttempt);
  assert.equal(ownerReadback[0].active_time_request_key,'');
  assert.equal(ownerReadback[0].active_time_started_at,'');
  assert.equal(Number(ownerReadback[0].active_time_spent_ms),settledMs);
  assert.equal((await store.startActiveTime(scope,key('old-fence-after-recovery'),oldFence)).allowed,false);
  assert.equal((await store.startActiveTime(scope,key('new-fence-after-recovery'),newFence)).allowed,true);
  const thirdFence = {replayKey:`budget-recovery-third:${randomUUID()}`,leaseToken:'727:1',workflowRunId:'727',workflowRunAttempt:1};
  await insertReceipt(thirdFence);
  assert.equal((await store.recoverExecutionOwnership(identity,thirdFence,confirmed)).allowed,false,
    'stale confirmation for the first owner cannot displace the active second owner');
  assert.equal((await store.remainingActiveTime(scope,newFence)).remainingMs > 0,true);
  await store.settleActiveTime(scope,newFence,{shutdownConfirmed:true});
  const settledOwner = await store.observeExecutionOwnerForRecovery(identity,newFence);
  assert.deepEqual(settledOwner,{
    fence:newFence,activeTimeRequestKey:null,activeTimeStartedAt:null,
  });
  assert.equal((await store.recoverExecutionOwnership(identity,thirdFence,{
    previousOwner:settledOwner,shutdownConfirmed:true,tokenRevocationConfirmed:true,
  })).allowed,true);
  const lostReleaseResponse = new OperationBudgetStore({client:{query:async (statement,values) => {
    const result = await client.query(statement,values);
    if (statement.startsWith('DELETE FROM public.delivery_operation_execution_owners')) {
      throw new Error('Fixture response lost after owner deletion');
    }
    return result;
  }}});
  assert.deepEqual(await lostReleaseResponse.releaseExecutionOwnership(scope,thirdFence,
    confirmed),
  {released:true,operationId:scope.operationId,reconciled:true});
});

for (const [offset, recovery] of ['refresh-expired-receipt', 'garbage-collect-and-recreate'].entries()) {
  test(`real PostgreSQL operation allowance survives ${recovery} with a new fence`, {skip:!enabled}, async () => {
    await migrateBudgetFixture();
    const scope = {operationId:randomUUID(),repositoryId:'101',issue:7100+offset,
      controllerCommit:'a'.repeat(40),policySha256:'b'.repeat(64),contextSha256:'c'.repeat(64),runtimeSha256:'d'.repeat(64)};
    const replayKey = `budget-retention:${randomUUID()}`;
    const oldFence = {replayKey,leaseToken:'321:1',workflowRunId:'321',workflowRunAttempt:1};
    const zero = {model:0,validation:0,controller:0,activeTimeMs:0};
    const receipts = new NeonReplayStore({client});
    async function admitFence(fence) {
      await receipts.ensureControllerReceipt(replayKey);
      assert.equal((await receipts.claimController(replayKey,{leaseToken:fence.leaseToken})).status,'claimed');
      await receipts.recordControllerIdentity(replayKey,{leaseToken:fence.leaseToken,identity:{
        originRepository:'fixture/repo',originRepositoryId:scope.repositoryId,sourceIssueNumber:scope.issue,
        controllerCommit:scope.controllerCommit,workflowRunId:fence.workflowRunId,workflowRunAttempt:fence.workflowRunAttempt,
      }});
    }
    await admitFence(oldFence);
    const store = new OperationBudgetStore({client});
    await store.initialize(scope,zero,oldFence);
    assert.equal((await store.claimExecutionOwnership(scope,oldFence)).allowed,true);
    assert.equal((await store.startActiveTime(scope,key('first-active-segment'),oldFence)).allowed,true);
    for (const [index,resource] of ['model','validation','controller','controller'].entries()) {
      assert.equal((await store.reserve(scope,resource,key(`before-${index}`),oldFence)).allowed,true);
    }
    const spent = await store.initialize(scope,zero,oldFence);
    assert.equal(spent.model_turns,1);assert.equal(spent.validation_attempts,1);assert.equal(spent.controller_attempts,3);
    await new Promise((resolve) => setTimeout(resolve,5));
    const settled = await store.settleActiveTime(scope,oldFence,{shutdownConfirmed:true});
    const settledActiveTimeMs = Number(settled.active_time_spent_ms);
    assert.ok(settledActiveTimeMs > 0);
    await store.releaseExecutionOwnership(scope,oldFence,{shutdownConfirmed:true,tokenRevocationConfirmed:true});
    const {operationId, ...recoveryScope} = scope;
    const observed = await store.observeForRecovery(recoveryScope,oldFence);
    assert.equal(observed.operation_id,operationId);
    assert.equal(observed.model_turns,1);assert.equal(observed.validation_attempts,1);assert.equal(observed.controller_attempts,3);
    const restored = await store.recoverBudgetIdentity(recoveryScope,oldFence);
    assert.deepEqual(restored.scope,scope);
    assert.deepEqual(restored.consumption,{model:1,validation:1,controller:3,activeTimeMs:settledActiveTimeMs});
    assert.equal(restored.unsettled,false);
    for (const changed of [{repositoryId:'102'}, {issue:scope.issue+100}, {policySha256:'e'.repeat(64)},
      {contextSha256:'e'.repeat(64)}, {runtimeSha256:'e'.repeat(64)}, {controllerCommit:'e'.repeat(40)}]) {
      await assert.rejects(store.observeForRecovery({...recoveryScope,...changed},oldFence),/readmission/);
    }
    await assert.rejects(store.observeForRecovery(recoveryScope,{...oldFence,leaseToken:'321:2',workflowRunAttempt:2}),/readmission/);
    await databaseQuery(`UPDATE public.webhook_controller_receipts SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE replay_key=$1`,[replayKey]);
    await assert.rejects(store.observeForRecovery(recoveryScope,oldFence),/readmission/);
    await databaseQuery(`UPDATE public.webhook_controller_receipts SET lease_expires_at=clock_timestamp()+interval '5 minutes' WHERE replay_key=$1`,[replayKey]);

    // Expire retention while the lease is still live: neither predicate alone suffices.
    await databaseQuery(`UPDATE public.webhook_controller_receipts
      SET expires_at=clock_timestamp()-interval '1 second',lease_expires_at=clock_timestamp()+interval '5 minutes'
      WHERE replay_key=$1`,[replayKey]);
    assert.equal((await store.reserve(scope,'model',key('expired-retention'),oldFence)).allowed,false);
    await assert.rejects(store.initialize(scope,zero,oldFence),/readmission/);
    await assert.rejects(store.observeForRecovery(recoveryScope,oldFence),/readmission/);
    if (recovery === 'garbage-collect-and-recreate') {
      // Exercise the real bounded controller-receipt garbage collector, not a test DELETE.
      await receipts.ensureControllerReceipt(`budget-retention-trigger:${randomUUID()}`);
      assert.equal(await receipts.controllerReceipt(replayKey),null);
    }
    const nextFence = {...oldFence,leaseToken:'321:2',workflowRunAttempt:2};
    await admitFence(nextFence);
    const nextReceipt = await receipts.controllerReceipt(replayKey);
    assert.equal(nextReceipt.identity.workflowRunAttempt,2);
    assert.equal(Number(nextReceipt.attempt_count),1);

    // A restarted caller with no local counters may recover the exact operation,
    // but cannot replace its identity or replenish spent capacity.
    const restarted = new OperationBudgetStore({client});
    const recovered = await restarted.recoverBudgetIdentity(recoveryScope,nextFence);
    assert.deepEqual(recovered.scope,scope);
    assert.deepEqual(recovered.consumption,restored.consumption);
    await assert.rejects(restarted.initialize({...scope,operationId:randomUUID()},zero,nextFence),/readmission/);
    const retained = await restarted.initialize(scope,zero,nextFence);
    assert.equal((await restarted.claimExecutionOwnership(scope,nextFence)).allowed,true);
    const recoveredObservation = await restarted.observeForRecovery(recoveryScope,nextFence);
    assert.equal(recoveredObservation.operation_id,operationId);
    assert.equal(retained.operation_id,scope.operationId);
    assert.equal(Number(retained.active_time_spent_ms),settledActiveTimeMs);
    // A caller cannot claim more active time than the durable ledger records.
    await assert.rejects(restarted.initialize(scope,{...zero,activeTimeMs:settledActiveTimeMs+1},nextFence),/readmission/);
    for (const column of ['model_turns','validation_attempts','controller_attempts']) assert.equal(retained[column],spent[column]);
    assert.equal((await restarted.startActiveTime(scope,key('next-active-segment'),nextFence)).allowed,true);
    assert.equal((await restarted.reserve(scope,'model',key('before-0'),nextFence)).allowed,false);
    assert.equal((await restarted.reserve(scope,'model',key('stale-owner'),oldFence)).allowed,false);
    for (const [resource,column,limit] of [['model','model_turns',8],['validation','validation_attempts',3],['controller','controller_attempts',8]]) {
      const alreadyCharged = resource === 'controller' ? retained[column] + 1 : retained[column];
      for (let i=alreadyCharged;i<limit;i++) assert.equal((await restarted.reserve(scope,resource,key(`${resource}-after-${i}`),nextFence)).allowed,true);
      assert.equal((await restarted.reserve(scope,resource,key(`${resource}-past-retained-limit`),nextFence)).allowed,false);
    }
    const exhausted = await restarted.initialize(scope,zero,nextFence);
    assert.equal(exhausted.model_turns,8);assert.equal(exhausted.validation_attempts,3);assert.equal(exhausted.controller_attempts,8);
    await restarted.settleActiveTime(scope,nextFence,{shutdownConfirmed:true});
    await restarted.releaseExecutionOwnership(scope,nextFence,{shutdownConfirmed:true,tokenRevocationConfirmed:true});
  });
}

test('host proof and durable ledger recover a lost execution root under a renewed fence', {
  skip: !enabled || process.platform !== 'linux',
}, async () => {
  await migrateBudgetFixture();
  const scratch = await mkdtemp(path.join(tmpdir(), 'adl-ledger-host-recovery-'));
  const hostRoot = path.join(scratch, 'host');
  const executionRoot = path.join(scratch, 'execution');
  const scope = { operationId: randomUUID(), repositoryId: '101', issue: 7299,
    controllerCommit: 'a'.repeat(40), policySha256: currentOperationPolicyReference().sha256,
    contextSha256: 'c'.repeat(64), runtimeSha256: 'd'.repeat(64) };
  const { operationId, ...identity } = scope;
  const oldFence = { replayKey: 'host-old:' + randomUUID(), leaseToken: '729:1',
    workflowRunId: '729', workflowRunAttempt: 1 };
  const newFence = { replayKey: 'host-new:' + randomUUID(), leaseToken: '730:1',
    workflowRunId: '730', workflowRunAttempt: 1 };
  const store = new OperationBudgetStore({ client });
  async function insertReceipt(fence) {
    await databaseQuery(`INSERT INTO public.webhook_controller_receipts
      (replay_key,status,lease_token,lease_expires_at,expires_at,origin_repository,origin_repository_id,
       source_issue_number,controller_commit,workflow_run_id,workflow_run_attempt)
      VALUES ($1,'running',$2,clock_timestamp()+interval '5 minutes',clock_timestamp()+interval '1 day',
        'fixture/host-recovery',$3::bigint,$4::integer,$5,$6,$7::integer)`,
    [fence.replayKey, fence.leaseToken, scope.repositoryId, scope.issue, scope.controllerCommit,
      fence.workflowRunId, fence.workflowRunAttempt]);
  }
  try {
    await mkdir(executionRoot);
    await insertReceipt(oldFence);
    await store.initialize(scope, { model: 0, validation: 0, controller: 0, activeTimeMs: 0 }, oldFence);
    assert.equal((await store.claimExecutionOwnership(scope, oldFence)).allowed, true);
    assert.equal((await store.startActiveTime(scope, key('host-old-segment'), oldFence)).allowed, true);
    assert.equal((await store.reserve(scope, 'model', key('host-old-turn'), oldFence)).allowed, true);
    await databaseQuery("UPDATE public.webhook_controller_receipts SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE replay_key=$1", [oldFence.replayKey]);
    await insertReceipt(newFence);
    const binding = hostRecoveryScope(scope, oldFence);
    const supervisor = fileURLToPath(new URL('../../scripts/lib/host_operation_supervisor.py', import.meta.url));
    // Seed a settled host journal with a local revocation substitute. No GitHub
    // token is issued or revoked by this fixture.
    execFileSync('/usr/bin/python3', ['-I', '-B', '-c', `
import importlib.util,sys
s=importlib.util.spec_from_file_location('supervisor',sys.argv[1])
m=importlib.util.module_from_spec(s);s.loader.exec_module(m)
h=m.HostOperationSupervisor(sys.argv[2],sys.argv[3],revoke=lambda token: None)
h.prepare(sys.argv[4],sys.argv[5],sys.argv[6])
h.record_token(sys.argv[4],sys.argv[5],sys.argv[6],'ghs_'+'a'*36)
h.settle(sys.argv[4],sys.argv[5],sys.argv[6])
`, supervisor, hostRoot, executionRoot, operationId, binding, oldFence.leaseToken]);
    // The host journal must predate and survive loss of the execution root.
    await rm(executionRoot, { recursive: true });
    const recovery = { store, scope: identity, fence: newFence, hostRoot, executionRoot };
    // Missing host evidence must never transfer the live account owner.
    await assert.rejects(recoverHostExecution({ ...recovery, hostRoot: path.join(scratch, 'missing-host') }), /evidence/);
    const heldOwner = await store.observeExecutionOwnerForRecovery(identity, newFence);
    assert.deepEqual(heldOwner.fence, oldFence);
    assert.equal(heldOwner.activeTimeRequestKey, key('host-old-segment'));
    const lostResponseStore = {
      recoverBudgetIdentity: store.recoverBudgetIdentity.bind(store),
      observeExecutionOwnerForRecovery: store.observeExecutionOwnerForRecovery.bind(store),
      confirmSettledExecutionOwnership: store.confirmSettledExecutionOwnership.bind(store),
      async recoverExecutionOwnership(...args) {
        assert.equal((await store.recoverExecutionOwnership(...args)).allowed, true);
        throw new Error('fixture lost transfer response');
      },
    };
    await assert.rejects(recoverHostExecution({ ...recovery, store: lostResponseStore }), /lost transfer response/);
    assert.equal((await recoverHostExecution(recovery)).allowed, true);
    assert.equal((await store.confirmSettledExecutionOwnership(scope, newFence)).allowed, true);
    assert.equal((await store.confirmSettledExecutionOwnership(scope, oldFence)).allowed, false);
    assert.equal((await store.confirmSettledExecutionOwnership({ ...scope, operationId: randomUUID() }, newFence)).allowed, false);
    const recovered = await store.recoverBudgetIdentity(identity, newFence);
    assert.equal(recovered.scope.operationId, operationId);
    assert.equal(recovered.consumption.model, 1);
    assert.ok(recovered.consumption.activeTimeMs > 0);
    assert.equal(recovered.unsettled, false);
    assert.equal((await store.startActiveTime(scope, key('host-stale-segment'), oldFence)).allowed, false);
    assert.equal((await store.startActiveTime(scope, key('host-new-segment'), newFence)).allowed, true);
    assert.equal((await store.confirmSettledExecutionOwnership(scope, newFence)).allowed, false);
    await assert.rejects(recoverHostExecution(recovery), /evidence/);
    assert.equal((await store.reserve(scope, 'model', key('host-new-turn'), newFence)).allowed, true);
    assert.equal((await store.reserve(scope, 'model', key('host-old-turn'), newFence)).allowed, false);
    await store.settleActiveTime(scope, newFence, { shutdownConfirmed: true });
    await store.releaseExecutionOwnership(scope, newFence, { shutdownConfirmed: true, tokenRevocationConfirmed: true });

    // An exhausted interrupted owner still needs exact host cleanup, without
    // admitting another controller attempt.
    assert.equal((await store.claimExecutionOwnership(scope, newFence)).allowed, true);
    assert.equal((await store.startActiveTime(scope, key('exhausted-segment'), newFence)).allowed, true);
    await databaseQuery('UPDATE public.delivery_operation_budgets SET controller_attempts=8 WHERE operation_id=$1::uuid', [operationId]);
    const newBinding = hostRecoveryScope(scope, newFence);
    execFileSync('/usr/bin/python3', ['-I', '-B', '-c', `
import importlib.util,sys
s=importlib.util.spec_from_file_location('supervisor',sys.argv[1])
m=importlib.util.module_from_spec(s);s.loader.exec_module(m)
h=m.HostOperationSupervisor(sys.argv[2],sys.argv[3],revoke=lambda token: None)
h.prepare(sys.argv[4],sys.argv[5],sys.argv[6])
h.record_token(sys.argv[4],sys.argv[5],sys.argv[6],'ghs_'+'a'*36)
h.settle(sys.argv[4],sys.argv[5],sys.argv[6])
`, supervisor, hostRoot, executionRoot, operationId, newBinding, newFence.leaseToken]);
    await databaseQuery("UPDATE public.webhook_controller_receipts SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE replay_key=$1", [newFence.replayKey]);
    const finalFence = { replayKey:'host-final:' + randomUUID(), leaseToken:'731:1', workflowRunId:'731', workflowRunAttempt:1 };
    await insertReceipt(finalFence);
    try {
      const session = new DurableOperationSession({store, scope, fence:finalFence, mode:'recover', hostRoot, executionRoot,
        profileReference:{id:'fixture'}, confirmShutdown:async () => ({scope, fence:finalFence, shutdownConfirmed:true, tokenRevocationConfirmed:true})});
      await assert.rejects(session.start(), /reconciliation/);
      assert.equal(session.admissionReleased, true);
      assert.equal((await store.recoverBudgetIdentity(identity, finalFence)).consumption.controller, 8);
    } finally {
      await databaseQuery('DELETE FROM public.webhook_controller_receipts WHERE replay_key=$1', [finalFence.replayKey]);
    }
  } finally {
    await databaseQuery('DELETE FROM public.delivery_operation_execution_owners WHERE operation_id=$1::uuid', [operationId]);
    await databaseQuery('DELETE FROM public.delivery_operation_reservations WHERE operation_id=$1::uuid', [operationId]);
    await databaseQuery('DELETE FROM public.delivery_operation_budgets WHERE operation_id=$1::uuid', [operationId]);
    await databaseQuery('DELETE FROM public.webhook_controller_receipts WHERE replay_key IN ($1,$2)', [oldFence.replayKey, newFence.replayKey]);
    await rm(scratch, { recursive: true, force: true });
  }
});
