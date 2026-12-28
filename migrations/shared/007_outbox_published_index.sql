-- The hourly delete of published events asks for the oldest ones. Without an index it reads the whole table, which holds
-- every event of a month, and past the statement limit of 5 seconds it would never delete anything again.
--
-- Building it holds up writes to the outbox for as long as one read of the table takes. Rows an earlier version writes
-- while an update runs both are in the index like any other.
CREATE INDEX outbox_published_idx ON shared.outbox (published_at) WHERE published_at IS NOT NULL;
