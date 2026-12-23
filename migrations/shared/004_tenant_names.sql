-- What people call the organization, from its TenantCreated event: a share link shows it to someone who is not a member.
-- Null for a tenant registered before this column, by an event without a usable name, or by its suspension.
ALTER TABLE shared.tenant_registry
  ADD COLUMN name text,
  ADD CONSTRAINT tenant_registry_name_length CHECK (char_length(name) BETWEEN 1 AND 200);
