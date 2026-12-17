import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { rmSync } from 'node:fs';
import { mkdtemp, realpath, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { codexCodeModeHostPath, operationRuntimeDigest } from '../../scripts/lib/operation-runtime-admission.mjs';

const executable = (async () => {
  const path = await realpath(process.execPath);
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return { path, sha256: hash.digest('hex') };
})();

const codexFixture = (async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'adl-codex-runtime-'));
  process.once('exit', () => rmSync(directory, { recursive: true, force: true }));
  const executablePath = path.join(await realpath(directory), process.platform === 'win32' ? 'codex.exe' : 'codex');
  const helperPath = codexCodeModeHostPath(executablePath);
  const content = 'fixture executable';
  await Promise.all([executablePath, helperPath].map(file => writeFile(file, content, { mode: 0o700 })));
  const sha256 = createHash('sha256').update(content).digest('hex');
  return { executable: { path: executablePath, sha256 }, helper: { path: helperPath, sha256 } };
})();

// The controller fixture substitutes the client and host proof. It never runs Codex.
export async function fixtureRuntimeAdmission(scope, profileReference) {
  const file = await executable;
  const codex = await codexFixture;
  const manifest = { schemaVersion: 1, controllerCommit: scope.controllerCommit,
    policySha256: scope.policySha256, contextSha256: scope.contextSha256, profileReference,
    codexExecutable: { ...codex.executable }, nodeExecutable: { ...file }, nodeVersion: process.version,
    platform: process.platform, arch: process.arch, runtimeFiles: [{ ...codex.helper }] };
  scope.runtimeSha256 = operationRuntimeDigest(manifest);
  return { manifest, async verifyHostAdmission({ scope, fence, actor, manifest }) {
    return { scope, fence, actor, runtimeSha256: operationRuntimeDigest(manifest), approved: true, immutable: true };
  } };
}
