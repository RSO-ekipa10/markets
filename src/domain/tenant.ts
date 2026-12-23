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
export const TENANT_SUSPENDED_TYPE = "si.chance.tenants.TenantSuspended.v1";
export const TENANT_REACTIVATED_TYPE = "si.chance.tenants.TenantReactivated.v1";

/** Whether the tenant's organization may change its markets. A suspended one is frozen; reads keep working. */
export type TenantStatus = "active" | "suspended";

/** What the registry holds of a tenant that no event has changed yet: active, at version 0 (DM-04). */
export const INITIAL_STATUS_VERSION = 0;

/** The registry keeps the version in an integer column. */
export const MAX_STATUS_VERSION = 2_147_483_647;

/** The fields every event of the tenants stream is read for. */
interface TenantNoticeBase {
  /** The CloudEvent id, which the inbox deduplicates on. */
  eventId: string; eventType: string;
  /** The "tenantid" extension attribute, in lower case. */
  tenantId: string;
  /** The "correlationid" extension attribute; null if the event has none. */
  correlationId: string | null;
}

/** What markets keeps of a TenantCreated event; all other fields are ignored. */
export interface TenantCreatedNotice extends TenantNoticeBase {
  /** `data.name`: what people call the organization. A share link shows it to someone who is not a member yet. */
  name: string | null;
}

/** What markets keeps of a TenantSuspended or TenantReactivated event. */
export interface TenantStatusNotice extends TenantNoticeBase {
  /** The status the event moves the tenant to. */
  status: TenantStatus;
  /** Counts the tenant's status changes; an event applies only when this is above the version the registry holds. */
  statusVersion: number;
}

/** What one message of the tenants stream amounts to: an event to act on, or one to skip, with the reason why. */
export type ConsumedEvent =
  | { kind: "tenant_created"; notice: TenantCreatedNotice }
  | { kind: "tenant_status"; notice: TenantStatusNotice }
  | { kind: "ignored"; reason: string; eventId: string | null };

export const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** `data.tenantId` is optional, but when it is there it may only repeat the attribute (compared case-insensitively). */
function dataContradicts(data: unknown, tenantId: string): boolean {
  const repeated = isObject(data) ? data["tenantId"] : undefined;
  return repeated !== undefined && (typeof repeated !== "string" || repeated.toLowerCase() !== tenantId);
}

type Envelope = { eventId: string; tenantId: string; correlationId: string | null; data: unknown };

/**
 * The part every event of the tenants stream shares. Unknown fields are ignored, and an event of a newer version carries
 * another type, so it is skipped as unknown. The tenant is the `tenantid` attribute; `data.tenantId` can only repeat it.
 */
function readEnvelope(body: unknown, expectedType: string): Envelope | Extract<ConsumedEvent, { kind: "ignored" }> {
  if (!isObject(body)) return { kind: "ignored", reason: "The message is not a JSON object", eventId: null };

  const id = body["id"];
  const eventId = isTenantId(id) ? id : null;
  const ignore = (reason: string) => ({ kind: "ignored" as const, reason, eventId });

  const { specversion, type, tenantid, data, correlationid } = body;
  if (specversion !== "1.0") return ignore("The message is not a CloudEvent 1.0");
  if (type !== expectedType) return ignore(`Unknown event type ${String(type)}`);
  if (eventId === null) return ignore("The event id is missing or not a UUID");
  if (!isTenantId(tenantid)) return ignore("The tenantid attribute is missing or not a UUID");

  const tenantId = tenantid.toLowerCase();
  if (dataContradicts(data, tenantId)) return ignore("data.tenantId differs from the tenantid attribute");

  const correlationId = typeof correlationid === "string" && correlationid.length > 0 ? correlationid : null;
  return { eventId, tenantId, correlationId, data };
}

const isIgnored = (read: Envelope | Extract<ConsumedEvent, { kind: "ignored" }>): read is Extract<ConsumedEvent, { kind: "ignored" }> => "kind" in read;

/** The registry's column takes as many characters. The tenants service allows fewer. */
export const TENANT_NAME_MAX_LENGTH = 200;

/** A control character or an unpaired surrogate, which PostgreSQL would refuse; the event would then come back for ever. */
const NOT_PLAIN_TEXT = /[\p{Cc}\p{Cs}]/u;

/** The name of the organization, or null for one that cannot be shown: a tenant without a name is still a tenant. */
function nameOf(data: unknown): string | null {
  const raw = isObject(data) ? data["name"] : undefined;
  const name = typeof raw === "string" ? raw.trim() : "";
  const length = Array.from(name).length;
  return length >= 1 && length <= TENANT_NAME_MAX_LENGTH && !NOT_PLAIN_TEXT.test(name) ? name : null;
}

/** Reads a TenantCreated message. */
export function readTenantCreated(body: unknown): ConsumedEvent {
  const read = readEnvelope(body, TENANT_CREATED_TYPE);
  if (isIgnored(read)) return read;
  const { eventId, tenantId, correlationId, data } = read;
  return { kind: "tenant_created", notice: { eventId, eventType: TENANT_CREATED_TYPE, tenantId, correlationId, name: nameOf(data) } };
}

/** The status version of a status event: a whole number from 1 up to what the registry's column holds. */
function statusVersionOf(data: unknown): number | null {
  const version = isObject(data) ? data["statusVersion"] : undefined;
  return typeof version === "number" && Number.isInteger(version) && version > INITIAL_STATUS_VERSION && version <= MAX_STATUS_VERSION ? version : null;
}

function readStatusEvent(body: unknown, type: string, status: TenantStatus): ConsumedEvent {
  const read = readEnvelope(body, type);
  if (isIgnored(read)) return read;
  const { eventId, tenantId, correlationId, data } = read;
  const statusVersion = statusVersionOf(data);
  if (statusVersion === null) return { kind: "ignored", reason: "data.statusVersion is missing or not a whole number above 0", eventId };
  return { kind: "tenant_status", notice: { eventId, eventType: type, tenantId, correlationId, status, statusVersion } };
}

export const readTenantSuspended = (body: unknown): ConsumedEvent => readStatusEvent(body, TENANT_SUSPENDED_TYPE, "suspended");

export const readTenantReactivated = (body: unknown): ConsumedEvent => readStatusEvent(body, TENANT_REACTIVATED_TYPE, "active");

/** Reads a message of the tenants stream by its type; any type but the three above is skipped as unknown. */
export function readTenantEvent(body: unknown): ConsumedEvent {
  const type = isObject(body) ? body["type"] : undefined;
  if (type === TENANT_SUSPENDED_TYPE) return readTenantSuspended(body);
  if (type === TENANT_REACTIVATED_TYPE) return readTenantReactivated(body);
  return readTenantCreated(body);
}
