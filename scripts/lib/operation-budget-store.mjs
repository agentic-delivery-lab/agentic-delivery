// agentic-primitive: {"id":"operation-resource-budget-store","kind":"validator","enforcement":"deterministic","adrs":["ADR-0009","ADR-0018"],"domains":["agentic-delivery-governance","agentic-delivery-control-plane"]}
import { ACTIVE_TIME_LIMIT_MS } from './operation-active-time.mjs';

const resources = Object.freeze({
  model: { column:'model_turns', limit:8 }, validation: { column:'validation_attempts', limit:3 },
  controller: { column:'controller_attempts', limit:8 },
});
const scopeKeys = ['operationId','repositoryId','issue','controllerCommit','policySha256','contextSha256','runtimeSha256'];
const recoveryScopeKeys = scopeKeys.slice(1);
const hex = (value, length) => typeof value === 'string' && new RegExp(`^[0-9a-f]{${length}}$`).test(value);
const hold = (message) => Object.assign(new Error(message), {code:'OPERATION_BUDGET_HOLD'});
const exact = (value, keys) => value && typeof value === 'object' && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value,key));
function inputs(scope, fence, {recovery = false} = {}) {
  const keys = recovery ? recoveryScopeKeys : scopeKeys;
  if (!exact(scope,keys) || (!recovery && !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(scope.operationId))
    || !/^[1-9][0-9]*$/.test(scope.repositoryId) || !Number.isSafeInteger(scope.issue) || scope.issue < 1
    || !hex(scope.controllerCommit,40) || !['policySha256','contextSha256','runtimeSha256'].every((key) => hex(scope[key],64))) throw hold('Operation budget scope is invalid.');
  if (!exact(fence,['replayKey','leaseToken','workflowRunId','workflowRunAttempt'])
    || typeof fence.replayKey !== 'string' || !fence.replayKey || fence.replayKey.length > 256
    || !/^[1-9][0-9]*$/.test(fence.workflowRunId) || !Number.isSafeInteger(fence.workflowRunAttempt) || fence.workflowRunAttempt < 1
    || fence.leaseToken !== `${fence.workflowRunId}:${fence.workflowRunAttempt}`) throw hold('Operation budget lease identity is invalid.');
  return [...keys.map((key) => scope[key]),fence.replayKey,fence.leaseToken,fence.workflowRunId,fence.workflowRunAttempt];
}
const scopeMatch = `b.operation_id = $1::uuid AND b.origin_repository_id = $2::bigint AND b.source_issue_number = $3::integer
  AND b.controller_commit = $4 AND b.policy_sha256 = $5 AND b.context_sha256 = $6 AND b.runtime_sha256 = $7`;
const fenceMatch = `r.replay_key = $8 AND r.status = 'running' AND r.lease_token = $9
  AND r.lease_expires_at > clock_timestamp() AND r.expires_at > clock_timestamp()
  AND r.origin_repository_id = $2::bigint AND r.source_issue_number = $3::integer
  AND r.controller_commit = $4 AND r.workflow_run_id = $10 AND r.workflow_run_attempt = $11::integer`;
const activeTimeMatch = `b.active_time_spent_ms IS NOT NULL
  AND b.active_time_receipt_replay_key = $8 AND b.active_time_lease_token = $9
  AND b.active_time_owner_run_id = $10 AND b.active_time_owner_run_attempt = $11::integer
  AND b.active_time_started_at IS NOT NULL AND clock_timestamp() >= b.active_time_started_at
  AND b.active_time_spent_ms + FLOOR(EXTRACT(EPOCH FROM (clock_timestamp() - b.active_time_started_at)) * 1000)::bigint < ${ACTIVE_TIME_LIMIT_MS}`;

export class OperationBudgetStore {
  constructor({client} = {}) {
    if (typeof client?.query !== 'function') throw hold('An admitted operation budget store is required.');
    this.client = client;
  }
  async query(statement, values) {
    try {
      const rows = await this.client.query(statement,values);
      if (!Array.isArray(rows)) throw new Error();
      return rows;
    } catch { throw hold('Operation budget storage outcome is uncertain; reconcile before retrying protected work.'); }
  }
  // Scope and fence must come from independently trusted inputs. This is a
  // point-in-time observation only: a matching row does not approve a runtime,
  // resume a session, settle uncertain work or authorize a protected action.
  async observeForRecovery(scope, fence) {
    const values = inputs(scope, fence, {recovery:true});
    const rows = await this.query(`SELECT b.* FROM public.delivery_operation_budgets AS b
      WHERE b.origin_repository_id = $1::bigint AND b.source_issue_number = $2::integer
        AND b.controller_commit = $3 AND b.policy_sha256 = $4 AND b.context_sha256 = $5 AND b.runtime_sha256 = $6
        AND EXISTS (SELECT 1 FROM public.webhook_controller_receipts AS r
          WHERE r.replay_key = $7 AND r.status = 'running' AND r.lease_token = $8
            AND r.lease_expires_at > clock_timestamp() AND r.expires_at > clock_timestamp()
            AND r.origin_repository_id = $1::bigint AND r.source_issue_number = $2::integer
            AND r.controller_commit = $3 AND r.workflow_run_id = $9 AND r.workflow_run_attempt = $10::integer)`, values);
    if (rows.length !== 1) throw hold('Operation budget identity, lease or consumption requires readmission.');
    return rows[0];
  }
  async initialize(scope, consumed, fence) {
    const values = inputs(scope,fence);
    // activeTimeMs must be a trusted settled checkpoint value. Recovery never
    // turns missing history into zero.
    const consumptionKeys = [...Object.keys(resources),'activeTimeMs'];
    if (!exact(consumed,consumptionKeys) || Object.entries(resources).some(([key,{limit}]) => !Number.isSafeInteger(consumed[key]) || consumed[key] < 0 || consumed[key] > limit)
      || !Number.isSafeInteger(consumed.activeTimeMs) || consumed.activeTimeMs < 0) throw hold('Operation consumption is unknown or invalid.');
    const columns = [...Object.values(resources).map(({column}) => column),'active_time_spent_ms'];
    const rows = await this.query(`INSERT INTO public.delivery_operation_budgets AS b
      (operation_id,origin_repository_id,source_issue_number,controller_commit,policy_sha256,context_sha256,runtime_sha256,${columns.join(',')})
      SELECT $1::uuid,$2::bigint,$3::integer,$4,$5,$6,$7,$12::integer,$13::integer,$14::integer,$15::bigint
      WHERE EXISTS (SELECT 1 FROM public.webhook_controller_receipts AS r WHERE ${fenceMatch})
      ON CONFLICT (origin_repository_id,source_issue_number) DO UPDATE SET operation_id = b.operation_id
      WHERE ${scopeMatch} AND ${columns.slice(0,-1).map((column,index) => `b.${column} >= $${12+index}::integer`).join(' AND ')}
        AND b.active_time_spent_ms IS NOT NULL AND b.active_time_spent_ms >= $15::bigint
      RETURNING b.*`, [...values,...Object.keys(resources).map((key) => consumed[key]),consumed.activeTimeMs]);
    if (rows.length !== 1) throw hold('Operation budget identity, lease or consumption requires readmission.');
    return rows[0];
  }
  async reserve(scope, resource, requestKey, fence) {
    const values = inputs(scope,fence);
    if (!Object.hasOwn(resources,resource) || !hex(requestKey,64)) throw hold('Operation budget resource or request identity is invalid.');
    // Identifiers and limits come only from this compiled policy, never payload SQL.
    const {column,limit} = resources[resource];
    const rows = await this.query(`WITH candidate AS MATERIALIZED (
      SELECT b.operation_id
      FROM public.delivery_operation_budgets AS b
      WHERE ${scopeMatch} AND b.${column} < ${limit}
        AND ${activeTimeMatch}
        AND EXISTS (SELECT 1 FROM public.webhook_controller_receipts AS r WHERE ${fenceMatch})
      FOR UPDATE
    ), reservation AS (
      INSERT INTO public.delivery_operation_reservations
        (operation_id,request_key,resource,receipt_replay_key,lease_token,workflow_run_id,workflow_run_attempt)
      SELECT candidate.operation_id,$12,$13,$8,$9,$10,$11::integer
      FROM candidate
      ON CONFLICT (operation_id,request_key) DO NOTHING RETURNING operation_id
    ) UPDATE public.delivery_operation_budgets AS b
      SET ${column} = b.${column} + 1, updated_at = clock_timestamp()
      FROM reservation AS reserved
      WHERE b.operation_id = reserved.operation_id AND ${scopeMatch} AND b.${column} < ${limit}
        AND ${activeTimeMatch}
        AND EXISTS (SELECT 1 FROM public.webhook_controller_receipts AS r WHERE ${fenceMatch})
      RETURNING b.*`, [...values,requestKey,resource]);
    // A lost response stays charged. Reusing its key never authorizes execution twice.
    return rows.length === 1 ? {allowed:true,consumption:rows[0]} : {allowed:false};
  }
  async startActiveTime(scope, requestKey, fence) {
    const values = inputs(scope,fence);
    if (!hex(requestKey,64)) throw hold('Operation active-time request identity is invalid.');
    const rows = await this.query(`WITH candidate AS MATERIALIZED (
      SELECT b.operation_id
      FROM public.delivery_operation_budgets AS b
      WHERE ${scopeMatch} AND b.controller_attempts < ${resources.controller.limit}
        AND b.active_time_spent_ms < ${ACTIVE_TIME_LIMIT_MS} AND b.active_time_started_at IS NULL
        AND EXISTS (SELECT 1 FROM public.webhook_controller_receipts AS r WHERE ${fenceMatch})
      FOR UPDATE
    ), reservation AS (
      INSERT INTO public.delivery_operation_reservations
        (operation_id,request_key,resource,receipt_replay_key,lease_token,workflow_run_id,workflow_run_attempt)
      SELECT candidate.operation_id,$12,'controller',$8,$9,$10,$11::integer
      FROM candidate
      ON CONFLICT (operation_id,request_key) DO NOTHING RETURNING operation_id
    ) UPDATE public.delivery_operation_budgets AS b
      SET controller_attempts = b.controller_attempts + 1,
          active_time_receipt_replay_key = $8,
          active_time_lease_token = $9,
          active_time_owner_run_id = $10,
          active_time_owner_run_attempt = $11::integer,
          active_time_started_at = clock_timestamp(),
          updated_at = clock_timestamp()
      FROM reservation AS reserved
      WHERE b.operation_id = reserved.operation_id AND ${scopeMatch}
        AND b.controller_attempts < ${resources.controller.limit}
        AND b.active_time_spent_ms < ${ACTIVE_TIME_LIMIT_MS} AND b.active_time_started_at IS NULL
        AND EXISTS (SELECT 1 FROM public.webhook_controller_receipts AS r WHERE ${fenceMatch})
      RETURNING b.*`, [...values,requestKey]);
    return rows.length === 1 ? {allowed:true,consumption:rows[0]} : {allowed:false};
  }
  async remainingActiveTime(scope, fence) {
    const values = inputs(scope,fence);
    const rows = await this.query(`SELECT b.*,
        GREATEST(0, ${ACTIVE_TIME_LIMIT_MS} - b.active_time_spent_ms -
          FLOOR(EXTRACT(EPOCH FROM (statement_timestamp() - b.active_time_started_at)) * 1000))::bigint AS active_time_remaining_ms
      FROM public.delivery_operation_budgets AS b
      WHERE ${scopeMatch} AND b.active_time_owner_run_id = $10
        AND b.active_time_receipt_replay_key = $8 AND b.active_time_lease_token = $9
        AND b.active_time_owner_run_attempt = $11::integer AND b.active_time_spent_ms IS NOT NULL
        AND b.active_time_started_at IS NOT NULL
        AND statement_timestamp() >= b.active_time_started_at
        AND EXISTS (SELECT 1 FROM public.webhook_controller_receipts AS r WHERE ${fenceMatch})`,values);
    if (rows.length !== 1) throw hold('Operation active-time owner, lease or consumption requires readmission.');
    const remainingMs = Number(rows[0].active_time_remaining_ms);
    if (!Number.isSafeInteger(remainingMs) || remainingMs < 0) throw hold('Operation active-time consumption is unknown or invalid.');
    return {remainingMs,consumption:rows[0]};
  }
  async settleActiveTime(scope, fence, {shutdownConfirmed} = {}) {
    if (shutdownConfirmed !== true) throw hold('Owned execution shutdown is unconfirmed; preserve the active-time reservation.');
    const values = inputs(scope,fence);
    const rows = await this.query(`UPDATE public.delivery_operation_budgets AS b
      SET active_time_spent_ms = b.active_time_spent_ms +
          GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (statement_timestamp() - b.active_time_started_at)) * 1000)::bigint),
          active_time_receipt_replay_key = NULL,
          active_time_lease_token = NULL,
          active_time_owner_run_id = NULL,
          active_time_owner_run_attempt = NULL,
          active_time_started_at = NULL,
          updated_at = clock_timestamp()
      WHERE ${scopeMatch} AND b.active_time_owner_run_id = $10
        AND b.active_time_receipt_replay_key = $8 AND b.active_time_lease_token = $9
        AND b.active_time_owner_run_attempt = $11::integer AND b.active_time_spent_ms IS NOT NULL
        AND b.active_time_started_at IS NOT NULL
        AND statement_timestamp() >= b.active_time_started_at
        AND EXISTS (SELECT 1 FROM public.webhook_controller_receipts AS r WHERE ${fenceMatch})
      RETURNING b.*`,values);
    if (rows.length !== 1) throw hold('Operation active-time settlement is uncertain; preserve the reservation for reconciliation.');
    return rows[0];
  }
}
