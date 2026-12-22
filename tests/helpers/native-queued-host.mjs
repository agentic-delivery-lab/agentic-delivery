// Qualification adapter for the external services. Host admission, systemd,
// the filesystem sandbox and ledger are exercised through their real entry points.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { readFile, realpath, mkdir, writeFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import path from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);

export async function nativeQueuedHost() {
  const root = await realpath(process.env.ADL_NATIVE_QUEUED_ROOT);
  assert.match(root, /^\/var\/lib\/adl105-[a-zA-Z0-9_]+$/);
  const fixtureRoot = path.join(root, 'data');
  const executionRoot = path.join(fixtureRoot, 'execution');
  const hostRoot = path.join(fixtureRoot, 'journal');
  const codexHome = path.join(fixtureRoot, 'codex-home');
  const runtime = path.join(root, 'runtime');
  const controller = path.resolve(import.meta.dirname, '../..');
  const socketPath = path.join(root, 'sign.sock');
  const issued = [];
  const launches = [];
  let request;
  let active;
  const send = async (socket, value) => {
    const lines = createInterface({ input:socket });
    const read = lines[Symbol.asyncIterator]();
    socket.end(JSON.stringify(value) + '\n');
    try {
      const response = await read.next();
      assert.equal(response.value, 'OK', 'Host refused the fixture admission record.');
    } finally { lines.close(); socket.destroy(); }
  };
  return {
    fixtureOptions: { rootParent:fixtureRoot, stateParent:executionRoot },
    executionRoot, hostRoot, codexHome,

    async pinExecutable(manifest) {
      const file = async name => {
        const path = await realpath(name);
        return { path, sha256:createHash('sha256').update(await readFile(path)).digest('hex') };
      };
      manifest.codexExecutable = await file(path.join(runtime, 'codex'));
      manifest.runtimeFiles = [await file(path.join(runtime, 'codex-code-mode-host'))];
    },

    async provision(input) {
      const socket = connect(socketPath);
      await once(socket, 'connect');
      await send(socket, input);
      request = input;
    },

    async attachFixture(f) {
      await mkdir(f.stateRoot, { recursive:true, mode:0o700 });
      f.faults.supervisedWrite = true;
      const fetch = f.dependencies.fetch;
      f.dependencies.fetch = (url, options) => {
        if (!url.endsWith('/access_tokens')) return fetch(url, options);
        assert.equal(issued.includes(request.fence.leaseToken), false, 'Duplicate token minting');
        issued.push(request.fence.leaseToken);
        const token = 'ghs_' + (request.fence.leaseToken === '2:1' ? 'b' : 'a').repeat(36);
        return Promise.resolve(Response.json({ token, expires_at:'2099-01-01T00:00:00Z' }));
      };
      const createClient = f.dependencies.createClient;
      const runTurn = f.dependencies.runTurn;
      f.dependencies.createClient = options => {
        assert.equal(typeof options.spawnServer, 'function');
        const client = createClient();
        const child = options.spawnServer(options.command, [f.workspace], options);
        const ended = once(child, 'close');
        child.stdin.on('error', () => {});
        const stdout = createInterface({ input:child.stdout });
        const output = stdout[Symbol.asyncIterator]();
        let diagnostic = '';
        child.stderr.setEncoding('utf8').on('data', chunk => { diagnostic = (diagnostic + chunk).slice(-2000); });
        let stopped = false;
        const then = request;
        const journalPath = path.join(hostRoot, then.scope.operationId + '-'
          + then.fence.leaseToken.replace(':', '-') + '.json');
        const observe = async () => {
          const record = JSON.parse(await readFile(journalPath, 'utf8'));
          assert.match(record.unit, /^adl-operation-[0-9a-f]{64}\.service$/);
          const properties = 'Id,LoadState,ActiveState,SubState,InvocationID,ControlGroup,Transient,KillMode,Slice,ExitType';
          const env = { PATH:'/usr/bin:/bin', HOME:fixtureRoot,
            XDG_RUNTIME_DIR:'/run/user/' + process.getuid(), LC_ALL:'C' };
          const observations = await Promise.allSettled([
            exec('/usr/bin/systemctl', ['--user', 'show', record.unit, '--property=' + properties], { env, timeout:3000 }),
            exec('/usr/bin/systemctl', ['--user', 'show', 'app.slice', '--property=ControlGroup'], { env, timeout:3000 }),
          ]);
          return { journalState:record.state, unit:record.unit, observations:observations.map(item =>
            item.status === 'fulfilled' ? item.value.stdout.trim() : { exit:item.reason.code, stderr:item.reason.stderr }) };
        };
        let observed;
        const timer = setTimeout(() => {
          observed = observe().catch(error => ({ observationFailed:error.message }));
        }, 800);
        timer.unref();
        const report = async (stage, code) => {
          const host = observed ? await observed : await observe().catch(error => ({ observationFailed:error.message }));
          console.error('ADL105_HOST_FAILURE ' + JSON.stringify({
            stage, code, fence:then.fence.leaseToken, diagnostic, host,
          }));
        };
        const command = async name => {
          assert.equal(stopped, false);
          child.stdin.write(name + '\n');
          const response = await output.next();
          if (response.value !== name) await report(name);
          assert.equal(response.value, name, diagnostic);
        };
        active = command;
        launches.push({ fence:request.fence.leaseToken, child });
        return { ...client,
          async initialize() { await command('start'); },
          async close() {
            if (stopped) return;
            stopped = true;
            child.stdin.end();
            const [code] = await ended;
            clearTimeout(timer);
            stdout.close();
            if (code !== 0) await report('close', code);
            assert.equal(code, 0, diagnostic);
          },
        };
      };
      f.dependencies.runTurn = async args => {
        if (args.phase === 'implement' && !f.faults.pauseImplementation) {
          await active('write');
          assert.equal(await readFile(path.join(f.workspace, 'result.txt'), 'utf8'), 'implemented\n');
        }
        // The external model response is deterministic. The child has already
        // performed the observed write inside the real sandbox.
        return runTurn(args);
      };
      await writeFile(path.join(codexHome, 'auth.json'), '{}', { mode:0o600, flag:'wx' });
    },

    async verify({ scope, fences, before, after, db }) {
      const expected = fences.map(fence => fence.leaseToken);
      assert.deepEqual(issued, expected);
      assert.deepEqual(launches.map(item => item.fence), expected);
      const journals = await Promise.all(fences.map(async fence => {
        const name = scope.operationId + '-' + fence.leaseToken.replace(':','-') + '.json';
        const journal = JSON.parse(await readFile(path.join(hostRoot, name), 'utf8'));
        assert.equal(journal.state, 'settled');
        assert.equal(journal.token, null);
        assert.match(journal.invocation, /^[0-9a-f]{32}$/);
        assert.match(journal.group, /^\/user\.slice\//);
        return { fence:fence.leaseToken, invocation:journal.invocation, unit:journal.unit };
      }));
      assert.notEqual(journals[0].invocation, journals[1].invocation);
      const [writes] = await db.client.query(
        "SELECT count(*) AS count FROM public.delivery_operation_reservations WHERE operation_id=$1::uuid AND resource IN ('protected-github-write', 'protected-git-push')", [scope.operationId]);
      assert.ok(Number(writes.count) > 0);
      console.log('ADL105_EVIDENCE ' + JSON.stringify({
        controllerCommit:scope.controllerCommit, runtimeSha256:scope.runtimeSha256,
        operationId:scope.operationId, controller, journals, issued,
        turnsBefore:before.modelTurnCount, turnsAfter:after.modelTurnCount,
        protectedReservations:Number(writes.count), pullRequests:1, externalServices:'synthetic',
      }));
    },
  };
}
