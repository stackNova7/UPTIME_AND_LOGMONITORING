-- Error spikes in a service's logs, and alerts about them.
--
-- Every minute the worker counts each service's error and fatal entries in the last 5 minutes and
-- compares that with the hour before. A spike opens when the count passes a threshold fixed from
-- that pre-spike baseline, and closes once the count has stayed under it for a few minutes.
CREATE TABLE log_spikes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  service text NOT NULL,
  started_at timestamptz NOT NULL,
  resolved_at timestamptz,
  -- Errors per 5-minute window: the normal rate the spike was measured against, the count that
  -- opened it, the highest count while it lasted, and the count it must fall back under.
  baseline_per_window double precision NOT NULL,
  threshold integer NOT NULL,
  errors_at_start integer NOT NULL,
  peak_errors integer NOT NULL,
  -- When the count first dropped back under the threshold; cleared if it rises again.
  calm_since timestamptz,
  -- The most frequent error messages when it opened: [{ "message": ..., "count": ... }].
  samples jsonb NOT NULL DEFAULT '[]'
);
-- At most one open spike per service, so concurrent detectors cannot open two.
CREATE UNIQUE INDEX log_spikes_one_open ON log_spikes (organization_id, service) WHERE resolved_at IS NULL;
CREATE INDEX log_spikes_org_started_idx ON log_spikes (organization_id, started_at DESC);

-- Detection reads only error and fatal entries of the last hour, across all organizations. This
-- index holds just those rows, so the cost on ingest and the size stay small.
CREATE INDEX log_entries_errors_ts_idx ON log_entries (ts) WHERE level IN ('error', 'fatal');

-- Spike alerts point at their spike; the other kinds keep their subjects (migration 0010).
ALTER TABLE notification_outbox
  ADD COLUMN log_spike_id uuid REFERENCES log_spikes(id) ON DELETE CASCADE,
  DROP CONSTRAINT notification_outbox_kind_check,
  ADD CONSTRAINT notification_outbox_kind_check
    CHECK (kind IN ('opened', 'reminder', 'resolved', 'cert_expiring', 'log_spike', 'log_spike_resolved')),
  DROP CONSTRAINT notification_outbox_subject_check,
  ADD CONSTRAINT notification_outbox_subject_check CHECK (
    CASE
      WHEN kind IN ('log_spike', 'log_spike_resolved') THEN log_spike_id IS NOT NULL
      WHEN kind = 'cert_expiring' THEN monitor_id IS NOT NULL
      ELSE incident_id IS NOT NULL
    END);
