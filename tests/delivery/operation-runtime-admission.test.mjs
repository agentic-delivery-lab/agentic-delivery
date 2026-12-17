import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { currentOperationPolicyReference } from '../../scripts/lib/operation-budget-policy.mjs';
import { codexCodeModeHostPath, operationRuntimeDigest, verifyOperationRuntime } from '../../scripts/lib/operation-runtime-admission.mjs';
import { fixtureRuntimeAdmission } from '../helpers/operation-runtime.mjs';

const digest = value => createHash('sha256').update(value).digest('hex');
const controllerCommit = 'a'.repeat(40);
const profileReference = { id: 'fixture', controllerCommit };

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'adl-runtime-admission-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const scope = { operationId: 'fixture', repositoryId: '101', issue: 7, controllerCommit,
    policySha256: currentOperationPolicyReference().sha256, contextSha256: 'b'.repeat(64) };
  const runtime = { ...await fixtureRuntimeAdmission(scope, profileReference), scope,
    fence: { replayKey: 'fixture:1', leaseToken: '1:1', workflowRunId: '1', workflowRunAttempt: 1 }, profileReference };
  const binary = path.join(await realpath(root), process.platform === 'win32' ? 'codex.exe' : 'codex');
  await writeFile(binary, 'fixture executable', { mode: 0o700 });
  runtime.manifest.codexExecutable = { path: binary, sha256: digest('fixture executable') };
  const helper = codexCodeModeHostPath(binary);
  await writeFile(helper, 'fixture helper', { mode: 0o700 });
  runtime.manifest.runtimeFiles = [{ path: helper, sha256: digest('fixture helper') }];
  const bind = () => { scope.runtimeSha256 = operationRuntimeDigest(runtime.manifest); };
  bind();
  return { runtime, bind, binary, verify: () => verifyOperationRuntime({ runtime, controllerCommit,
    profileReference, actor: 'maintainer', repositoryId: '101', issue: 7 }) };
}

test('admission binds the exact host proof, runtime files, actor and operation scope', async t => {
  const { runtime, binary, verify } = await fixture(t);
  assert.equal(await verify(), binary);
  const host = runtime.verifyHostAdmission;
  for (const change of [proof => ({ ...proof, approved: false }), proof => ({ ...proof, immutable: false }),
    proof => ({ ...proof, actor: 'other' }), proof => ({ ...proof, fence: {} }),
    proof => ({ ...proof, scope: {} }), proof => ({ ...proof, runtimeSha256: '0'.repeat(64) })]) {
    runtime.verifyHostAdmission = async input => change(await host(input));
    await assert.rejects(verify(), { code: 'OPERATION_ADMISSION_HOLD' });
  }
  runtime.verifyHostAdmission = undefined;
  await assert.rejects(verify(), { code: 'OPERATION_ADMISSION_HOLD' });
});

test('admission requires the pinned executable Codex code-mode host', async t => {
  const { runtime, bind, binary, verify } = await fixture(t);
  const helper = codexCodeModeHostPath(binary);
  runtime.manifest.runtimeFiles = [];
  bind();
  await assert.rejects(verify(), { code: 'OPERATION_ADMISSION_HOLD' });
  runtime.manifest.runtimeFiles = [{ path: helper, sha256: digest('fixture helper') }];
  bind();
  if (process.platform !== 'win32') {
    await chmod(helper, 0o600);
    await assert.rejects(verify(), { code: 'OPERATION_ADMISSION_HOLD' });
  }
});

test('admission rejects changed, redirected and unbound runtime inputs', async t => {
  const { runtime, binary, bind, verify } = await fixture(t);
  if (process.platform !== 'win32') {
    await chmod(binary, 0o600);
    await assert.rejects(verify(), { code: 'OPERATION_ADMISSION_HOLD' });
    await chmod(binary, 0o700);
  }
  await writeFile(binary, 'changed');
  await assert.rejects(verify(), { code: 'OPERATION_ADMISSION_HOLD' });
  await writeFile(binary, 'fixture executable');
  const link = `${binary}.link`;
  await symlink(binary, link);
  runtime.manifest.codexExecutable.path = link;
  bind();
  await assert.rejects(verify(), { code: 'OPERATION_ADMISSION_HOLD' });
  runtime.manifest.codexExecutable.path = binary;
  bind();
  runtime.manifest.contextSha256 = 'c'.repeat(64);
  bind();
  await assert.rejects(verify(), { code: 'OPERATION_ADMISSION_HOLD' });
  runtime.manifest.contextSha256 = runtime.scope.contextSha256;
  bind();
  runtime.manifest.runtimeFiles = [{ path: binary, sha256: '0'.repeat(64) }];
  await assert.rejects(verify(), { code: 'OPERATION_ADMISSION_HOLD' });
  bind();
  await assert.rejects(verify(), { code: 'OPERATION_ADMISSION_HOLD' });
});

test('the same issue number in another repository cannot reuse runtime admission', async t => {
  const { runtime } = await fixture(t);
  const request = { runtime, controllerCommit, profileReference, actor: 'maintainer', repositoryId: '101', issue: 7 };
  await assert.rejects(verifyOperationRuntime({ ...request, repositoryId: '102' }), { code: 'OPERATION_ADMISSION_HOLD' });
  await assert.rejects(verifyOperationRuntime({ ...request, issue: 8 }), { code: 'OPERATION_ADMISSION_HOLD' });
});
