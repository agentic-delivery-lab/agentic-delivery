// agentic-primitive: {"id":"operation-runtime-admission","kind":"validator","enforcement":"deterministic","adrs":["ADR-0009","ADR-0018"],"domains":["agentic-delivery-governance","agentic-delivery-control-plane"]}
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { access, realpath, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { currentOperationPolicyReference } from './operation-budget-policy.mjs';

const hold = () => Object.assign(new Error('The exact runtime admission evidence requires owner reconciliation.'), {
  code: 'OPERATION_ADMISSION_HOLD',
});
const hex = (value, n) => typeof value === 'string' && new RegExp('^[0-9a-f]{' + n + '}$').test(value);
const exact = (value, keys) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
export function operationRuntimeDigest(manifest) {
  return createHash('sha256').update(JSON.stringify(manifest)).digest('hex');
}

export function codexCodeModeHostPath(executable) {
  return path.join(path.dirname(executable), process.platform === 'win32' ? 'codex-code-mode-host.exe' : 'codex-code-mode-host');
}

async function verifyFile(file) {
  if (!exact(file, ['path', 'sha256']) || !path.isAbsolute(file.path ?? '') || !hex(file.sha256, 64)) throw hold();
  if (await realpath(file.path) !== file.path) throw hold();
  const before = await stat(file.path);
  if (!before.isFile()) throw hold();
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(file.path)) digest.update(chunk);
  const after = await stat(file.path);
  if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size
    || before.mtimeMs !== after.mtimeMs || digest.digest('hex') !== file.sha256) throw hold();
}

// Only the trusted host can supply verifyHostAdmission. It must verify the
// owner-approved immutable composition, its complete runtime/configuration
// closure and read-only mounts. A file hash alone cannot establish that trust.
export async function verifyOperationRuntime({ runtime, controllerCommit, profileReference, actor, repositoryId, issue }) {
  try {
    const { verifyHostAdmission } = runtime ?? {};
    const { scope, fence, manifest } = structuredClone({
      scope: runtime?.scope, fence: runtime?.fence, manifest: runtime?.manifest,
    });
    if (!scope || !fence || typeof actor !== 'string' || !actor.trim() || typeof verifyHostAdmission !== 'function'
      || !exact(manifest, ['schemaVersion', 'controllerCommit', 'policySha256', 'contextSha256',
        'profileReference', 'codexExecutable', 'nodeExecutable', 'nodeVersion', 'platform', 'arch', 'runtimeFiles'])
      || manifest.schemaVersion !== 1 || manifest.controllerCommit !== controllerCommit
      || manifest.policySha256 !== currentOperationPolicyReference().sha256 || manifest.policySha256 !== scope.policySha256
      || manifest.contextSha256 !== scope.contextSha256 || !isDeepStrictEqual(manifest.profileReference, profileReference)
      || !isDeepStrictEqual(runtime.profileReference, profileReference)
      || scope.repositoryId !== repositoryId || scope.issue !== Number(issue) || scope.controllerCommit !== controllerCommit
      || manifest.nodeVersion !== process.version || manifest.platform !== process.platform || manifest.arch !== process.arch
      || !Array.isArray(manifest.runtimeFiles) || manifest.runtimeFiles.length > 128
      || operationRuntimeDigest(manifest) !== scope.runtimeSha256) throw hold();
    const proof = await verifyHostAdmission({ scope: structuredClone(scope), fence: structuredClone(fence),
      actor, manifest: structuredClone(manifest) });
    if (!exact(proof, ['scope', 'fence', 'actor', 'runtimeSha256', 'approved', 'immutable'])
      || !isDeepStrictEqual(proof.scope, scope) || !isDeepStrictEqual(proof.fence, fence)
      || proof.actor !== actor || proof.runtimeSha256 !== scope.runtimeSha256
      || proof.approved !== true || proof.immutable !== true) throw hold();
    if (await realpath(process.execPath) !== manifest.nodeExecutable?.path) throw hold();
    const codeModeHost = codexCodeModeHostPath(manifest.codexExecutable.path);
    if (!manifest.runtimeFiles.some(file => file?.path === codeModeHost)) throw hold();
    const verified = new Set();
    for (const file of [manifest.codexExecutable, manifest.nodeExecutable, ...manifest.runtimeFiles]) {
      const key = JSON.stringify(file);
      if (!verified.has(key)) { await verifyFile(file); verified.add(key); }
    }
    if (process.platform === 'win32') {
      if (path.extname(manifest.codexExecutable.path).toLowerCase() !== '.exe') throw hold();
    } else {
      await access(manifest.codexExecutable.path, constants.X_OK);
      await access(codeModeHost, constants.X_OK);
    }
    // The executable path is used directly, avoiding a later PATH lookup.
    return manifest.codexExecutable.path;
  } catch {
    throw hold();
  }
}
