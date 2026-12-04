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

export const TENANT_CREATED_TYPE = "si.chance.tenants.TenantCreated.v1";

/** What one message of the tenants stream comes to: an event markets acts on, or one it skips, with the reason. */
export type ConsumedEvent =
  | { kind: "tenant_created"; notice: TenantCreatedNotice }
  | { kind: "ignored"; reason: string; eventId: string | null };

export const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Reads a parsed message of the tenants stream. Fields it does not know are ignored, and an event of a newer version
 * has another type and is skipped as unknown. The tenant is the `tenantid` attribute; `data.tenantId` may only repeat it.
 */
export function readTenantCreated(body: unknown): ConsumedEvent {
  const rawId = isObject(body) ? body["id"] : undefined;
  const eventId = isTenantId(rawId) ? rawId : null;
  const skip = (reason: string): ConsumedEvent => ({ kind: "ignored", reason, eventId });

  if (!isObject(body)) return skip("The message is not a JSON object");
  if (body["specversion"] !== "1.0") return skip("The message is not a CloudEvent 1.0");
  if (body["type"] !== TENANT_CREATED_TYPE) return skip(`Unknown event type ${String(body["type"])}`);
  if (eventId === null) return skip("The event id is missing or not a UUID");

  const tenantAttribute = body["tenantid"];
  if (!isTenantId(tenantAttribute)) return skip("The tenantid attribute is missing or not a UUID");
  const tenantId = tenantAttribute.toLowerCase();

  const data = body["data"];
  const repeated = isObject(data) ? data["tenantId"] : undefined;
  if (repeated !== undefined && (typeof repeated !== "string" || repeated.toLowerCase() !== tenantId)) {
    return skip("data.tenantId differs from the tenantid attribute");
  }

  const correlation = body["correlationid"];
  const correlationId = typeof correlation === "string" && correlation !== "" ? correlation : null;
  return { kind: "tenant_created", notice: { eventId, eventType: TENANT_CREATED_TYPE, tenantId, correlationId } };
}
