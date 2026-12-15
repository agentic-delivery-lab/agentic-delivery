-- Source-only proposal. Apply only through a separately admitted migration.
-- A held owner is never reclaimed by time, lease expiry or replay cleanup.
CREATE TABLE IF NOT EXISTS public.delivery_operation_execution_owners (
  owner_key text PRIMARY KEY CHECK (owner_key = 'factory-account'),
  operation_id uuid NOT NULL REFERENCES public.delivery_operation_budgets(operation_id),
  origin_repository_id bigint NOT NULL CHECK (origin_repository_id > 0),
  source_issue_number integer NOT NULL CHECK (source_issue_number > 0),
  receipt_replay_key text NOT NULL CHECK (length(receipt_replay_key) BETWEEN 1 AND 256),
  lease_token text NOT NULL,
  workflow_run_id text NOT NULL CHECK (workflow_run_id ~ '^[1-9][0-9]*$'),
  workflow_run_attempt integer NOT NULL CHECK (workflow_run_attempt > 0),
  active_time_request_key text,
  active_time_started_at timestamptz,
  acquired_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (lease_token = workflow_run_id || ':' || workflow_run_attempt::text),
  CHECK (
    (active_time_request_key IS NULL AND active_time_started_at IS NULL)
    OR (active_time_request_key IS NOT NULL AND active_time_request_key ~ '^[0-9a-f]{64}$'
      AND active_time_started_at IS NOT NULL)
  ),
  UNIQUE (operation_id)
);

REVOKE ALL ON public.delivery_operation_execution_owners FROM PUBLIC;
