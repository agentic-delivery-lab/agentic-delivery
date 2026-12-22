-- One durable position for the bounded scheduled receipt cleanup.
CREATE TABLE IF NOT EXISTS public.controller_receipt_cleanup_progress (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  next_offset integer NOT NULL DEFAULT 0 CHECK (next_offset BETWEEN 0 AND 2147483627)
);
