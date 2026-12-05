-- HTTPS certificate expiry per monitor, and alerts about it.
--
-- The worker reads the certificate of an https:// monitor at most every few hours (cert_checked_at)
-- and keeps its expiry (cert_expires_at). An alert is sent when it comes within the warning window
-- and again in its last days; cert_alerted_expiry and cert_alerted_level record which certificate
-- and which stage was last alerted, so each stage goes out once per certificate and a renewed one
-- starts over.
ALTER TABLE monitors
  ADD COLUMN cert_expires_at timestamptz,
  ADD COLUMN cert_checked_at timestamptz,
  ADD COLUMN cert_alerted_expiry timestamptz,
  ADD COLUMN cert_alerted_level integer;

-- A certificate alert is about a monitor, not an incident: the site is still up. Outbox rows now
-- point at one or the other, depending on their kind.
ALTER TABLE notification_outbox
  ALTER COLUMN incident_id DROP NOT NULL,
  ADD COLUMN monitor_id uuid REFERENCES monitors(id) ON DELETE CASCADE,
  DROP CONSTRAINT notification_outbox_kind_check,
  ADD CONSTRAINT notification_outbox_kind_check CHECK (kind IN ('opened', 'reminder', 'resolved', 'cert_expiring')),
  ADD CONSTRAINT notification_outbox_subject_check CHECK (
    CASE WHEN kind = 'cert_expiring' THEN monitor_id IS NOT NULL ELSE incident_id IS NOT NULL END);
