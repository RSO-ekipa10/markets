-- One person may make so many share links in 24 hours, whatever the market and the organization. To count them the service
-- names the person in the setting app.share_links_made_by and may then read, and only read, the links that person made.
-- An instance of the version before never sets it, and an unset or empty setting shows nothing.
CREATE POLICY share_links_by_maker ON shared.share_links FOR SELECT
  USING (created_by = NULLIF(current_setting('app.share_links_made_by', true), ''));

-- The count reads the newest links of the person and stops at the limit, however many there are in the table. Building the
-- index holds up new links for as long as one read of the table takes.
CREATE INDEX share_links_made_by_idx ON shared.share_links (created_by, created_at);
