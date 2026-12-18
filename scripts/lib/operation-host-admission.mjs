// agentic-primitive: {"id":"operation-host-admission","kind":"validator","enforcement":"deterministic","adrs":["ADR-0009","ADR-0018"],"domains":["agentic-delivery-governance","agentic-delivery-control-plane"]}
import { createHash, createPublicKey, verify } from 'node:crypto';
import { lstat, readFile, readlink, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { fileURLToPath } from 'node:url';
import { operationRuntimeDigest } from './operation-runtime-admission.mjs';
import { createHostExecution } from './operation-host-execution.mjs';
import { confirmHostExecutionShutdown } from './operation-host-recovery.mjs';

const authority = '/etc/agentic-delivery/runtime-authority';
const controllerRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const hold = () => Object.assign(new Error('Host runtime approval requires owner reconciliation.'), {
  code: 'OPERATION_ADMISSION_HOLD',
});
const check = value => { if (!value) throw hold(); };
const exact = (value, keys) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const digest = value => createHash('sha256').update(value).digest('hex');
const inside = (root, file) => file === root || file.startsWith(root === '/' ? '/' : root + path.sep);
const canonical = file => typeof file === 'string' && path.isAbsolute(file) && path.resolve(file) === file;
const hostHelpers = ['/usr/bin/python3', '/usr/bin/systemctl', '/usr/bin/systemd-run', '/usr/bin/env'];
const admittedRuntimes = new WeakSet();
export const isHostOperationRuntime = runtime => admittedRuntimes.has(runtime);
function immutableCopy(value) {
  const freeze = item => {
    if (item && typeof item === 'object') {
      for (const child of Object.values(item)) freeze(child);
      Object.freeze(item);
    }
    return item;
  };
  return freeze(structuredClone(value));
}

// Linux reports per-mount read-only flags before the separator. Reject ambiguous
// stacked mounts instead of assuming which one the kernel will resolve.
export function readOnlyMounts(text, roots) {
  const unescape = value => value.replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8)));
  const mounts = text.trim().split('\n').map(line => {
    const [left, right] = line.split(' - ');
    const fields = left?.split(' ');
    check(right && fields?.length >= 6);
    return { point: unescape(fields[4]), readOnly: fields[5].split(',').includes('ro') };
  });
  const covering = file => {
    const candidates = mounts.filter(mount => inside(mount.point, file)).sort((a, b) => b.point.length - a.point.length);
    check(candidates.length && (candidates.length === 1 || candidates[0].point !== candidates[1].point));
    return candidates[0];
  };
  return roots.every(root => canonical(root) && covering(root).readOnly
    && mounts.filter(mount => inside(root, mount.point)).every(mount => mount.readOnly));
}

// Capture the objects actually inspected by the controller. A systemd user
// manager can resolve the same paths in a different mount namespace.
export function supervisedMountRoots(roots, required) {
  // These directories are deliberately masked in the service. Bind only the
  // required objects below them, so the mask remains effective for other data.
  const masked = new Set(['/home', '/root', '/etc', '/var', '/opt', '/srv', '/mnt', '/media', '/run', '/tmp']);
  return [...new Set(roots.flatMap(root => masked.has(root)
    ? required.filter(file => file === root || file.startsWith(root + '/')) : [root]))];
}

export async function supervisedMountEvidence(text, roots, required) {
  roots = supervisedMountRoots(roots, required);
  const points = text.trim().split('\n').map(line => {
    const [left, right] = line.split(' - ');
    const fields = left?.split(' ');
    check(right && fields?.length >= 6);
    return fields[4].replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8)));
  });
  const paths = [...new Set([...roots, ...required, ...points.filter(point => roots.some(root => inside(root, point)))])];
  check(roots.length > 0 && paths.length <= 1024 && paths.every(p => canonical(p)
    && !/[\s\\%]/.test(p) && !['/', '/home', '/root', '/run', '/run/user'].includes(p)));
  const entries = await Promise.all(paths.map(async p => {
    check(await realpath(p) === p);
    const info = await stat(p, { bigint: true });
    return { path: p, dev: String(info.dev), ino: String(info.ino) };
  }));
  return { roots: [...roots], entries };
}

export function unprivilegedController(status, uid) {
  const identities = /^Uid:[ \t]+(\d+)[ \t]+(\d+)[ \t]+(\d+)[ \t]+(\d+)[ \t]*$/m.exec(status);
  const capabilities = ['CapEff', 'CapPrm', 'CapInh', 'CapAmb'].map(name =>
    new RegExp('^' + name + ':[ \\t]*([0-9a-f]+)$', 'mi').exec(status));
  return Number.isSafeInteger(uid) && uid > 0 && !!identities
    && identities.slice(1).every(value => value === String(uid))
    && /^NoNewPrivs:[ \t]*1$/m.test(status)
    && capabilities.every(value => !!value && BigInt('0x' + value[1]) === 0n);
}

function decode64(value) {
  check(typeof value === 'string' && value.length > 0 && value.length <= 1_000_000);
  const bytes = Buffer.from(value, 'base64');
  check(bytes.toString('base64') === value);
  return bytes;
}

function signedDocument(envelope, publicKey) {
  check(exact(envelope, ['payload', 'signature']));
  const payload = decode64(envelope.payload);
  const signature = decode64(envelope.signature);
  const key = createPublicKey(publicKey);
  check(key.asymmetricKeyType === 'ed25519' && verify(null, payload, key, signature));
  const document = JSON.parse(payload.toString('utf8'));
  check(Buffer.from(JSON.stringify(document)).equals(payload));
  return { document, sha256: digest(payload) };
}

// The two keys are separate host-provisioned trust anchors. This function
// verifies their signed documents; the production reader below owns key and
// mount selection. Callers cannot select authority paths through an Issue or
// environment variable.
export function verifySignedHostAdmission({ ownerEnvelope, hostEnvelope, ownerKey, hostKey,
  scope, fence, actor, manifest, now, requiredHelpers, immutableRootsVerified }) {
  try {
    const ownerPublic = createPublicKey(ownerKey);
    const hostPublic = createPublicKey(hostKey);
    check(!ownerPublic.export({ type: 'spki', format: 'der' }).equals(hostPublic.export({ type: 'spki', format: 'der' })));
    const owner = signedDocument(ownerEnvelope, ownerKey);
    const host = signedDocument(hostEnvelope, hostKey).document;
    const approved = owner.document;
    check(exact(approved, ['schemaVersion', 'manifest', 'immutableRoots', 'closureComplete', 'expiresAt'])
      && approved.schemaVersion === 1 && approved.closureComplete === true
      && Number.isSafeInteger(approved.expiresAt) && approved.expiresAt > now
      && isDeepStrictEqual(approved.manifest, manifest)
      && Array.isArray(approved.immutableRoots) && approved.immutableRoots.length > 0
      && approved.immutableRoots.length <= 128 && approved.immutableRoots.every(canonical));
    check(exact(host, ['schemaVersion', 'scope', 'fence', 'actor', 'runtimeSha256', 'ownerApprovalSha256',
      'mode', 'hostRoot', 'executionRoot', 'codexHome', 'isolationVerified', 'immutableVerified', 'expiresAt'])
      && host.schemaVersion === 1 && Number.isSafeInteger(host.expiresAt) && host.expiresAt > now
      && host.isolationVerified === true && host.immutableVerified === true
      && ['new', 'resume', 'recover'].includes(host.mode) && canonical(host.hostRoot) && canonical(host.executionRoot)
      && canonical(host.codexHome) && !inside(host.hostRoot, host.codexHome) && !inside(host.codexHome, host.hostRoot)
      && !inside(host.executionRoot, host.codexHome) && !inside(host.codexHome, host.executionRoot)
      && !inside(host.hostRoot, host.executionRoot) && !inside(host.executionRoot, host.hostRoot)
      && isDeepStrictEqual(host.scope, scope) && isDeepStrictEqual(host.fence, fence)
      && typeof actor === 'string' && actor.length > 0 && host.actor === actor
      && host.ownerApprovalSha256 === owner.sha256 && host.runtimeSha256 === operationRuntimeDigest(manifest)
      && scope.runtimeSha256 === host.runtimeSha256);
    check(Array.isArray(requiredHelpers) && requiredHelpers.length === 4 && requiredHelpers.every(canonical));
    check(requiredHelpers.every(helper => manifest.runtimeFiles.some(file => file?.path === helper
      && typeof file.sha256 === 'string' && /^[0-9a-f]{64}$/.test(file.sha256))));
    const files = [manifest.codexExecutable, manifest.nodeExecutable, ...manifest.runtimeFiles];
    const required = [controllerRoot, ...files.map(file => file?.path)];
    check(required.every(file => canonical(file) && approved.immutableRoots.some(root => inside(root, file)))
      && immutableRootsVerified(approved.immutableRoots, required) === true);
    return { proof: { scope: structuredClone(scope), fence: structuredClone(fence), actor,
      runtimeSha256: host.runtimeSha256, approved: true, immutable: true },
    mode: host.mode, hostRoot: host.hostRoot, executionRoot: host.executionRoot, codexHome: host.codexHome };
  } catch { throw hold(); }
}

async function authorityFile(name, mountInfo) {
  const file = path.join(authority, name);
  check(await realpath(file) === file && readOnlyMounts(mountInfo, [file]));
  for (let current = file; current !== '/'; current = path.dirname(current)) {
    const info = await lstat(current);
    check(info.uid === 0 && !(info.mode & 0o022) && !info.isSymbolicLink());
  }
  const info = await lstat(file);
  check(info.isFile() && info.size > 0 && info.size <= 1_000_000);
  return readFile(file, 'utf8');
}

async function readAdmission(request) {
  try {
    check(process.platform === 'linux' && process.getuid() !== 0
      && unprivilegedController(await readFile('/proc/self/status', 'utf8'), process.getuid()));
    const mounts = await readFile('/proc/self/mountinfo', 'utf8');
    const [ownerKey, hostKey, owner, host] = await Promise.all(
      ['owner.pub', 'host.pub', 'runtime.json', 'operation.json'].map(name => authorityFile(name, mounts)));
    const ownerEnvelope = JSON.parse(owner), hostEnvelope = JSON.parse(host);
    const approved = JSON.parse(decode64(ownerEnvelope.payload).toString('utf8'));
    check(Array.isArray(approved.immutableRoots) && Array.isArray(request.manifest.runtimeFiles));
    const roots = approved.immutableRoots;
    for (const root of roots) check(canonical(root) && await realpath(root) === root);
    for (const file of [request.manifest.codexExecutable, request.manifest.nodeExecutable, ...request.manifest.runtimeFiles]) {
      check(canonical(file?.path) && await realpath(file.path) === file.path);
    }
    check(await realpath('/usr/bin') === '/usr/bin');
    for (const dir of ['/', '/usr', '/usr/bin']) {
      const info = await lstat(dir);
      check(info.isDirectory() && info.uid === 0 && !(info.mode & 0o022));
    }
    const requiredHelpers = await Promise.all(hostHelpers.map(async file => {
      const target = await realpath(file);
      const info = await lstat(file);
      if (info.isSymbolicLink()) check(path.resolve(path.dirname(file), await readlink(file)) === target);
      else check(info.isFile() && file === target);
      return target;
    }));
    const admitted = verifySignedHostAdmission({ ...request, ownerEnvelope, hostEnvelope, ownerKey, hostKey, requiredHelpers, now: Date.now(),
      immutableRootsVerified: (approvedRoots, required) => readOnlyMounts(mounts, [...approvedRoots, ...required, '/usr/bin', ...hostHelpers]) });
    const home = await lstat(admitted.codexHome);
    const auth = await lstat(path.join(admitted.codexHome, 'auth.json'));
    check(home.isDirectory() && home.uid === process.getuid() && !(home.mode & 0o077)
      && await realpath(admitted.codexHome) === admitted.codexHome
      && auth.isFile() && auth.uid === process.getuid() && auth.nlink === 1 && !(auth.mode & 0o077)
      && !inside(controllerRoot, admitted.codexHome) && !inside(admitted.codexHome, controllerRoot));
    const mountsEvidence = await supervisedMountEvidence(mounts, roots,
      [controllerRoot, request.manifest.codexExecutable.path, request.manifest.nodeExecutable.path,
        ...request.manifest.runtimeFiles.map(file => file.path)]);
    return { ...admitted, mountsEvidence };
  } catch { throw hold(); }
}

// This creates a source-level adapter. It does not activate Actions delivery,
// provision keys or mounts, or start a process. The host must provision both
// independently signed records and immutable runtime before use.
export async function createHostOperationRuntime({ store, scope, fence, actor, manifest, profileReference }) {
  scope = immutableCopy(scope);
  fence = immutableCopy(fence);
  manifest = immutableCopy(manifest);
  profileReference = immutableCopy(profileReference);
  const request = { scope, fence, actor, manifest };
  const admitted = await readAdmission(request);
  const runtime = { store, scope, fence, manifest, profileReference, mode: admitted.mode,
    hostRoot: admitted.hostRoot, executionRoot: admitted.executionRoot, codexHome: admitted.codexHome,
    hostExecution: createHostExecution({ scope, fence, hostRoot: admitted.hostRoot, executionRoot: admitted.executionRoot,
      codexHome: admitted.codexHome, manifest, controllerRoot, mountsEvidence: admitted.mountsEvidence }),
    verifyHostAdmission: async input => {
      const current = await readAdmission(input);
      check(current.mode === admitted.mode && current.hostRoot === admitted.hostRoot
        && current.executionRoot === admitted.executionRoot && current.codexHome === admitted.codexHome
        && isDeepStrictEqual(current.mountsEvidence, admitted.mountsEvidence));
      return current.proof;
    },
    confirmShutdown: ({ scope: currentScope, fence: currentFence }) => confirmHostExecutionShutdown({
      scope: currentScope, fence: currentFence, hostRoot: admitted.hostRoot, executionRoot: admitted.executionRoot,
    }),
  };
  Object.freeze(runtime);
  admittedRuntimes.add(runtime);
  return runtime;
}
