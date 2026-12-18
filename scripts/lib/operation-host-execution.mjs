// The trusted controller stays outside the supervised unit. Credentials are
// journaled over a private pipe and never passed to the Codex process.
import { execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { hostRecoveryScope } from './operation-host-recovery.mjs';

const supervisor = fileURLToPath(new URL('./host_operation_supervisor.py', import.meta.url));
const hold = () => Object.assign(new Error('Host execution evidence is incomplete; preserve the operation.'), {
  code: 'OPERATION_BUDGET_HOLD',
});
const supervisorEnvironment = () => ({
  PATH: '/usr/bin:/bin', HOME: process.env.HOME ?? '',
  XDG_RUNTIME_DIR: `/run/user/${process.getuid()}`, LC_ALL: 'C',
});

export function createHostExecution({ scope, fence, hostRoot, executionRoot, codexHome, manifest, controllerRoot, mountsEvidence }) {
  const binding = { hostRoot, executionRoot, operation: scope.operationId,
    scope: hostRecoveryScope(scope, fence), fence: fence.leaseToken };
  const executablePath = [...new Set([path.dirname(manifest.nodeExecutable.path),
    path.dirname(manifest.codexExecutable.path), '/usr/bin'])].join(path.delimiter);
  let prepared = false, tokenRecorded = false, launched = false;
  const request = (action, fields = {}) => new Promise((resolve, reject) => {
    const child = execFile('/usr/bin/python3', ['-I', '-B', supervisor], {
      timeout: 90000, maxBuffer: 8192, encoding: 'utf8', env: supervisorEnvironment(),
    }, (error, stdout) => {
      if (error) return reject(hold());
      try { resolve(stdout ? JSON.parse(stdout) : null); } catch { reject(hold()); }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify({ action, ...binding, ...fields }));
  });
  return {
    get attempted() { return prepared; },
    serverEnvironment(home, codexHome) {
      return { PATH: executablePath, HOME: home, CODEX_HOME: codexHome, LANG: 'C.UTF-8' };
    },
    async prepare() {
      if (prepared) throw hold();
      // Remember the attempt even if the response is lost.
      prepared = true;
      await request('prepare');
    },
    async recordToken(token) {
      if (!prepared || tokenRecorded) throw hold();
      await request('record-token', { token });
      tokenRecorded = true;
    },
    spawn(command, args, options, remainingMs, writablePaths) {
      const insideExecution = value => typeof value === 'string' && path.isAbsolute(value)
        && (value === executionRoot || value.startsWith(executionRoot + path.sep));
      if (!prepared || !tokenRecorded || launched || command !== manifest?.codexExecutable?.path
        || !insideExecution(options.env.HOME) || options.env.CODEX_HOME !== codexHome
        || !Number.isSafeInteger(remainingMs) || remainingMs < 1) throw hold();
      launched = true;
      const environment = this.serverEnvironment(options.env.HOME, options.env.CODEX_HOME);
      const child = spawn('/usr/bin/python3', ['-I', '-B', supervisor, '--attached'], {
        env: supervisorEnvironment(), stdio: ['pipe', 'pipe', 'pipe', 'pipe'], detached: true,
      });
      child.stdio[3].on('error', () => {});
      child.stdio[3].end(JSON.stringify({ action: 'launch-attached', ...binding,
        command: [command, ...args], seconds: Math.min(1800, Math.ceil(remainingMs / 1000)),
        cwd: options.cwd, environment, writablePaths, codexHome, mountsEvidence, readOnlyPaths: [...new Set([controllerRoot, ...mountsEvidence.entries.map(item => item.path), manifest.nodeExecutable.path,
          manifest.codexExecutable.path, ...manifest.runtimeFiles.map(file => file.path)])],
        expectedFiles: [...new Map([manifest.nodeExecutable, manifest.codexExecutable, ...manifest.runtimeFiles]
          .map(file => [file.path, file])).values()] }));
      return child;
    },
  };
}
