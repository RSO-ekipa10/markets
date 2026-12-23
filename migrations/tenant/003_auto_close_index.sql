-- Every instance asks every tenant schema, every few seconds, for an open market whose close time has come. The index
-- holds the open markets only, so the question is one probe however many closed and resolved ones a tenant has, and
-- the claim reads them in the order they fell due.
CREATE INDEX markets_open_close_time_idx ON markets (close_time, id) WHERE status = 'open';
