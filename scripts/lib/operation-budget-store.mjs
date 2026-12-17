// agentic-primitive: {"id":"operation-resource-budget-store","kind":"validator","enforcement":"deterministic","adrs":["ADR-0009","ADR-0018"],"domains":["agentic-delivery-governance","agentic-delivery-control-plane"]}
import { ACTIVE_TIME_LIMIT_MS } from './operation-active-time.mjs';

const resources = Object.freeze({
  model: { column:'model_turns', limit:8 }, validation: { column:'validation_attempts', limit:3 },
  controller: { column:'controller_attempts', limit:8 },
});
const scopeKeys = ['operationId','repositoryId','issue','controllerCommit','policySha256','contextSha256','runtimeSha256'];
const recoveryScopeKeys = scopeKeys.slice(1);
const hex = (value, length) => typeof value === 'string' && new RegExp(`^[0-9a-f]{${length}}$`).test(value);
const operationIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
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
function validatePreviousOwner(scope, previousOwner) {
  if (!exact(previousOwner,['fence','activeTimeRequestKey','activeTimeStartedAt'])) {
    throw hold('Previous execution owner evidence is incomplete; preserve the account execution owner.');
  }
  inputs(scope,previousOwner.fence,{recovery:true});
  const { activeTimeRequestKey, activeTimeStartedAt } = previousOwner;
  if (!((activeTimeRequestKey === null && activeTimeStartedAt === null)
    || (hex(activeTimeRequestKey,64) && typeof activeTimeStartedAt === 'string'
      && activeTimeStartedAt.length <= 64 && Number.isFinite(Date.parse(activeTimeStartedAt))))) {
    throw hold('Previous execution segment evidence is incomplete; preserve the account execution owner.');
  }
  return previousOwner;
}
const scopeMatch = `b.operation_id = $1::uuid AND b.origin_repository_id = $2::bigint AND b.source_issue_number = $3::integer
  AND b.controller_commit = $4 AND b.policy_sha256 = $5 AND b.context_sha256 = $6 AND b.runtime_sha256 = $7`;
const fenceMatch = `r.replay_key = $8 AND r.status = 'running' AND r.lease_token = $9
  AND r.lease_expires_at > clock_timestamp() AND r.expires_at > clock_timestamp()
  AND r.origin_repository_id = $2::bigint AND r.source_issue_number = $3::integer
  AND r.controller_commit = $4 AND r.workflow_run_id = $10 AND r.workflow_run_attempt = $11::integer`;
const executionOwnerMatch = `e.owner_key = 'factory-account' AND e.operation_id = b.operation_id
  AND e.origin_repository_id = $2::bigint AND e.source_issue_number = $3::integer
  AND e.receipt_replay_key = $8 AND e.lease_token = $9
  AND e.workflow_run_id = $10 AND e.workflow_run_attempt = $11::integer`;
const recoveryFenceMatch = `r.replay_key = $7 AND r.status = 'running' AND r.lease_token = $8
  AND r.lease_expires_at > clock_timestamp() AND r.expires_at > clock_timestamp()
  AND r.origin_repository_id = $1::bigint AND r.source_issue_number = $2::integer
  AND r.controller_commit = $3 AND r.workflow_run_id = $9 AND r.workflow_run_attempt = $10::integer`;
const executionSegmentMatch = `(b.active_time_started_at IS NULL
    AND e.active_time_started_at IS NULL AND e.active_time_request_key IS NULL)
  OR (b.active_time_started_at IS NOT NULL
    AND b.active_time_receipt_replay_key = e.receipt_replay_key
    AND b.active_time_lease_token = e.lease_token
    AND b.active_time_owner_run_id = e.workflow_run_id
    AND b.active_time_owner_run_attempt = e.workflow_run_attempt
    AND b.active_time_started_at = e.active_time_started_at
    AND e.active_time_request_key ~ '^[0-9a-f]{64}$')`;
const activeTimeMatch = `b.active_time_spent_ms IS NOT NULL
  AND b.active_time_receipt_replay_key = $8 AND b.active_time_lease_token = $9
  AND b.active_time_owner_run_id = $10 AND b.active_time_owner_run_attempt = $11::integer
  AND b.active_time_started_at IS NOT NULL AND clock_timestamp() >= b.active_time_started_at
  AND b.active_time_spent_ms + FLOOR(EXTRACT(EPOCH FROM (clock_timestamp() - b.active_time_started_at)) * 1000)::bigint < ${ACTIVE_TIME_LIMIT_MS}
  AND EXISTS (SELECT 1 FROM public.delivery_operation_execution_owners AS e WHERE ${executionOwnerMatch}
    AND e.active_time_started_at = b.active_time_started_at
    AND e.active_time_request_key ~ '^[0-9a-f]{64}$')`;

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
  // Recover the identity from the durable ledger after loss of the local root.
  // The caller must independently admit the source, pins and current receipt.
  // This read does not claim ownership or authorize execution.
  async recoverBudgetIdentity(scope, fence) {
    const row = await this.observeForRecovery(scope, fence);
    const integer = (value, limit = Number.MAX_SAFE_INTEGER) => {
      if (typeof value !== 'number' && (typeof value !== 'string' || !/^(?:0|[1-9][0-9]*)$/.test(value))) {
        throw hold('Operation consumption is unknown; preserve the durable record for readmission.');
      }
      const number = Number(value);
      if (!Number.isSafeInteger(number) || number < 0 || number > limit) {
        throw hold('Operation consumption is invalid; preserve the durable record for readmission.');
      }
      return number;
    };
    if (!row || typeof row.operation_id !== 'string' || !operationIdPattern.test(row.operation_id)
      || String(row.origin_repository_id) !== scope.repositoryId || Number(row.source_issue_number) !== scope.issue
      || row.controller_commit !== scope.controllerCommit || row.policy_sha256 !== scope.policySha256
      || row.context_sha256 !== scope.contextSha256 || row.runtime_sha256 !== scope.runtimeSha256) {
      throw hold('Operation identity differs from the admitted source; preserve the durable record for readmission.');
    }
    const consumption = {
      model: integer(row.model_turns, resources.model.limit),
      validation: integer(row.validation_attempts, resources.validation.limit),
      controller: integer(row.controller_attempts, resources.controller.limit),
      activeTimeMs: integer(row.active_time_spent_ms),
    };
    const segment = [row.active_time_receipt_replay_key, row.active_time_lease_token,
      row.active_time_owner_run_id, row.active_time_owner_run_attempt, row.active_time_started_at];
    if (['active_time_receipt_replay_key', 'active_time_lease_token', 'active_time_owner_run_id',
      'active_time_owner_run_attempt', 'active_time_started_at'].some((key) => !Object.hasOwn(row, key))) {
      throw hold('Operation active segment is unknown; preserve the durable record for readmission.');
    }
    const unsettled = segment.some((value) => value != null);
    if (unsettled && (typeof segment[0] !== 'string' || !segment[0] || segment[0].length > 256
      || typeof segment[2] !== 'string' || !/^[1-9][0-9]*$/.test(segment[2])
      || !Number.isSafeInteger(Number(segment[3])) || Number(segment[3]) < 1
      || segment[1] !== `${segment[2]}:${Number(segment[3])}`
      || !Number.isFinite(Date.parse(segment[4])))) {
      throw hold('Operation active segment is incomplete; preserve the durable record for readmission.');
    }
    return {
      scope: { operationId: row.operation_id, ...scope },
      consumption,
      unsettled,
    };
  }
  async initialize(scope, consumed, fence, { requireNew = false } = {}) {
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
      WHERE ${requireNew ? 'FALSE AND ' : ''}${scopeMatch} AND ${columns.slice(0,-1).map((column,index) => `b.${column} >= $${12+index}::integer`).join(' AND ')}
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
  // The caller must independently authorize the action. The stable request
  // key identifies it and actionSha256 binds its target and payload.
  async reserveProtectedAction(scope, kind, requestKey, actionSha256, fence) {
    const values = inputs(scope,fence);
    if (!['protected-github-write','protected-git-push'].includes(kind) || !hex(requestKey,64) || !hex(actionSha256,64)) {
      throw hold('Protected action identity is invalid.');
    }
    const rows = await this.query(`WITH candidate AS MATERIALIZED (
      SELECT b.operation_id FROM public.delivery_operation_budgets AS b
      JOIN public.delivery_operation_execution_owners AS e ON e.operation_id = b.operation_id
      JOIN public.webhook_controller_receipts AS r ON r.replay_key = $8
      WHERE ${scopeMatch} AND ${activeTimeMatch} AND ${fenceMatch} AND ${executionOwnerMatch}
        AND e.active_time_started_at = b.active_time_started_at
      FOR UPDATE OF b,e,r
    ), reservation AS (
      INSERT INTO public.delivery_operation_reservations
        (operation_id,request_key,resource,receipt_replay_key,lease_token,workflow_run_id,workflow_run_attempt,action_sha256)
      SELECT candidate.operation_id,$12,$13,$8,$9,$10,$11::integer,$14
      FROM candidate JOIN public.delivery_operation_budgets AS b ON b.operation_id = candidate.operation_id
      WHERE ${scopeMatch} AND ${activeTimeMatch}
        AND EXISTS (SELECT 1 FROM public.webhook_controller_receipts AS r WHERE ${fenceMatch})
      ON CONFLICT (operation_id,request_key) DO NOTHING RETURNING operation_id
    ) SELECT operation_id FROM reservation`, [...values,requestKey,kind,actionSha256]);
    return {allowed:rows.length === 1};
  }
  async claimExecutionOwnership(scope, fence) {
    const values = inputs(scope,fence);
    const rows = await this.query(`WITH candidate AS MATERIALIZED (
      SELECT b.operation_id
      FROM public.delivery_operation_budgets AS b
      WHERE ${scopeMatch} AND b.active_time_spent_ms IS NOT NULL
        AND b.controller_attempts < ${resources.controller.limit}
        AND b.active_time_spent_ms < ${ACTIVE_TIME_LIMIT_MS} AND b.active_time_started_at IS NULL
        AND EXISTS (SELECT 1 FROM public.webhook_controller_receipts AS r WHERE ${fenceMatch})
      FOR UPDATE
    ), ownership AS (
      INSERT INTO public.delivery_operation_execution_owners
        (owner_key,operation_id,origin_repository_id,source_issue_number,receipt_replay_key,lease_token,workflow_run_id,workflow_run_attempt)
      SELECT 'factory-account',candidate.operation_id,$2::bigint,$3::integer,$8,$9,$10,$11::integer
      FROM candidate
      ON CONFLICT (owner_key) DO NOTHING
      RETURNING owner_key,operation_id
    ) SELECT ownership.owner_key,ownership.operation_id FROM ownership`,values);
    return rows.length === 1 ? {allowed:true,ownership:rows[0]} : {allowed:false};
  }
  async startActiveTime(scope, requestKey, fence) {
    const values = inputs(scope,fence);
    if (!hex(requestKey,64)) throw hold('Operation active-time request identity is invalid.');
    const rows = await this.query(`WITH candidate AS MATERIALIZED (
      SELECT b.operation_id
      FROM public.delivery_operation_budgets AS b
      JOIN public.delivery_operation_execution_owners AS e ON e.operation_id = b.operation_id
      WHERE ${scopeMatch} AND b.controller_attempts < ${resources.controller.limit}
        AND b.active_time_spent_ms < ${ACTIVE_TIME_LIMIT_MS} AND b.active_time_started_at IS NULL
        AND ${executionOwnerMatch} AND e.active_time_started_at IS NULL AND e.active_time_request_key IS NULL
        AND EXISTS (SELECT 1 FROM public.webhook_controller_receipts AS r WHERE ${fenceMatch})
      FOR UPDATE OF b,e
    ), reservation AS (
      INSERT INTO public.delivery_operation_reservations
        (operation_id,request_key,resource,receipt_replay_key,lease_token,workflow_run_id,workflow_run_attempt)
      SELECT candidate.operation_id,$12,'controller',$8,$9,$10,$11::integer
      FROM candidate
      ON CONFLICT (operation_id,request_key) DO NOTHING RETURNING operation_id
    ), started AS (
      UPDATE public.delivery_operation_budgets AS b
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
        AND EXISTS (SELECT 1 FROM public.delivery_operation_execution_owners AS e WHERE ${executionOwnerMatch}
          AND e.active_time_started_at IS NULL AND e.active_time_request_key IS NULL)
        AND EXISTS (SELECT 1 FROM public.webhook_controller_receipts AS r WHERE ${fenceMatch})
      RETURNING b.*
    ), ownership AS (
      UPDATE public.delivery_operation_execution_owners AS e
      SET active_time_request_key = $12, active_time_started_at = started.active_time_started_at
      FROM started
      WHERE e.owner_key = 'factory-account' AND e.operation_id = started.operation_id
        AND e.origin_repository_id = $2::bigint AND e.source_issue_number = $3::integer
        AND e.receipt_replay_key = $8 AND e.lease_token = $9
        AND e.workflow_run_id = $10 AND e.workflow_run_attempt = $11::integer
        AND e.active_time_started_at IS NULL AND e.active_time_request_key IS NULL
      RETURNING e.operation_id
    ) SELECT started.* FROM started JOIN ownership USING (operation_id)`, [...values,requestKey]);
    return rows.length === 1 ? {allowed:true,consumption:rows[0]} : {allowed:false};
  }
  async remainingActiveTime(scope, fence) {
    const values = inputs(scope,fence);
    const rows = await this.query(`SELECT b.*,
        (SELECT FLOOR(EXTRACT(EPOCH FROM (LEAST(r.lease_expires_at,r.expires_at) - statement_timestamp())) * 1000)::bigint
          FROM public.webhook_controller_receipts AS r WHERE ${fenceMatch}) AS receipt_remaining_ms,
        GREATEST(0, ${ACTIVE_TIME_LIMIT_MS} - b.active_time_spent_ms -
          FLOOR(EXTRACT(EPOCH FROM (statement_timestamp() - b.active_time_started_at)) * 1000))::bigint AS active_time_remaining_ms
      FROM public.delivery_operation_budgets AS b
      WHERE ${scopeMatch} AND b.active_time_owner_run_id = $10
        AND b.active_time_receipt_replay_key = $8 AND b.active_time_lease_token = $9
        AND b.active_time_owner_run_attempt = $11::integer AND b.active_time_spent_ms IS NOT NULL
        AND b.active_time_started_at IS NOT NULL
        AND statement_timestamp() >= b.active_time_started_at
        AND EXISTS (SELECT 1 FROM public.delivery_operation_execution_owners AS e WHERE ${executionOwnerMatch}
          AND e.active_time_started_at = b.active_time_started_at
          AND e.active_time_request_key ~ '^[0-9a-f]{64}$')
        AND EXISTS (SELECT 1 FROM public.webhook_controller_receipts AS r WHERE ${fenceMatch})`,values);
    if (rows.length !== 1) throw hold('Operation active-time owner, lease or consumption requires readmission.');
    const remainingMs = Number(rows[0].active_time_remaining_ms);
    const receiptRemainingMs = Number(rows[0].receipt_remaining_ms);
    if (rows[0].active_time_remaining_ms == null || rows[0].receipt_remaining_ms == null
      || !Number.isSafeInteger(remainingMs) || remainingMs < 0 || !Number.isSafeInteger(receiptRemainingMs) || receiptRemainingMs < 0) {
      throw hold('Operation active-time or receipt consumption is unknown or invalid.');
    }
    return {remainingMs,receiptRemainingMs,consumption:rows[0]};
  }
  async settleActiveTime(scope, fence, {shutdownConfirmed} = {}) {
    if (shutdownConfirmed !== true) throw hold('Owned execution shutdown is unconfirmed; preserve the active-time reservation.');
    const values = inputs(scope,fence);
    const rows = await this.query(`WITH candidate AS MATERIALIZED (
      SELECT b.operation_id
      FROM public.delivery_operation_budgets AS b
      JOIN public.delivery_operation_execution_owners AS e ON e.operation_id = b.operation_id
      WHERE ${scopeMatch} AND b.active_time_owner_run_id = $10
        AND b.active_time_receipt_replay_key = $8 AND b.active_time_lease_token = $9
        AND b.active_time_owner_run_attempt = $11::integer AND b.active_time_spent_ms IS NOT NULL
        AND b.active_time_started_at IS NOT NULL AND statement_timestamp() >= b.active_time_started_at
        AND ${executionOwnerMatch} AND e.active_time_started_at = b.active_time_started_at
        AND e.active_time_request_key ~ '^[0-9a-f]{64}$'
        AND EXISTS (SELECT 1 FROM public.webhook_controller_receipts AS r WHERE ${fenceMatch})
      FOR UPDATE OF b,e
    ), settled AS (
      UPDATE public.delivery_operation_budgets AS b
      SET active_time_spent_ms = b.active_time_spent_ms +
          GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (statement_timestamp() - b.active_time_started_at)) * 1000)::bigint),
          active_time_receipt_replay_key = NULL,
          active_time_lease_token = NULL,
          active_time_owner_run_id = NULL,
          active_time_owner_run_attempt = NULL,
          active_time_started_at = NULL,
          updated_at = clock_timestamp()
      FROM candidate
      WHERE b.operation_id = candidate.operation_id
      RETURNING b.*
    ), ownership AS (
      UPDATE public.delivery_operation_execution_owners AS e
      SET active_time_request_key = NULL, active_time_started_at = NULL
      FROM settled
      WHERE e.owner_key = 'factory-account' AND e.operation_id = settled.operation_id
        AND e.origin_repository_id = $2::bigint AND e.source_issue_number = $3::integer
        AND e.receipt_replay_key = $8 AND e.lease_token = $9
        AND e.workflow_run_id = $10 AND e.workflow_run_attempt = $11::integer
        AND e.active_time_started_at IS NOT NULL AND e.active_time_request_key IS NOT NULL
      RETURNING e.operation_id
    ) SELECT settled.* FROM settled JOIN ownership USING (operation_id)`,values);
    if (rows.length !== 1) throw hold('Operation active-time settlement is uncertain; preserve the reservation for reconciliation.');
    return rows[0];
  }
  // Observe the exact owner and segment for independent shutdown and credential
  // verification. The observation alone never authorizes a transfer.
  async observeExecutionOwnerForRecovery(scope, fence) {
    const values = inputs(scope,fence,{recovery:true});
    const rows = await this.query(`SELECT e.receipt_replay_key,e.lease_token,e.workflow_run_id,e.workflow_run_attempt,
        e.active_time_request_key,e.active_time_started_at::text AS active_time_started_at
      FROM public.delivery_operation_budgets AS b
      JOIN public.delivery_operation_execution_owners AS e ON e.operation_id = b.operation_id
      WHERE b.origin_repository_id = $1::bigint AND b.source_issue_number = $2::integer
        AND b.controller_commit = $3 AND b.policy_sha256 = $4 AND b.context_sha256 = $5 AND b.runtime_sha256 = $6
        AND b.active_time_spent_ms IS NOT NULL AND e.owner_key = 'factory-account'
        AND e.origin_repository_id = $1::bigint AND e.source_issue_number = $2::integer
        AND (${executionSegmentMatch})
        AND EXISTS (SELECT 1 FROM public.webhook_controller_receipts AS r WHERE ${recoveryFenceMatch})`,values);
    if (rows.length !== 1) throw hold('Previous execution owner requires readmission.');
    const row = rows[0];
    return validatePreviousOwner(scope,{
      fence: { replayKey:row.receipt_replay_key, leaseToken:row.lease_token,
        workflowRunId:row.workflow_run_id, workflowRunAttempt:Number(row.workflow_run_attempt) },
      activeTimeRequestKey:row.active_time_request_key, activeTimeStartedAt:row.active_time_started_at,
    });
  }
  // Read back a settled transfer after its response was lost. This does not
  // transfer ownership or establish shutdown proof for an active segment.
  async confirmSettledExecutionOwnership(scope, fence) {
    const values = inputs(scope, fence);
    const rows = await this.query(`SELECT e.owner_key,e.operation_id
      FROM public.delivery_operation_budgets AS b
      JOIN public.delivery_operation_execution_owners AS e ON e.operation_id = b.operation_id
      WHERE ${scopeMatch} AND ${executionOwnerMatch} AND b.active_time_spent_ms IS NOT NULL
        AND b.active_time_started_at IS NULL AND e.active_time_started_at IS NULL
        AND e.active_time_request_key IS NULL
        AND EXISTS (SELECT 1 FROM public.webhook_controller_receipts AS r WHERE ${fenceMatch})`, values);
    return rows.length === 1 ? { allowed:true, ownership:rows[0] } : { allowed:false };
  }
  async recoverExecutionOwnership(scope, fence, {previousOwner, shutdownConfirmed, tokenRevocationConfirmed} = {}) {
    // Both confirmations must refer to this exact previous owner and segment.
    // Receipt expiry does not establish either fact.
    if (shutdownConfirmed !== true || tokenRevocationConfirmed !== true) {
      throw hold('Previous execution shutdown or credential revocation is unconfirmed; preserve the account execution owner.');
    }
    const values = inputs(scope,fence,{recovery:true});
    validatePreviousOwner(scope,previousOwner);
    const { activeTimeRequestKey, activeTimeStartedAt } = previousOwner;
    // Recover the durable identity without relying on a surviving local checkpoint.
    // Bind the transfer to that same identity even if the row changes after the read.
    const recovered = await this.recoverBudgetIdentity(scope, fence);
    const rows = await this.query(`WITH candidate AS MATERIALIZED (
      SELECT b.operation_id
      FROM public.delivery_operation_budgets AS b
      JOIN public.delivery_operation_execution_owners AS e ON e.operation_id = b.operation_id
      WHERE b.origin_repository_id = $1::bigint AND b.source_issue_number = $2::integer
        AND b.operation_id = $11::uuid
        AND b.controller_commit = $3 AND b.policy_sha256 = $4 AND b.context_sha256 = $5 AND b.runtime_sha256 = $6
        AND b.active_time_spent_ms IS NOT NULL
        AND (b.active_time_started_at IS NULL OR statement_timestamp() >= b.active_time_started_at)
        AND e.owner_key = 'factory-account' AND e.origin_repository_id = $1::bigint AND e.source_issue_number = $2::integer
        AND (${executionSegmentMatch})
        AND ((e.receipt_replay_key = $7 AND e.lease_token = $8 AND e.workflow_run_id = $9
              AND e.workflow_run_attempt = $10::integer AND b.active_time_started_at IS NULL)
          OR ((e.receipt_replay_key, e.lease_token, e.workflow_run_id, e.workflow_run_attempt)
                <> ($7, $8, $9, $10::integer)
            AND e.receipt_replay_key = $12 AND e.lease_token = $13 AND e.workflow_run_id = $14
            AND e.workflow_run_attempt = $15::integer
            AND e.active_time_request_key IS NOT DISTINCT FROM $16::text
            AND e.active_time_started_at IS NOT DISTINCT FROM $17::timestamptz))
        AND EXISTS (SELECT 1 FROM public.webhook_controller_receipts AS r WHERE ${recoveryFenceMatch})
      FOR UPDATE OF b,e
    ), settled AS (
      UPDATE public.delivery_operation_budgets AS b
      SET active_time_spent_ms = b.active_time_spent_ms + CASE
            WHEN b.active_time_started_at IS NULL THEN 0
            ELSE GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (statement_timestamp() - b.active_time_started_at)) * 1000)::bigint)
          END,
          active_time_receipt_replay_key = NULL,
          active_time_lease_token = NULL,
          active_time_owner_run_id = NULL,
          active_time_owner_run_attempt = NULL,
          active_time_started_at = NULL,
          updated_at = clock_timestamp()
      FROM candidate
      WHERE b.operation_id = candidate.operation_id
      RETURNING b.operation_id,b.active_time_spent_ms
    ), ownership AS (
      UPDATE public.delivery_operation_execution_owners AS e
      SET receipt_replay_key = $7, lease_token = $8, workflow_run_id = $9,
          workflow_run_attempt = $10::integer, active_time_request_key = NULL,
          active_time_started_at = NULL, acquired_at = clock_timestamp()
      FROM settled
      WHERE e.owner_key = 'factory-account' AND e.operation_id = settled.operation_id
      RETURNING e.owner_key,e.operation_id
    ) SELECT ownership.owner_key,ownership.operation_id,settled.active_time_spent_ms
      FROM ownership JOIN settled USING (operation_id)`,[...values,recovered.scope.operationId,
        previousOwner.fence.replayKey,previousOwner.fence.leaseToken,previousOwner.fence.workflowRunId,
        previousOwner.fence.workflowRunAttempt,activeTimeRequestKey,activeTimeStartedAt]);
    return rows.length === 1 ? {allowed:true,ownership:rows[0]} : {allowed:false};
  }
  async releaseExecutionOwnership(scope, fence, {shutdownConfirmed, tokenRevocationConfirmed} = {}) {
    if (shutdownConfirmed !== true || tokenRevocationConfirmed !== true) {
      throw hold('Account execution owner shutdown or credential revocation is unconfirmed; preserve the owner.');
    }
    const values = inputs(scope,fence);
    let rows;
    try {
      rows = await this.query(`DELETE FROM public.delivery_operation_execution_owners AS e
        USING public.delivery_operation_budgets AS b
        WHERE ${scopeMatch} AND e.operation_id = b.operation_id
          AND ${executionOwnerMatch} AND b.active_time_spent_ms IS NOT NULL
          AND b.active_time_started_at IS NULL
          AND e.active_time_request_key IS NULL AND e.active_time_started_at IS NULL
          AND EXISTS (SELECT 1 FROM public.webhook_controller_receipts AS r WHERE ${fenceMatch})
        RETURNING e.owner_key,e.operation_id`,values);
    } catch {
      rows = [];
    }
    if (rows.length === 1) return {released:true,operationId:rows[0].operation_id,reconciled:false};
    const readback = await this.query(`SELECT b.operation_id,b.active_time_spent_ms,b.active_time_started_at,
        e.operation_id AS owner_operation_id
      FROM public.delivery_operation_budgets AS b
      LEFT JOIN public.delivery_operation_execution_owners AS e ON e.owner_key = 'factory-account'
      WHERE ${scopeMatch} AND b.active_time_spent_ms IS NOT NULL
        AND b.active_time_started_at IS NULL
        AND EXISTS (SELECT 1 FROM public.webhook_controller_receipts AS r WHERE ${fenceMatch})`,values);
    if (readback.length !== 1 || readback[0].owner_operation_id === scope.operationId) {
      throw hold('Account execution owner release is uncertain; reconcile the exact owner and settled budget before continuing.');
    }
    return {released:true,operationId:scope.operationId,reconciled:true};
  }
}
