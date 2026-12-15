-- Source-only proposal. Apply only through separately admitted migration.
-- An active segment is not released by expiry or a new delivery/run attempt.
ALTER TABLE public.delivery_operation_budgets
  ADD COLUMN IF NOT EXISTS active_time_spent_ms bigint,
  ADD COLUMN IF NOT EXISTS active_time_receipt_replay_key text,
  ADD COLUMN IF NOT EXISTS active_time_lease_token text,
  ADD COLUMN IF NOT EXISTS active_time_owner_run_id text,
  ADD COLUMN IF NOT EXISTS active_time_owner_run_attempt integer,
  ADD COLUMN IF NOT EXISTS active_time_started_at timestamptz;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'delivery_operation_active_time_nonnegative'
      AND conrelid = 'public.delivery_operation_budgets'::regclass
  ) THEN
    ALTER TABLE public.delivery_operation_budgets
      ADD CONSTRAINT delivery_operation_active_time_nonnegative CHECK (
        active_time_spent_ms IS NULL OR active_time_spent_ms >= 0
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'delivery_operation_active_time_owner_complete'
      AND conrelid = 'public.delivery_operation_budgets'::regclass
  ) THEN
    ALTER TABLE public.delivery_operation_budgets
      ADD CONSTRAINT delivery_operation_active_time_owner_complete CHECK (
        (active_time_receipt_replay_key IS NULL AND active_time_lease_token IS NULL
          AND active_time_owner_run_id IS NULL AND active_time_owner_run_attempt IS NULL AND active_time_started_at IS NULL)
        OR
        (active_time_receipt_replay_key IS NOT NULL AND length(active_time_receipt_replay_key) BETWEEN 1 AND 256
          AND active_time_spent_ms IS NOT NULL
          AND active_time_lease_token IS NOT NULL
          AND active_time_owner_run_id IS NOT NULL AND active_time_owner_run_id ~ '^[1-9][0-9]*$'
          AND active_time_owner_run_attempt IS NOT NULL AND active_time_owner_run_attempt > 0
          AND active_time_lease_token = active_time_owner_run_id || ':' || active_time_owner_run_attempt::text
          AND active_time_started_at IS NOT NULL)
      );
  END IF;
END $$;

REVOKE ALL ON public.delivery_operation_budgets FROM PUBLIC;
