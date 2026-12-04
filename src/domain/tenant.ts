import { DomainError } from "./errors.js";

// Tenants as markets sees them: an id from the token or from a TenantCreated event, and the name of the schema that
// keeps the tenant's data apart from every other tenant's (DM-01: one schema per tenant).

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** What tenantSchemaName produces. */
export const TENANT_SCHEMA_PATTERN = /^tenant_[0-9a-f]{32}$/;

export function isTenantId(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

/** The tenant id in lower case, or a DomainError that names the field. */
export function parseTenantId(value: unknown, field = "tenantId"): string {
  if (!isTenantId(value)) throw new DomainError("invalid_tenant_id", `${field} must be a UUID`, field);
  return value.toLowerCase();
}

/** "tenant_" and the 32 hex digits of the id: the one place that turns a tenant id into a schema name. */
export function tenantSchemaName(tenantId: string): string {
  return `tenant_${parseTenantId(tenantId).replaceAll("-", "")}`;
}

/** The schema name in double quotes, for a place that needs it quoted. Safe there: only "tenant_" and hex digits, never request input. */
export function tenantSchemaIdentifier(tenantId: string): string {
  return `"${tenantSchemaName(tenantId)}"`;
}

/** What markets takes from a TenantCreated event; every other field is ignored. */
export interface TenantCreatedNotice {
  /** The CloudEvent id: the deduplication key of the inbox. */
  eventId: string;
  eventType: string;
  /** From the "tenantid" extension attribute, in lower case. */
  tenantId: string;
  /** From the "correlationid" extension attribute; null when the event has none. */
  correlationId: string | null;
}
