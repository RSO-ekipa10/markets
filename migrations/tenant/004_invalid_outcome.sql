-- A market whose question cannot be answered is resolved as INVALID. Only the list of allowed values grows, so the rows
-- there are pass the new check, and the version before goes on writing YES and NO.
ALTER TABLE markets
  DROP CONSTRAINT markets_outcome_values,
  ADD CONSTRAINT markets_outcome_values CHECK (outcome IN ('YES', 'NO', 'INVALID'));
