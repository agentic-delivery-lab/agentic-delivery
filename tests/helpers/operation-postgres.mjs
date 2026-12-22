import { execFile } from 'node:child_process';
import { readFile, readdir } from 'node:fs/promises';

// This adapter only accepts the dedicated disposable local test database.
export function operationTestDatabase({ socket, databaseUrl } = {}) {
  if (databaseUrl) {
    const target = new URL(databaseUrl);
    if (!['localhost','127.0.0.1','[::1]'].includes(target.hostname) || target.pathname !== '/operation_budget_test') throw new Error('Operation budget SQL tests require their dedicated local disposable database.');
  }

  function literal(value) {
    if (value === null) return 'NULL';
    if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
    if (typeof value === 'string') return `'${value.replaceAll("'", "''")}'`;
    throw new Error('Unsupported disposable-fixture parameter.');
  }
  // Feed stdin explicitly so SQL values never enter process arguments or shell syntax.
  async function databaseQuery(statement, values = []) {
    const sql = values.length ? `PREPARE operation_fixture AS ${statement}; EXECUTE operation_fixture(${values.map(literal).join(',')});` : statement;
    const args = ['-X','-q','--csv','-v','ON_ERROR_STOP=1'];
    if (socket) args.push('-h',socket,'-U','adl_fixture','-d','postgres'); else args.push('--dbname',databaseUrl);
    return new Promise((resolve,reject) => {
      const child = execFile('psql',args,{timeout:15000,maxBuffer:1024*1024},(error,stdout) => error ? reject(error) : resolve(stdout.trim()));
      child.stdin.end(sql);
    });
  }
  const client = { query:async (statement,values) => {
    const output = await databaseQuery(statement,values);
    if (!output) return [];
    // The fixture returns only UUID/hex/numeric/timestamp columns, never CSV text payloads.
    const [header,...lines] = output.split(/\r?\n/);
    const columns = header.split(',');
    const nullableBudgetFields = new Set(['active_time_receipt_replay_key','active_time_lease_token',
      'active_time_owner_run_id','active_time_owner_run_attempt','active_time_started_at','active_time_spent_ms','active_time_request_key']);
    return lines.filter(Boolean).map((line) => Object.fromEntries(line.split(',').map((value,index) =>
      [columns[index], value === '' && (statement.startsWith('SELECT b.* FROM public.delivery_operation_budgets AS b')
        || statement.startsWith('SELECT e.receipt_replay_key,e.lease_token,e.workflow_run_id,e.workflow_run_attempt'))
        && nullableBudgetFields.has(columns[index]) ? null
        : /^(model_turns|validation_attempts|controller_attempts|active_time_spent_ms|active_time_remaining_ms|receipt_remaining_ms)$/.test(columns[index]) ? Number(value) : value])));
  } };
  async function migrateBudgetFixture() {
    const migrations = new URL('../../api/github/migrations/',import.meta.url);
    // Receipt retirement has its own isolated database test. These fixtures
    // deliberately delete live test rows during teardown.
    for (const file of (await readdir(migrations)).filter((name) => name.endsWith('.sql') && !name.startsWith('0014-')).sort()) await databaseQuery(await readFile(new URL(file,migrations),'utf8'));
    await databaseQuery(await readFile(new URL('0009-operation-resource-budgets.sql',migrations),'utf8'));
    await databaseQuery(await readFile(new URL('0011-operation-active-time.sql',migrations),'utf8'));
    await databaseQuery(await readFile(new URL('0012-operation-execution-owner.sql',migrations),'utf8'));
  }

  return { enabled: Boolean(socket || databaseUrl), client, databaseQuery, migrateBudgetFixture };
}
