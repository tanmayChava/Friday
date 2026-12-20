-- 008_indexes_and_hardening.sql
-- Adds missing performance indexes for hot-path queries and ensures schema parity
-- with schema.sql in an idempotent manner.

-- Speed up conversation_cleared and daily_usage lookups on activity_logs
CREATE INDEX IF NOT EXISTS idx_activity_logs_event_created
  ON public.activity_logs (event_type, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_activity_logs_payload_gin
  ON public.activity_logs USING GIN (payload);

-- Speed up due-reminder lease claiming
CREATE INDEX IF NOT EXISTS idx_reminders_due_claim
  ON public.reminders (trigger_at ASC)
  WHERE is_completed = false AND is_cancelled = false;

-- Ensure optional columns referenced in schema.sql & code exist
ALTER TABLE public.memories
  ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'user';

ALTER TABLE public.reminders
  ADD COLUMN IF NOT EXISTS sent_at timestamptz NULL;

-- Ensure scheduled_briefings table exists for briefing claim idempotency
CREATE TABLE IF NOT EXISTS public.scheduled_briefings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id bigint NOT NULL,
  briefing_date text NOT NULL,
  scheduled_at timestamptz NOT NULL,
  claimed_at timestamptz NULL,
  sent_at timestamptz NULL,
  model_used text NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, briefing_date)
);

ALTER TABLE public.scheduled_briefings ENABLE ROW LEVEL SECURITY;
