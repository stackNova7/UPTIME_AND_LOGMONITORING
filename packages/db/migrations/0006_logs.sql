-- Log ingestion: API keys (stored hashed) and the log table.

CREATE TABLE api_keys (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name text NOT NULL,
  -- First characters of the key, shown in the UI so keys can be told apart. Not secret.
  prefix text NOT NULL,
  -- SHA-256 of the full key. Keys are 256 random bits, so a fast hash is enough: there is
  -- nothing to brute-force, and ingest needs a cheap lookup on every request.
  key_hash text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  revoked_at timestamptz
);
CREATE INDEX api_keys_org_idx ON api_keys(organization_id);

CREATE TABLE log_entries (
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  ts timestamptz NOT NULL,
  service text NOT NULL,
  level text NOT NULL CHECK (level IN ('debug', 'info', 'warn', 'error', 'fatal')),
  message text NOT NULL,
  attrs jsonb NOT NULL DEFAULT '{}',
  -- 'simple' config: no stemming or stop words, which suits identifiers, paths and error codes.
  search tsvector GENERATED ALWAYS AS (to_tsvector('simple', message)) STORED
);
CREATE INDEX log_entries_org_ts_idx ON log_entries(organization_id, ts DESC);
CREATE INDEX log_entries_org_service_ts_idx ON log_entries(organization_id, service, ts DESC);
CREATE INDEX log_entries_search_idx ON log_entries USING gin (search);

-- Chunk by day when TimescaleDB is present (the worker's retention job deletes old rows either way).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'timescaledb') THEN
    PERFORM create_hypertable('log_entries', 'ts', chunk_time_interval => INTERVAL '1 day');
  END IF;
END $$;
