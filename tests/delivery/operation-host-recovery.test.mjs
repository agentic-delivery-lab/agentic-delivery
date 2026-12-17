import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { confirmHostExecutionShutdown, hostRecoveryScope, recoverHostExecution } from '../../scripts/lib/operation-host-recovery.mjs';

const scope = { operationId: '23b63a5f-54e7-437e-9168-a3bc32eac911', repositoryId: '101', issue: 105,
  controllerCommit: 'a'.repeat(40), policySha256: 'b'.repeat(64), contextSha256: 'c'.repeat(64), runtimeSha256: 'd'.repeat(64) };
const old = { replayKey: 'fixture:old', leaseToken: '123:1', workflowRunId: '123', workflowRunAttempt: 1 };
const renewed = { replayKey: 'fixture:new', leaseToken: '124:1', workflowRunId: '124', workflowRunAttempt: 1 };
const modulePath = fileURLToPath(new URL('../../scripts/lib/host_operation_supervisor.py', import.meta.url));

test('host binding includes every admitted identity and the exact previous fence', () => {
  const digest = hostRecoveryScope(scope, old);
  for (const key of Object.keys(scope)) {
    const changed = typeof scope[key] === 'number' ? scope[key] + 1 : scope[key] + 'x';
    assert.notEqual(hostRecoveryScope({ ...scope, [key]: changed }, old), digest, key);
  }
  for (const key of Object.keys(old)) {
    const changed = typeof old[key] === 'number' ? old[key] + 1 : old[key] + 'x';
    assert.notEqual(hostRecoveryScope(scope, { ...old, [key]: changed }), digest, key);
  }
});

test('renewed ownership requires exact host evidence after execution-root loss', { skip: process.platform !== 'linux' }, async () => {
  const scratch = await mkdtemp(path.join(os.tmpdir(), 'adl-host-recovery-test-'));
  try {
    const hostRoot = path.join(scratch, 'host'), executionRoot = path.join(scratch, 'execution');
    await mkdir(executionRoot);
    const binding = hostRecoveryScope(scope, old);
    // Fixture revocation is deliberately local and never contacts GitHub.
    execFileSync('/usr/bin/python3', ['-I', '-B', '-c', `
import importlib.util,sys
s=importlib.util.spec_from_file_location('supervisor',sys.argv[1])
m=importlib.util.module_from_spec(s);s.loader.exec_module(m)
h=m.HostOperationSupervisor(sys.argv[2],sys.argv[3],revoke=lambda token: None)
h.prepare(sys.argv[4],sys.argv[5],sys.argv[6])
h.record_token(sys.argv[4],sys.argv[5],sys.argv[6],'ghs_'+'a'*36)
h.settle(sys.argv[4],sys.argv[5],sys.argv[6])
`, modulePath, hostRoot, executionRoot, scope.operationId, binding, old.leaseToken]);
    assert.deepEqual(await confirmHostExecutionShutdown({ scope, fence: old, hostRoot, executionRoot }), {
      scope, fence: old, shutdownConfirmed: true, tokenRevocationConfirmed: true,
    });
    await assert.rejects(confirmHostExecutionShutdown({ scope, fence: renewed, hostRoot, executionRoot }), /evidence/);
    await rm(executionRoot, { recursive: true });
    const calls = [];
    const store = {
      async recoverBudgetIdentity() { return { scope }; },
      async observeExecutionOwnerForRecovery() { return { fence: old, activeTimeRequestKey: null, activeTimeStartedAt: null }; },
      async confirmSettledExecutionOwnership() { return { allowed: false }; },
      async recoverExecutionOwnership(s, f, evidence) { calls.push({ s, f, evidence }); return { allowed: true }; },
    };
    const input = { store, scope: { ...scope, operationId: undefined }, fence: renewed, hostRoot, executionRoot };
    assert.deepEqual(await recoverHostExecution(input), { allowed: true });
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].evidence, { previousOwner: { fence: old, activeTimeRequestKey: null, activeTimeStartedAt: null },
      shutdownConfirmed: true, tokenRevocationConfirmed: true });
    calls.length = 0;
    await assert.rejects(recoverHostExecution({ ...input, store: { ...store,
      async observeExecutionOwnerForRecovery() { return { fence: { ...old, replayKey: 'different' } }; },
    } }), /evidence/);
    assert.equal(calls.length, 0);
    await assert.rejects(recoverHostExecution({ ...input, fence: old }), /evidence/);
  } finally { await rm(scratch, { recursive: true, force: true }); }
});

test('a lost transfer response requires exact settled ownership readback', async () => {
  let confirmed = 0;
  const store = {
    async recoverBudgetIdentity() { return { scope, unsettled: false }; },
    async observeExecutionOwnerForRecovery() { return { fence: renewed, activeTimeRequestKey: null, activeTimeStartedAt: null }; },
    async recoverExecutionOwnership() { throw new Error('unexpected transfer'); },
    async confirmSettledExecutionOwnership(s, f) {
      assert.deepEqual(s, scope); assert.deepEqual(f, renewed); confirmed++;
      return { allowed: true };
    },
  };
  const input = { store, scope: { repositoryId: scope.repositoryId }, fence: renewed, hostRoot: '/host', executionRoot: '/execution' };
  assert.deepEqual(await recoverHostExecution(input), { allowed: true });
  for (const owner of [
    { fence: { ...renewed, replayKey: 'different' }, activeTimeRequestKey: null, activeTimeStartedAt: null },
    { fence: renewed, activeTimeRequestKey: 'a'.repeat(64), activeTimeStartedAt: '2026-01-01T00:00:00Z' },
  ]) {
    await assert.rejects(recoverHostExecution({ ...input, store: { ...store, async observeExecutionOwnerForRecovery() { return owner; } } }), /evidence/);
  }
  await assert.rejects(recoverHostExecution({ ...input, store: { ...store,
    async recoverBudgetIdentity() { return { scope, unsettled: true }; },
  } }), /evidence/);
  await assert.rejects(recoverHostExecution({ ...input, store: { ...store,
    async confirmSettledExecutionOwnership() { return { allowed: false }; },
  } }), /evidence/);
  assert.equal(confirmed, 1);
});
