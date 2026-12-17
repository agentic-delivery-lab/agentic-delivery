// agentic-primitive: {"id":"operation-budget-policy-identity","kind":"validator","enforcement":"deterministic","adrs":["ADR-0009","ADR-0018"],"domains":["agentic-delivery-governance","agentic-delivery-control-plane"]}
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { ACTIVE_TIME_LIMIT_MS } from './operation-active-time.mjs';

// A proposal fingerprint is identity, not approval or evidence of enforcement.
// Child and concurrency admission remains separate work.
// The owner withdrew universal tool-count and transport-attempt ceilings
// that supported stock-Codex interfaces do not establish.
export const INITIAL_OPERATION_LIMITS = Object.freeze({
  activeTimeMs: ACTIVE_TIME_LIMIT_MS,
  modelTurns: 8,
  validationAttempts: 3,
  childImplementations: 0,
  recursionDepth: 0,
  controllerAttempts: 8,
  concurrentImplementations: 1,
  automaticBillingOrModelFallback: false,
});

const sourceRoot = path.resolve(import.meta.dirname, '../..');
const implementations = [
  'scripts/codex-delivery.mjs',
  'scripts/lib/codex-client.mjs',
  'scripts/lib/github-app.mjs',
  'scripts/lib/codex-loop.mjs',
  'scripts/lib/operation-active-time.mjs',
  'scripts/lib/operation-budget-store.mjs',
  'scripts/lib/operation-protected-action.mjs',
  'scripts/lib/operation-controller-session.mjs',
  'scripts/lib/operation-host-recovery.mjs',
  'scripts/lib/host_operation_supervisor.py',
  'scripts/lib/host_operation_sandbox.py',
  'scripts/lib/strategy-context.mjs',
  'scripts/lib/validation-profile.mjs',
  'scripts/lib/issue-field-api.mjs',
  'scripts/lib/operation-receipt.mjs',
  'scripts/lib/operation-runtime-admission.mjs',
  'scripts/lib/operation-host-admission.mjs',
  'scripts/lib/operation-host-execution.mjs',
  'docs/architecture/operation-attempt-receipt.schema.json',
  'docs/architecture/delivery-evidence.schema.json',
  'api/github/migrations/0009-operation-resource-budgets.sql',
  'api/github/migrations/0011-operation-active-time.sql',
  'api/github/migrations/0012-operation-execution-owner.sql',
  'api/github/migrations/0013-protected-action-reservations.sql',
  'scripts/lib/operation-budget-policy.mjs',
].map((file) => ({ file, sha256: createHash('sha256').update(readFileSync(path.join(sourceRoot, file))).digest('hex') }));
const reference = Object.freeze({
  id: 'factory-initial-operation-budget',
  version: '1.0.0-proposed.12',
  sha256: createHash('sha256').update(JSON.stringify({ status: 'proposed', limits: INITIAL_OPERATION_LIMITS, implementations })).digest('hex'),
});

export function currentOperationPolicyReference() {
  return { ...reference };
}

export function matchesCurrentOperationPolicy(value) {
  return value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype
    && Object.keys(value).length === 3
    && value.id === reference.id && value.version === reference.version && value.sha256 === reference.sha256;
}
