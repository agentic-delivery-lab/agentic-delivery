-- Install only inside an operator transaction. The caller must take exclusive
-- locks on the state, observations, queue and receipts before its first read.
CREATE OR REPLACE FUNCTION pg_temp.archive_issue_60_mismatched_attempts(
  manifest jsonb, evidence jsonb, expected_updated_at timestamptz
) RETURNS integer LANGUAGE plpgsql AS $$
DECLARE
  archived integer;
  saved_scan jsonb;
BEGIN
  IF jsonb_typeof(manifest) IS DISTINCT FROM 'array' OR jsonb_array_length(manifest) <> 2 THEN
    RAISE EXCEPTION 'Exactly two archive candidates are required';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM unnest(ARRAY['public.webhook_reconciler_state'::regclass,
      'public.webhook_reconciler_observations'::regclass, 'public.webhook_redelivery_requests'::regclass,
      'public.webhook_controller_receipts'::regclass]) AS required(relation)
    WHERE NOT EXISTS (
      SELECT 1 FROM pg_locks held
      WHERE held.pid = pg_backend_pid() AND held.relation = required.relation
        AND held.mode = 'AccessExclusiveLock' AND held.granted
    )
  ) THEN
    RAISE EXCEPTION 'The archive transaction does not hold all required locks';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgrelid = 'public.webhook_redelivery_requests'::regclass
      AND tgname = 'webhook_redelivery_archive_guard' AND tgenabled = 'O'
  ) THEN
    RAISE EXCEPTION 'The webhook delivery archive guard is unavailable';
  END IF;

  IF (SELECT count(*) FROM (SELECT 1 FROM public.webhook_redelivery_requests
    WHERE request_status = 'exhausted' LIMIT 3) bounded_exhausted) <> 2 THEN
    RAISE EXCEPTION 'The exhausted inventory changed';
  END IF;

  SELECT to_jsonb(s) INTO saved_scan
    FROM public.webhook_reconciler_state s
    WHERE state_key = 'github-app-deliveries' AND updated_at = expected_updated_at;
  IF saved_scan IS NULL THEN
    RAISE EXCEPTION 'The expected reconciliation state changed';
  END IF;

  INSERT INTO public.webhook_redelivery_archive
    (delivery_guid, reason, queue_snapshot, observation_snapshot, scan_snapshot, operator_evidence)
    SELECT q.delivery_guid, 'history_unavailable_after_mismatched_attempts',
      to_jsonb(q), to_jsonb(o), saved_scan, evidence
    FROM jsonb_to_recordset(manifest) AS m(delivery_guid text, stored_delivery_id text,
      observed_delivery_id text, observation_installation_id text)
    JOIN public.webhook_redelivery_requests q USING (delivery_guid)
    JOIN public.webhook_reconciler_observations o USING (delivery_guid)
    WHERE q.request_status = 'exhausted'
      AND q.github_delivery_id::text = m.stored_delivery_id
      AND o.newest_delivery_id::text = m.observed_delivery_id
      AND m.stored_delivery_id <> m.observed_delivery_id
      AND m.observation_installation_id = '163255060'
      AND o.installation_id::text = m.observation_installation_id
      AND o.has_success IS FALSE
      AND NOT EXISTS (SELECT 1 FROM public.webhook_controller_receipts c
        WHERE split_part(c.replay_key, ':', 2) = q.delivery_guid);
  GET DIAGNOSTICS archived = ROW_COUNT;
  IF archived <> 2 THEN
    RAISE EXCEPTION 'The archive candidates changed';
  END IF;

  UPDATE public.webhook_redelivery_requests q SET request_status = 'archived'
    FROM jsonb_to_recordset(manifest) AS m(delivery_guid text)
    WHERE q.delivery_guid = m.delivery_guid;
  GET DIAGNOSTICS archived = ROW_COUNT;
  IF archived <> 2 THEN
    RAISE EXCEPTION 'The archive disposition count changed';
  END IF;

  UPDATE public.webhook_reconciler_state
    SET scan_cursor = NULL, scan_high_water_at = NULL,
      scan_high_water_delivery_id = NULL, updated_at = clock_timestamp()
    WHERE state_key = 'github-app-deliveries' AND updated_at = expected_updated_at;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'The reconciliation scan could not be restarted';
  END IF;
  IF (SELECT count(*) FROM jsonb_to_recordset(manifest) AS m(delivery_guid text)
    JOIN public.webhook_redelivery_requests q USING (delivery_guid)
    JOIN public.webhook_redelivery_archive a USING (delivery_guid)
    WHERE q.request_status = 'archived'
      AND to_jsonb(q) - 'request_status' = a.queue_snapshot - 'request_status'
      AND a.reason = 'history_unavailable_after_mismatched_attempts'
      AND a.operator_evidence = evidence) <> 2 THEN
    RAISE EXCEPTION 'The archive disposition read-back did not match';
  END IF;
  RETURN archived;
END $$;
