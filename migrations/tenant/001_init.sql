-- The tables of one tenant. The migrator runs this file once per tenant schema with that schema as the whole search
-- path, so nothing is qualified. A schema holds no other tenant's rows: a forgotten tenant filter cannot leak (DM-01).
-- Lengths count code points, as the domain does. Funding is a whole number of credits.

CREATE TABLE markets (
  id             uuid NOT NULL,
  tenant_id      uuid NOT NULL,
  question       text NOT NULL,
  description    text NOT NULL DEFAULT '',
  close_time     timestamptz NOT NULL,
  starting_price numeric(3, 2) NOT NULL, -- YES price at the opening; NO starts at 1 - starting_price
  funding_amount integer NOT NULL,
  status         text NOT NULL DEFAULT 'draft',
  outcome        text,
  version        integer NOT NULL DEFAULT 1, -- +1 per status change (DM-04); a consumer applies an event only if newer
  created_by     text NOT NULL,
  created_at     timestamptz NOT NULL,
  updated_at     timestamptz NOT NULL,
  opened_at      timestamptz,
  closed_at      timestamptz,
  closed_by      text,
  resolved_at    timestamptz,
  resolved_by    text,
  PRIMARY KEY (id),
  CONSTRAINT markets_question_length CHECK (char_length(question) BETWEEN 10 AND 200),
  CONSTRAINT markets_description_length CHECK (char_length(description) <= 2000),
  CONSTRAINT markets_starting_price_range CHECK (starting_price BETWEEN 0.01 AND 0.99),
  CONSTRAINT markets_funding_amount_positive CHECK (funding_amount > 0),
  CONSTRAINT markets_status_values CHECK (status IN ('draft', 'opening', 'open', 'closed', 'resolved')),
  CONSTRAINT markets_outcome_values CHECK (outcome IN ('YES', 'NO')),
  CONSTRAINT markets_version_positive CHECK (version >= 1),
  CONSTRAINT markets_created_by_length CHECK (char_length(created_by) BETWEEN 1 AND 255),
  -- An outcome exists exactly for resolved markets.
  CONSTRAINT markets_outcome_iff_resolved CHECK ((outcome IS NOT NULL) = (status = 'resolved'))
);

-- Listing by status, newest first: UUIDv7 ids grow with time.
CREATE INDEX markets_status_id_idx ON markets (status, id DESC);
