-- Monitors shown on the organization's public status page.
ALTER TABLE monitors ADD COLUMN is_public boolean NOT NULL DEFAULT false;
