-- An ingest order for log entries. A batch sent without timestamps gives every entry the same
-- `ts`, so a timestamp alone cannot page through results or tail new entries without skipping
-- or repeating rows. (ts, seq) is a total order for paging; seq alone answers "what arrived
-- since I last looked", whatever timestamp the sender put on it.
--
-- A sequence default rather than an identity column, because it behaves the same on a plain
-- table and on a TimescaleDB hypertable. Existing rows are numbered once, in no particular order.
CREATE SEQUENCE log_entries_seq_seq;
ALTER TABLE log_entries ADD COLUMN seq bigint NOT NULL DEFAULT nextval('log_entries_seq_seq');
ALTER SEQUENCE log_entries_seq_seq OWNED BY log_entries.seq;

-- The live tail asks for an organization's entries with seq above the newest one it has.
CREATE INDEX log_entries_org_seq_idx ON log_entries (organization_id, seq);
