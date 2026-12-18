import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtemp, mkdir, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { operationRuntimeDigest } from '../../scripts/lib/operation-runtime-admission.mjs';
import { createHostOperationRuntime, readOnlyMounts, supervisedMountEvidence, supervisedMountRoots, unprivilegedController, verifySignedHostAdmission } from '../../scripts/lib/operation-host-admission.mjs';

const hash = data => createHash('sha256').update(data).digest('hex');
function keys() {
  const pair = generateKeyPairSync('ed25519');
  return { privateKey: pair.privateKey, publicKey: pair.publicKey.export({ type: 'spki', format: 'pem' }) };
}
function signed(document, key) {
  const bytes = Buffer.from(JSON.stringify(document));
  return { payload: bytes.toString('base64'), signature: sign(null, bytes, key).toString('base64') };
}
function fixture() {
  const owner = keys(), host = keys(), now = 1000;
  const requiredHelpers = ['/runtime/python', '/runtime/systemctl', '/runtime/systemd-run', '/runtime/env'];
  const manifest = { codexExecutable: { path: '/runtime/codex' }, nodeExecutable: { path: '/runtime/node' },
    runtimeFiles: [{ path: '/runtime/controller' }, ...requiredHelpers.map(path => ({ path, sha256: 'a'.repeat(64) }))] };
  const scope = { operationId: 'fixture', runtimeSha256: operationRuntimeDigest(manifest) };
  const fence = { leaseToken: '12:1' }, actor = 'maintainer';
  const approval = { schemaVersion: 1, manifest, immutableRoots: ['/'], closureComplete: true, expiresAt: 2000 };
  const attestation = { schemaVersion: 1, scope, fence, actor, runtimeSha256: scope.runtimeSha256,
    ownerApprovalSha256: hash(JSON.stringify(approval)), mode: 'recover', hostRoot: '/host/journal',
    executionRoot: '/work/execution', codexHome: '/private/codex', isolationVerified: true, immutableVerified: true, expiresAt: 2000 };
  const request = () => ({ ownerEnvelope: signed(approval, owner.privateKey), hostEnvelope: signed(attestation, host.privateKey),
    ownerKey: owner.publicKey, hostKey: host.publicKey, scope, fence, actor, manifest, now, requiredHelpers,
    immutableRootsVerified: () => true });
  return { owner, host, approval, attestation, request };
}

test('independent signatures bind the exact runtime, actor, fence and recovery roots', { skip: process.platform !== 'linux' }, () => {
  const f = fixture();
  const result = verifySignedHostAdmission(f.request());
  assert.equal(result.mode, 'recover');
  assert.equal(result.proof.approved, true);
  assert.equal(result.hostRoot, '/host/journal');
  for (const change of [
    { actor: 'other' }, { fence: { leaseToken: '13:1' } }, { scope: { operationId: 'other' } },
    { now: 2000 }, { hostKey: f.owner.publicKey }, { ownerKey: f.host.publicKey },
    { immutableRootsVerified: () => false }, { requiredHelpers: ['/other', '/runtime/systemctl', '/runtime/systemd-run'] }, { manifest: { ...f.request().manifest, runtimeFiles: [] } },
  ]) assert.throws(() => verifySignedHostAdmission({ ...f.request(), ...change }), { code: 'OPERATION_ADMISSION_HOLD' });
  f.approval.closureComplete = false;
  assert.throws(() => verifySignedHostAdmission(f.request()), { code: 'OPERATION_ADMISSION_HOLD' });
});

test('tampering, expired host records and overlapping recovery roots fail closed', { skip: process.platform !== 'linux' }, () => {
  const f = fixture();
  const request = f.request();
  request.hostEnvelope.payload = Buffer.from('{}').toString('base64');
  assert.throws(() => verifySignedHostAdmission(request), { code: 'OPERATION_ADMISSION_HOLD' });
  f.attestation.isolationVerified = false;
  assert.throws(() => verifySignedHostAdmission(f.request()), { code: 'OPERATION_ADMISSION_HOLD' });
  f.attestation.isolationVerified = true;
  f.attestation.codexHome = '/host/journal/codex';
  assert.throws(() => verifySignedHostAdmission(f.request()), { code: 'OPERATION_ADMISSION_HOLD' });
  f.attestation.codexHome = '/work/execution/codex';
  assert.throws(() => verifySignedHostAdmission(f.request()), { code: 'OPERATION_ADMISSION_HOLD' });
  f.attestation.codexHome = '/private/codex';
  f.attestation.immutableVerified = false;
  assert.throws(() => verifySignedHostAdmission(f.request()), { code: 'OPERATION_ADMISSION_HOLD' });
  f.attestation.immutableVerified = true;
  f.attestation.expiresAt = 999;
  assert.throws(() => verifySignedHostAdmission(f.request()), { code: 'OPERATION_ADMISSION_HOLD' });
  f.attestation.expiresAt = 2000;
  f.attestation.executionRoot = '/host/journal/work';
  assert.throws(() => verifySignedHostAdmission(f.request()), { code: 'OPERATION_ADMISSION_HOLD' });
});

test('read-only mount checks reject writable nested and ambiguous stacked mounts', { skip: process.platform !== 'linux' }, () => {
  const root = '1 0 0:1 / / ro,relatime - ext4 /dev/root rw';
  const nested = '2 1 0:2 / /runtime/cache rw - tmpfs tmpfs rw';
  assert.equal(readOnlyMounts(root, ['/runtime']), true);
  assert.equal(readOnlyMounts(root + '\n' + nested, ['/runtime']), false);
  assert.equal(readOnlyMounts(root + '\n' + nested, ['/runtime/cache/file']), false);
  const helpers = root + '\n2 1 0:2 / /usr/bin rw - tmpfs tmpfs rw';
  assert.equal(readOnlyMounts(helpers, ['/opt/approved/python']), true);
  assert.equal(readOnlyMounts(helpers, ['/usr/bin', '/usr/bin/python3']), false);
  assert.throws(() => readOnlyMounts(root + '\n' + root, ['/runtime']), { code: 'OPERATION_ADMISSION_HOLD' });
  assert.equal(readOnlyMounts(root + '\n2 1 0:2 / /runtime\\040files ro - tmpfs tmpfs rw', ['/runtime files']), true);
});

test('production adapter rejects missing host authority rather than accepting caller keys', async () => {
  await assert.rejects(createHostOperationRuntime({ scope: {}, fence: {}, actor: 'maintainer', manifest: {} }),
    { code: 'OPERATION_ADMISSION_HOLD' });
});

test('supervised mount evidence includes nested mounts and rejects unsafe paths', { skip: process.platform !== 'linux' }, async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'adl-mount-evidence-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const nested = path.join(root, 'nested');
  await mkdir(nested);
  const mounts = `1 0 0:1 / / ro - ext4 /dev/root rw\n2 1 0:2 / ${nested} ro - tmpfs tmpfs rw`;
  const evidence = await supervisedMountEvidence(mounts, [root], []);
  assert.deepEqual(evidence.entries.map(entry => entry.path), [root, nested]);
  assert.ok(evidence.entries.every(entry => /^\d+$/.test(entry.dev) && /^\d+$/.test(entry.ino)));
  await assert.rejects(supervisedMountEvidence(mounts, ['/'], []), { code: 'OPERATION_ADMISSION_HOLD' });
});

test('masked directories expose only required runtime objects', () => {
  assert.deepEqual(supervisedMountRoots(['/opt', '/srv/runtime'], ['/opt/controller', '/opt/runtime/node', '/srv/runtime/codex']),
    ['/opt/controller', '/opt/runtime/node', '/srv/runtime']);
});

test('the controller must be unprivileged and unable to gain privileges', () => {
  const status = 'Uid: 1000 1000 1000 1000\nCapEff: 0\nCapPrm: 0\nCapInh: 0\nCapAmb: 0\nNoNewPrivs: 1\n';
  assert.equal(unprivilegedController(status, 1000), true);
  assert.equal(unprivilegedController(status.replace('CapPrm: 0', 'CapPrm: 1'), 1000), false);
  assert.equal(unprivilegedController(status.replace('CapEff: 0', 'CapEff: 1'), 1000), false);
  assert.equal(unprivilegedController(status.replace('1000 1000 1000 1000', '1000 0 0 1000'), 1000), false);
  assert.equal(unprivilegedController(status.replace('NoNewPrivs: 1', 'NoNewPrivs: 0'), 1000), false);
  assert.equal(unprivilegedController(status, 0), false);
  assert.equal(unprivilegedController('NoNewPrivs: 1', 1000), false);
});
