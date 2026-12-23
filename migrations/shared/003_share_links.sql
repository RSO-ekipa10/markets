-- Share links of all tenants. Someone who opens a link brings its token and nothing else, so the link has to be found
-- before the tenant is known; a table per tenant schema could not do that. Every other statement names the tenant.
CREATE TABLE shared.share_links (
  id         uuid NOT NULL,
  tenant_id  uuid NOT NULL,
  market_id  uuid NOT NULL, -- no foreign key, as in pending_openings: the market is in a tenant schema
  token_hash text NOT NULL, -- SHA-256 in hex; the token itself is shown once and stored nowhere
  type       text NOT NULL,
  emails     text[] NOT NULL DEFAULT '{}', -- lower case; only a link of type profiles has any
  created_by text NOT NULL,
  created_at timestamptz NOT NULL,
  expires_at timestamptz, -- null: never
  revoked_at timestamptz,
  PRIMARY KEY (id),
  FOREIGN KEY (tenant_id) REFERENCES shared.tenant_registry (tenant_id),
  CONSTRAINT share_links_token_hash_key UNIQUE (token_hash),
  CONSTRAINT share_links_token_hash_format CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT share_links_type_values CHECK (type IN ('members', 'profiles', 'everyone')),
  -- A list on another type would look like a restriction and be none.
  CONSTRAINT share_links_emails_match_type CHECK (CASE WHEN type = 'profiles' THEN cardinality(emails) BETWEEN 1 AND 50 ELSE cardinality(emails) = 0 END),
  CONSTRAINT share_links_emails_lower_case CHECK (array_to_string(emails, ' ') !~ '[A-Z]'),
  CONSTRAINT share_links_created_by_length CHECK (char_length(created_by) BETWEEN 1 AND 255),
  CONSTRAINT share_links_expires_later CHECK (expires_at > created_at)
);

-- The links of one market, newest first.
CREATE INDEX share_links_market_idx ON shared.share_links (tenant_id, market_id, id DESC);

-- When a link ended, for the hourly delete of the old ones. Links that never end stay in the table for good, so it grows
-- and the delete should not have to read all of it.
CREATE INDEX share_links_ended_idx ON shared.share_links (LEAST(revoked_at, expires_at));
