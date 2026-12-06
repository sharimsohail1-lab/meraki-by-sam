-- Persistent photoshoots, separate from published product imagery
-- All fields use explicit empty sentinels so corrections can be cleared safely
CREATE TABLE IF NOT EXISTS photoshoot_jobs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL DEFAULT 'New outfit',
  product_id TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','processing','needs_input','awaiting_front','review','failed')),
  state JSONB NOT NULL DEFAULT '{}'::jsonb,
  revision INTEGER NOT NULL DEFAULT 0,
  lease_token TEXT NOT NULL DEFAULT '',
  lease_until TIMESTAMPTZ NOT NULL DEFAULT '-infinity',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS photoshoot_jobs_queue_idx ON photoshoot_jobs (status, lease_until, created_at);
ALTER TABLE photoshoot_jobs DISABLE ROW LEVEL SECURITY;
