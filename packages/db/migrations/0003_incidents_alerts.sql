-- Incident state per monitor, incidents, notification channels, and a notification outbox.

ALTER TABLE monitors
  ADD COLUMN state text NOT NULL DEFAULT 'up' CHECK (state IN ('up', 'down')),
  ADD COLUMN consecutive_failures integer NOT NULL DEFAULT 0,
  ADD COLUMN consecutive_successes integer NOT NULL DEFAULT 0;

CREATE TABLE incidents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  monitor_id uuid NOT NULL REFERENCES monitors(id) ON DELETE CASCADE,
  started_at timestamptz NOT NULL,
  resolved_at timestamptz,
  cause text,
  acknowledged_by text REFERENCES users(id) ON DELETE SET NULL,
  acknowledged_at timestamptz,
  notification_count integer NOT NULL DEFAULT 0,
  last_notified_at timestamptz
);
-- At most one open incident per monitor, enforced by the database.
CREATE UNIQUE INDEX incidents_one_open ON incidents (monitor_id) WHERE resolved_at IS NULL;
CREATE INDEX incidents_monitor_started_idx ON incidents (monitor_id, started_at DESC);

CREATE TABLE notification_channels (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  type text NOT NULL CHECK (type IN ('email', 'slack', 'webhook')),
  name text NOT NULL,
  config jsonb NOT NULL,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX notification_channels_org_idx ON notification_channels (organization_id);

-- Written in the same transaction as the incident change, sent afterwards. A crash between the
-- two cannot lose a notification.
CREATE TABLE notification_outbox (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  incident_id uuid NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
  channel_id uuid NOT NULL REFERENCES notification_channels(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('opened', 'reminder', 'resolved')),
  payload jsonb NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'failed')),
  attempts integer NOT NULL DEFAULT 0,
  last_error text,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz
);
CREATE INDEX notification_outbox_pending_idx ON notification_outbox (next_attempt_at) WHERE status = 'pending';
