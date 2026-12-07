import { DomainError } from "./errors.js";

// Tenants as markets sees them: an id taken from a token or a TenantCreated event, and the name of the schema that
// keeps the tenant's rows apart from every other tenant's (DM-01: one schema per tenant).

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Exactly what tenantSchemaName produces. */
export const TENANT_SCHEMA_PATTERN = /^tenant_[0-9a-f]{32}$/;

export const isTenantId = (value: unknown): value is string => typeof value === "string" && UUID_PATTERN.test(value);

/** The tenant id in lower case, or a DomainError that names the field. */
export function parseTenantId(value: unknown, field = "tenantId"): string {
  if (isTenantId(value)) return value.toLowerCase();
  throw new DomainError("invalid_tenant_id", `${field} must be a UUID`, field);
}

/** "tenant_" plus the id's 32 hex digits. The only place that turns a tenant id into a schema name. */
export function tenantSchemaName(tenantId: string): string {
  const digits = parseTenantId(tenantId).replaceAll("-", "");
  return `tenant_${digits}`;
}

/** The schema name in double quotes. Safe in SQL text because it is "tenant_" and hex digits, never request input. */
export const tenantSchemaIdentifier = (tenantId: string): string => `"${tenantSchemaName(tenantId)}"`;

export const TENANT_CREATED_TYPE = "si.chance.tenants.TenantCreated.v1";

/** What markets keeps of a TenantCreated event; all other fields are ignored. */
export interface TenantCreatedNotice {
  /** The CloudEvent id, which the inbox deduplicates on. */
  eventId: string; eventType: string;
  /** The "tenantid" extension attribute, in lower case. */
  tenantId: string;
  /** The "correlationid" extension attribute; null if the event has none. */
  correlationId: string | null;
}

/** What one message of the tenants stream amounts to: an event to act on, or one to skip, with the reason why. */
export type ConsumedEvent =
  | { kind: "tenant_created"; notice: TenantCreatedNotice }
  | { kind: "ignored"; reason: string; eventId: string | null };

export const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** `data.tenantId` is optional, but when it is there it may only repeat the attribute (compared case-insensitively). */
function dataContradicts(data: unknown, tenantId: string): boolean {
  const repeated = isObject(data) ? data["tenantId"] : undefined;
  return repeated !== undefined && (typeof repeated !== "string" || repeated.toLowerCase() !== tenantId);
}

/**
 * Reads a parsed message of the tenants stream. Unknown fields are ignored, and an event of a newer version carries
 * another type, so it is skipped as unknown. The tenant is the `tenantid` attribute; `data.tenantId` can only repeat it.
 */
export function readTenantCreated(body: unknown): ConsumedEvent {
  if (!isObject(body)) return { kind: "ignored", reason: "The message is not a JSON object", eventId: null };

  const id = body["id"];
  const eventId = isTenantId(id) ? id : null;
  const ignore = (reason: string): ConsumedEvent => ({ kind: "ignored", reason, eventId });

  const { specversion, type, tenantid, data, correlationid } = body;
  if (specversion !== "1.0") return ignore("The message is not a CloudEvent 1.0");
  if (type !== TENANT_CREATED_TYPE) return ignore(`Unknown event type ${String(type)}`);
  if (eventId === null) return ignore("The event id is missing or not a UUID");
  if (!isTenantId(tenantid)) return ignore("The tenantid attribute is missing or not a UUID");

  const tenantId = tenantid.toLowerCase();
  if (dataContradicts(data, tenantId)) return ignore("data.tenantId differs from the tenantid attribute");

  const correlationId = typeof correlationid === "string" && correlationid.length > 0 ? correlationid : null;
  return { kind: "tenant_created", notice: { eventId, eventType: TENANT_CREATED_TYPE, tenantId, correlationId } };
}
