-- Preserve a minimal audit record when an expired controller receipt is retired.
-- Existing controller revisions share this table, so enforce the guard here too.
CREATE TABLE IF NOT EXISTS public.webhook_controller_receipt_archive (
  archive_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  replay_key text NOT NULL,
  archived_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  reason text NOT NULL CHECK (reason IN ('completed_expired', 'closed_source_expired')),
  receipt_snapshot jsonb NOT NULL,
  source_verified_at timestamptz,
  CHECK ((reason = 'closed_source_expired') = (source_verified_at IS NOT NULL))
);

CREATE OR REPLACE FUNCTION public.guard_controller_receipt_retirement()
RETURNS trigger LANGUAGE plpgsql AS $guard$
DECLARE
  snapshot jsonb := to_jsonb(OLD) - 'lease_token';
BEGIN
  -- A legacy controller may try to reset an expired row on conflict.
  IF TG_OP = 'UPDATE' THEN
    IF OLD.expires_at > clock_timestamp() OR NEW.expires_at <= OLD.expires_at THEN
      RETURN NEW;
    END IF;
  END IF;
  IF OLD.expires_at > clock_timestamp() OR OLD.lease_token IS NOT NULL
      OR OLD.lease_expires_at IS NOT NULL THEN
    IF TG_OP = 'DELETE' THEN RETURN NULL; END IF;
    RAISE EXCEPTION 'Controller receipt is not eligible for retirement';
  END IF;
  IF OLD.status = 'completed' THEN
    INSERT INTO public.webhook_controller_receipt_archive (replay_key, reason, receipt_snapshot)
      VALUES (OLD.replay_key, 'completed_expired', snapshot);
  ELSIF TG_OP = 'DELETE' AND OLD.status IN ('retryable', 'exhausted')
      AND OLD.github_delivery_id IS NULL AND EXISTS (
        SELECT 1 FROM public.webhook_controller_receipt_archive a
        WHERE a.replay_key = OLD.replay_key AND a.reason = 'closed_source_expired'
          AND a.receipt_snapshot = snapshot AND a.source_verified_at IS NOT NULL
      ) THEN
    NULL;
  ELSE
    IF TG_OP = 'DELETE' THEN RETURN NULL; END IF;
    RAISE EXCEPTION 'Unresolved controller receipt requires verified retirement';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $guard$;

DROP TRIGGER IF EXISTS controller_receipt_retirement_guard ON public.webhook_controller_receipts;
CREATE TRIGGER controller_receipt_retirement_guard
  BEFORE DELETE OR UPDATE ON public.webhook_controller_receipts
  FOR EACH ROW EXECUTE FUNCTION public.guard_controller_receipt_retirement();

-- Only the reviewed operator path may call this after an independent GitHub
-- readback. The row is locked and compared to the exact reviewed snapshot.
CREATE OR REPLACE FUNCTION public.retire_verified_closed_controller_receipt(
  candidate_key text, expected_snapshot jsonb, verified_at timestamptz
) RETURNS boolean LANGUAGE plpgsql AS $retire$
DECLARE receipt public.webhook_controller_receipts%ROWTYPE;
BEGIN
  SELECT * INTO receipt FROM public.webhook_controller_receipts
    WHERE replay_key = candidate_key FOR UPDATE;
  IF NOT FOUND OR receipt.status NOT IN ('retryable', 'exhausted')
      OR receipt.expires_at > clock_timestamp() OR receipt.github_delivery_id IS NOT NULL
      OR receipt.lease_token IS NOT NULL OR receipt.lease_expires_at IS NOT NULL
      OR receipt.origin_repository IS NULL OR receipt.origin_repository_id IS NULL
      OR receipt.source_issue_number IS NULL
      OR verified_at IS NULL OR verified_at > clock_timestamp()
      OR verified_at < clock_timestamp() - interval '10 minutes'
      OR (to_jsonb(receipt) - 'lease_token') IS DISTINCT FROM expected_snapshot THEN
    RETURN false;
  END IF;
  INSERT INTO public.webhook_controller_receipt_archive
    (replay_key, reason, receipt_snapshot, source_verified_at)
    VALUES (candidate_key, 'closed_source_expired', expected_snapshot, verified_at);
  DELETE FROM public.webhook_controller_receipts WHERE replay_key = candidate_key;
  RETURN true;
END $retire$;
REVOKE ALL ON FUNCTION public.retire_verified_closed_controller_receipt(text, jsonb, timestamptz) FROM PUBLIC;
