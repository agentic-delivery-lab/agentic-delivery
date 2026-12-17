import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { operationRuntimeDigest } from '../../scripts/lib/operation-runtime-admission.mjs';

const executable = (async () => {
  const path = await realpath(process.execPath);
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return { path, sha256: hash.digest('hex') };
})();

// The controller fixture substitutes the client and host proof. It never runs Codex.
export async function fixtureRuntimeAdmission(scope, profileReference) {
  const file = await executable;
  const manifest = { schemaVersion: 1, controllerCommit: scope.controllerCommit,
    policySha256: scope.policySha256, contextSha256: scope.contextSha256, profileReference,
    codexExecutable: { ...file }, nodeExecutable: { ...file }, nodeVersion: process.version,
    platform: process.platform, arch: process.arch, runtimeFiles: [] };
  scope.runtimeSha256 = operationRuntimeDigest(manifest);
  return { manifest, async verifyHostAdmission({ scope, fence, actor, manifest }) {
    return { scope, fence, actor, runtimeSha256: operationRuntimeDigest(manifest), approved: true, immutable: true };
  } };
}
