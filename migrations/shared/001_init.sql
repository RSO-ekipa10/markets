-- The schema every tenant shares: what belongs to no single tenant. The markets live in migrations/tenant, once per
-- tenant schema.
-- Ids are UUIDv7 made by the service and timestamps come from its clock. Checks repeat the rules of the code (DM-10).
-- Nothing points across databases (DM-02), and shared.schema_migrations is made by the migrator, not by this file.

CREATE SCHEMA IF NOT EXISTS shared;

-- Written in the transaction that creates a tenant's schema, so every registered tenant has one and the startup
-- migration can bring them all to the same version (DM-01).
CREATE TABLE shared.tenant_registry (
  tenant_id   uuid NOT NULL,
  schema_name text NOT NULL,
  created_at  timestamptz NOT NULL,
  PRIMARY KEY (tenant_id),
  CONSTRAINT tenant_registry_schema_key UNIQUE (schema_name),
  CONSTRAINT tenant_registry_schema_format CHECK (schema_name ~ '^tenant_[0-9a-f]{32}$'),
  -- The name is derived from the id and from nothing else.
  CONSTRAINT tenant_registry_schema_matches_id CHECK (schema_name = 'tenant_' || replace(tenant_id::text, '-', ''))
);

-- Outbox (REL-01): a row is written with the change it reports and published by the relay afterwards.
CREATE TABLE shared.outbox (
  id           uuid NOT NULL,
  aggregate_id text NOT NULL,
  subject      text NOT NULL, -- broker subject, e.g. chance.markets.MarketOpened.<tenantId>
  type         text NOT NULL,
  payload      jsonb NOT NULL, -- the complete CloudEvent
  created_at   timestamptz NOT NULL,
  published_at timestamptz,
  attempts     integer NOT NULL DEFAULT 0,
  last_error   text,
  PRIMARY KEY (id)
);

-- Only unsent rows are indexed: the relay's poll stays cheap however many sent rows are still kept.
CREATE INDEX outbox_unpublished_idx ON shared.outbox (created_at) WHERE published_at IS NULL;

-- Inbox (DM-06): a handled event's id is stored in the transaction that applies it, so a redelivery changes nothing.
-- Entries are per consumer, and old ones are purged.
CREATE TABLE shared.inbox (
  consumer     text NOT NULL,
  event_id     text NOT NULL,
  event_type   text NOT NULL,
  processed_at timestamptz NOT NULL,
  PRIMARY KEY (consumer, event_id),
  CONSTRAINT inbox_consumer_length CHECK (char_length(consumer) BETWEEN 1 AND 100),
  CONSTRAINT inbox_event_id_length CHECK (char_length(event_id) BETWEEN 1 AND 255)
);

CREATE INDEX inbox_processed_idx ON shared.inbox (processed_at);

-- A market that is "opening" until trading's funding answer is settled (DM-19). The row appears when the market leaves
-- draft and goes when the opening is settled. market_id has no foreign key: the market is in a tenant schema.
CREATE TABLE shared.pending_openings (
  tenant_id       uuid NOT NULL,
  market_id       uuid NOT NULL,
  correlation_id  text NOT NULL, -- of the request that began the opening; a retry's event repeats it
  causation_id    text NOT NULL, -- likewise
  attempts        integer NOT NULL DEFAULT 0, -- funding calls that ended without a known answer
  next_attempt_at timestamptz NOT NULL, -- due from then on; a claim leaves it alone, a reschedule moves it
  lease_until     timestamptz, -- one instance works on the row until then; null when none does
  last_error      text,
  created_at      timestamptz NOT NULL,
  updated_at      timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, market_id),
  FOREIGN KEY (tenant_id) REFERENCES shared.tenant_registry (tenant_id),
  CONSTRAINT pending_openings_correlation_id_length CHECK (char_length(correlation_id) BETWEEN 1 AND 255),
  CONSTRAINT pending_openings_causation_id_length CHECK (char_length(causation_id) BETWEEN 1 AND 255),
  CONSTRAINT pending_openings_attempts_positive CHECK (attempts >= 0)
);

CREATE INDEX pending_openings_due_idx ON shared.pending_openings (next_attempt_at);
