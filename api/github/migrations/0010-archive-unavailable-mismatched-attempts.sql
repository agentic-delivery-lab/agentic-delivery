-- Keep the historical reason and distinguish the independently verified case.
ALTER TABLE public.webhook_redelivery_archive
  DROP CONSTRAINT webhook_redelivery_archive_reason_check,
  ADD CONSTRAINT webhook_redelivery_archive_reason_check CHECK (reason IN (
    'history_unavailable_after_id_precision_failure',
    'history_unavailable_after_mismatched_attempts'
  ));
