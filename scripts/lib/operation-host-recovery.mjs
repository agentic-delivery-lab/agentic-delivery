// The host journal is outside the disposable execution root. Only a trusted
// controller may select these paths and the independently admitted scope.
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const supervisor = fileURLToPath(new URL('./host_operation_supervisor.py', import.meta.url));
const hold = () => Object.assign(new Error('Host recovery evidence is incomplete; preserve the operation.'), {
  code: 'OPERATION_BUDGET_HOLD',
});

export function hostRecoveryScope(scope, previousFence) {
  const fields = ['operationId', 'repositoryId', 'issue', 'controllerCommit', 'policySha256', 'contextSha256', 'runtimeSha256'];
  const fenceFields = ['replayKey', 'leaseToken', 'workflowRunId', 'workflowRunAttempt'];
  if (!scope || !previousFence || fields.some(key => scope[key] == null) || fenceFields.some(key => previousFence[key] == null)) throw hold();
  return createHash('sha256').update(JSON.stringify([
    ...fields.map(key => scope[key]), ...fenceFields.map(key => previousFence[key]),
  ])).digest('hex');
}

function settleOnHost(request) {
  return new Promise((resolve, reject) => {
    const child = execFile('/usr/bin/python3', ['-I', '-B', supervisor], {
      timeout: 90000, maxBuffer: 8192, encoding: 'utf8',
      env: { PATH: '/usr/bin:/bin', HOME: process.env.HOME ?? '',
        XDG_RUNTIME_DIR: `/run/user/${process.getuid()}`, LC_ALL: 'C' },
    }, (error, stdout) => {
      if (error) return reject(hold());
      try { resolve(JSON.parse(stdout)); } catch { reject(hold()); }
    });
    child.stdin.on('error', () => {});
      child.stdin.end(JSON.stringify({ action: 'settle', ...request }));
  });
}

// The trusted controller runs outside the supervised execution unit. A
// successful response requires the host journal to confirm shutdown and
// revocation for this exact operation and fence.
export async function confirmHostExecutionShutdown({ scope, fence, hostRoot, executionRoot }) {
  if (!scope?.operationId || ![hostRoot, executionRoot].every(value => typeof value === 'string' && path.isAbsolute(value))) throw hold();
  const binding = hostRecoveryScope(scope, fence);
  const proof = await settleOnHost({ hostRoot, executionRoot, operation: scope.operationId,
    scope: binding, fence: fence.leaseToken });
  if (proof.operation !== scope.operationId || proof.scope !== binding || proof.fence !== fence.leaseToken
    || proof.shutdownConfirmed !== true || proof.tokenRevocationConfirmed !== true) throw hold();
  return { scope: { ...scope }, fence: { ...fence }, shutdownConfirmed: true, tokenRevocationConfirmed: true };
}

// This does not admit a runtime or start a process. It transfers only the
// exact previously observed owner under a separately admitted renewed fence.
export async function recoverHostExecution({ store, scope, fence, hostRoot, executionRoot }) {
  if (!store || !['recoverBudgetIdentity', 'observeExecutionOwnerForRecovery', 'recoverExecutionOwnership', 'confirmSettledExecutionOwnership']
    .every(name => typeof store[name] === 'function')
    || ![hostRoot, executionRoot].every(value => typeof value === 'string' && path.isAbsolute(value))) throw hold();
  const admittedScope = { ...scope };
  const renewedFence = { ...fence };
  const recovered = await store.recoverBudgetIdentity(admittedScope, renewedFence);
  const previous = await store.observeExecutionOwnerForRecovery(admittedScope, renewedFence);
  if (!recovered?.scope?.operationId || !previous?.fence) throw hold();
  if (previous.fence.leaseToken === renewedFence.leaseToken) {
    // A prior transfer may have committed even if its response was lost.
    // Confirm the exact live fence and settled segment in one database read.
    // Starting the next segment remains a separate atomic operation.
    if (!isDeepStrictEqual(previous.fence, renewedFence) || recovered.unsettled !== false
      || previous.activeTimeRequestKey !== null || previous.activeTimeStartedAt !== null) throw hold();
    const confirmed = await store.confirmSettledExecutionOwnership(recovered.scope, renewedFence);
    if (confirmed?.allowed !== true) throw hold();
    return confirmed;
  }
  const binding = hostRecoveryScope(recovered.scope, previous.fence);
  const proof = await settleOnHost({ hostRoot, executionRoot, operation: recovered.scope.operationId,
    scope: binding, fence: previous.fence.leaseToken });
  if (proof.operation !== recovered.scope.operationId || proof.scope !== binding || proof.fence !== previous.fence.leaseToken
    || proof.shutdownConfirmed !== true || proof.tokenRevocationConfirmed !== true) throw hold();
  return store.recoverExecutionOwnership(admittedScope, renewedFence, {
    previousOwner: previous, shutdownConfirmed: true, tokenRevocationConfirmed: true,
  });
}
