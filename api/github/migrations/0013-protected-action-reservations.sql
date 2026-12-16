-- Source-only proposal. Apply only through separately admitted migration.
-- Protected actions share the operation's durable, non-reusable request keys.
-- They do not consume controller, model or validation attempts.
ALTER TABLE public.delivery_operation_reservations
  ADD COLUMN IF NOT EXISTS action_sha256 text,
  DROP CONSTRAINT IF EXISTS delivery_operation_reservations_resource_check,
  ADD CONSTRAINT delivery_operation_reservations_resource_check
  CHECK (resource IN ('model', 'validation', 'controller', 'protected-github-write', 'protected-git-push')),
  DROP CONSTRAINT IF EXISTS delivery_operation_reservations_action_check,
  ADD CONSTRAINT delivery_operation_reservations_action_check CHECK (
    (resource IN ('model', 'validation', 'controller') AND action_sha256 IS NULL)
    OR (resource IN ('protected-github-write', 'protected-git-push')
      AND action_sha256 IS NOT NULL AND action_sha256 ~ '^[0-9a-f]{64}$')
  );
