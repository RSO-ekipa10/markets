-- The links of all tenants are in one table, so a query that forgets its tenant would reach everybody's. From here on the
-- database checks as well: a statement finds the rows that the settings of its transaction name, and no others.
--   app.tenant_id           the links of this tenant, to read and to write
--   app.share_token_hash    the one link with this token, to read
--   app.links_ended_before  the links of all tenants that ended before this moment, to delete
-- Without any of them it finds nothing and may write nothing. An unset setting is null, one that an earlier transaction of
-- the connection has set is '', and both compare as null.
--
-- FORCE, because the service's role owns the table and an owner is otherwise exempt. A superuser and a role with BYPASSRLS
-- always are. A later migration that changes rows here has to set app.tenant_id too, or it changes none.
--
-- An instance of the version before sets none of this. Until it is replaced it finds no link and can make none.
ALTER TABLE shared.share_links
  ENABLE ROW LEVEL SECURITY,
  FORCE ROW LEVEL SECURITY;

-- Also the check of what is written: no row can be put into another tenant or moved there.
CREATE POLICY share_links_of_tenant ON shared.share_links
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

CREATE POLICY share_links_by_token ON shared.share_links FOR SELECT
  USING (token_hash = NULLIF(current_setting('app.share_token_hash', true), ''));

-- Two, because a DELETE with a condition reads the rows first. Links that have not ended, and the addresses on them, stay
-- out of its sight.
CREATE POLICY share_links_ended_read ON shared.share_links FOR SELECT
  USING (LEAST(revoked_at, expires_at) < NULLIF(current_setting('app.links_ended_before', true), '')::timestamptz);
CREATE POLICY share_links_ended_delete ON shared.share_links FOR DELETE
  USING (LEAST(revoked_at, expires_at) < NULLIF(current_setting('app.links_ended_before', true), '')::timestamptz);
