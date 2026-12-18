import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { mkdtemp, mkdir, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createHostExecution } from '../../scripts/lib/operation-host-execution.mjs';

const controllerRoot = path.resolve(import.meta.dirname, '../..');
const evidence = file => ({ path: file, sha256: createHash('sha256').update(readFileSync(file)).digest('hex') });
const mountEvidence = files => ({ roots: files, entries: files.map(file => {
  const info = statSync(file, { bigint: true });
  return { path: file, dev: String(info.dev), ino: String(info.ino) };
}) });

test('host execution refuses launch and token recording before preparation', () => {
  const execution = createHostExecution({
    scope: { operationId: 'fixture', repositoryId: '1', issue: 105, controllerCommit: 'a',
      policySha256: 'b', contextSha256: 'c', runtimeSha256: 'd' },
    fence: { replayKey: 'fixture', leaseToken: '1:1', workflowRunId: '1', workflowRunAttempt: 1 },
    hostRoot: '/host', executionRoot: '/execution', codexHome: '/codex',
    manifest: { nodeExecutable: { path: '/usr/bin/node' }, codexExecutable: { path: '/usr/bin/codex' } },
    controllerRoot,
  });
  assert.throws(() => execution.spawn('/usr/bin/codex', [], { env: {} }, 1000, []), { code: 'OPERATION_BUDGET_HOLD' });
  return assert.rejects(execution.recordToken('ghs_' + 'a'.repeat(36)), { code: 'OPERATION_BUDGET_HOLD' });
});

test('local systemd broker transports protocol and settles the synthetic token', {
  skip: process.platform !== 'linux' || process.env.ADL_TEST_SYSTEMD !== '1', timeout: 45_000,
}, async () => {
  const root = await mkdtemp(path.join(os.homedir(), 'adl-host-fixture-'));
  const hostRoot = path.join(root, 'host'), executionRoot = path.join(root, 'execution');
  const codexHome = path.join(root, 'codex-home');
  const writable = ['workspace', 'home', 'tools'].map(name => path.join(executionRoot, name));
  const scope = { operationId: crypto.randomUUID(), repositoryId: '1', issue: 105, controllerCommit: 'a',
    policySha256: 'b', contextSha256: 'c', runtimeSha256: 'd' };
  const fence = { replayKey: 'fixture', leaseToken: '123:1', workflowRunId: '123', workflowRunAttempt: 1 };
  const execution = createHostExecution({ scope, fence, hostRoot, executionRoot, codexHome, controllerRoot,
    manifest: { nodeExecutable: evidence(await realpath(process.execPath)),
      codexExecutable: evidence('/usr/bin/cat'), runtimeFiles: [] },
    mountsEvidence: mountEvidence([controllerRoot, await realpath(process.execPath), '/usr/bin/cat']) });
  let prepared = false;
  let child;
  try {
    await mkdir(executionRoot);
    await Promise.all([...writable, codexHome].map(dir => mkdir(dir, { mode: 0o700 })));
    await execution.prepare();
    prepared = true;
    await execution.recordToken('ghs_' + 'a'.repeat(36));
    child = execution.spawn('/usr/bin/cat', [], { cwd: controllerRoot,
      env: execution.serverEnvironment(writable[1], codexHome) }, 30_000, [...writable, codexHome]);
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    const done = new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', code => code === 0 ? resolve() : reject(new Error('Fixture broker failed.')));
    });
    child.stdin.end('{"id":1}\n');
    await done;
    assert.equal(output, '{"id":1}\n');
  } finally {
    if (child && child.exitCode === null) child.kill('SIGTERM');
    if (prepared) {
      const supervisor = fileURLToPath(new URL('../../scripts/lib/host_operation_supervisor.py', import.meta.url));
      const settle = `import importlib.util,sys
s=importlib.util.spec_from_file_location('supervisor',sys.argv[1])
m=importlib.util.module_from_spec(s);s.loader.exec_module(m)
h=m.HostOperationSupervisor(sys.argv[2],sys.argv[3],revoke=lambda token:None)
assert h.settle(sys.argv[4],sys.argv[5],sys.argv[6])['tokenRevocationConfirmed']`;
      const { hostRecoveryScope } = await import('../../scripts/lib/operation-host-recovery.mjs');
      execFileSync('/usr/bin/python3', ['-I', '-B', '-c', settle, supervisor, hostRoot, executionRoot,
        scope.operationId, hostRecoveryScope(scope, fence), fence.leaseToken]);
    }
    await rm(root, { recursive: true, force: true });
  }
});
