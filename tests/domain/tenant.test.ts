import { describe, expect, it } from "vitest";
import { DomainError } from "../../src/domain/errors.js";
import {
  MAX_STATUS_VERSION,
  TENANT_CREATED_TYPE,
  TENANT_REACTIVATED_TYPE,
  TENANT_SCHEMA_PATTERN,
  TENANT_SUSPENDED_TYPE,
  isObject,
  isTenantId,
  parseTenantId,
  readTenantCreated,
  readTenantEvent,
  readTenantReactivated,
  readTenantSuspended,
  tenantSchemaIdentifier,
  tenantSchemaName,
} from "../../src/domain/tenant.js";

const UPPER_ID = "018F3C1E-7A00-7000-8000-0000000000AA";
const LOWER_ID = UPPER_ID.toLowerCase();

describe("tenant ids", () => {
  it("accepts a UUID in either letter case", () => {
    expect(isTenantId(UPPER_ID)).toBe(true);
    expect(isTenantId(LOWER_ID)).toBe(true);
  });

  it.each(["acme", "", "018f3c1e7a0070008000000000aa", `${UPPER_ID}x`, 42, null])("rejects %j", (value) => {
    expect(isTenantId(value)).toBe(false);
  });

  it("parses to lower case and names the field of a bad id", () => {
    expect(parseTenantId(UPPER_ID)).toBe(LOWER_ID);
    expect(() => parseTenantId("acme", "tenantid")).toThrow(DomainError);
    expect(() => parseTenantId("acme", "tenantid")).toThrow(expect.objectContaining({ code: "invalid_tenant_id", field: "tenantid" }));
  });
});

describe("schema names", () => {
  it("are tenant_ followed by the 32 hex digits of the id, as in the payments service", () => {
    expect(tenantSchemaName(UPPER_ID)).toBe("tenant_018f3c1e7a00700080000000000000aa");
    expect(tenantSchemaName(LOWER_ID)).toBe(tenantSchemaName(UPPER_ID));
    expect(TENANT_SCHEMA_PATTERN.test(tenantSchemaName(UPPER_ID))).toBe(true);
  });

  it("can be quoted for SQL", () => {
    expect(tenantSchemaIdentifier(UPPER_ID)).toBe(`"${tenantSchemaName(UPPER_ID)}"`);
  });

  it("are never made from something that is not a tenant id", () => {
    expect(() => tenantSchemaName('x"; other; --')).toThrow(DomainError);
    expect(() => tenantSchemaIdentifier("acme")).toThrow(DomainError);
  });
});

describe("isObject", () => {
  it.each([{}, { a: 1 }])("is true for the plain object %j", (value) => {
    expect(isObject(value)).toBe(true);
  });

  it.each([[[]], [null], ["x"], [3], [undefined]])("is false for %j", (value) => {
    expect(isObject(value)).toBe(false);
  });
});

describe("readTenantCreated", () => {
  const EVENT_ID = "018f3c1e-7a00-7000-8000-000000000e01";
  const OTHER_TENANT = "018f3c1e-7a00-7000-8000-0000000000bb";

  /** A well-formed event; a key set to undefined is removed, so the tests can take a field away. */
  function message(changes: Record<string, unknown> = {}): Record<string, unknown> {
    const event: Record<string, unknown> = {
      specversion: "1.0",
      id: EVENT_ID,
      type: TENANT_CREATED_TYPE,
      tenantid: UPPER_ID,
      correlationid: "corr-1",
      data: { tenantId: UPPER_ID, name: "Acme", slug: "acme", createdAt: "2026-11-01T10:00:00Z" },
      ...changes,
    };
    return Object.fromEntries(Object.entries(event).filter(([, value]) => value !== undefined));
  }
  const read = (changes: Record<string, unknown>) => readTenantCreated(message(changes));

  it("keeps the event id, the correlation id and the name, lower-cases the tenant, and drops every other field", () => {
    expect(readTenantCreated(message())).toEqual({
      kind: "tenant_created",
      notice: { eventId: EVENT_ID, eventType: TENANT_CREATED_TYPE, tenantId: LOWER_ID, correlationId: "corr-1", name: "Acme" },
    });
  });

  it.each([
    ["surrounded by spaces", "  Društvo Šah \n", "Društvo Šah"],
    ["of 200 characters, an emoji counting as one", "\u{1F600}".repeat(200), "\u{1F600}".repeat(200)],
    ["of 201 characters", "a".repeat(201), null],
    ["of spaces only", "   ", null],
    ["with a line break inside", "Acme\nInc", null],
    // PostgreSQL refuses both; the transaction would fail at every delivery and block the tenant for good.
    ["with a zero byte", "Ac\u0000me", null],
    ["with half of a surrogate pair", "Acme \ud83d", null],
    ["that is no text", 42, null],
    ["that is missing", undefined, null],
  ])("reads an event with a name %s, and keeps only a name that can be stored and shown", (_what, name, kept) => {
    expect(read({ data: { tenantId: LOWER_ID, name } })).toMatchObject({ kind: "tenant_created", notice: { name: kept } });
  });

  it.each([
    ["an empty data object", { data: {} }],
    ["no data", { data: undefined }],
    ["data that is text", { data: "text" }],
    ["a data.tenantId in lower case", { data: { tenantId: LOWER_ID } }],
  ])("reads an event with %s", (_what, changes) => {
    expect(read(changes)).toMatchObject({ kind: "tenant_created" });
  });

  it.each([
    ["is missing", undefined],
    ["is empty", ""],
    ["is no text", 7],
  ])("has no correlation id when the attribute %s", (_what, correlationid) => {
    expect(read({ correlationid })).toMatchObject({ kind: "tenant_created", notice: { correlationId: null } });
  });

  describe("skips a message that", () => {
    const notObject = "The message is not a JSON object";
    const badTenant = "The tenantid attribute is missing or not a UUID";
    const badId = "The event id is missing or not a UUID";
    const mismatch = "data.tenantId differs from the tenantid attribute";

    it.each([
      ["is an array", [1, 2], notObject, null],
      ["is null", null, notObject, null],
    ])("%s", (_what, body, reason, eventId) => {
      expect(readTenantCreated(body)).toEqual({ kind: "ignored", reason, eventId });
    });

    it.each([
      ["is no CloudEvent 1.0", { specversion: "0.3" }, "The message is not a CloudEvent 1.0", EVENT_ID],
      ["is of another type", { type: "si.chance.tenants.MemberJoined.v1" }, "Unknown event type si.chance.tenants.MemberJoined.v1", EVENT_ID],
      ["is of a newer version", { type: "si.chance.tenants.TenantCreated.v2" }, "Unknown event type si.chance.tenants.TenantCreated.v2", EVENT_ID],
      ["has no id", { id: undefined }, badId, null],
      ["has an id that is no UUID", { id: "evt-1" }, badId, null],
      ["has no tenantid", { tenantid: undefined }, badTenant, EVENT_ID],
      ["has a tenantid that is no UUID", { tenantid: "acme" }, badTenant, EVENT_ID],
      ["names another tenant in its data", { data: { tenantId: OTHER_TENANT } }, mismatch, EVENT_ID],
      ["has a data.tenantId that is no text", { data: { tenantId: 5 } }, mismatch, EVENT_ID],
    ])("%s", (_what, changes, reason, eventId) => {
      expect(read(changes)).toEqual({ kind: "ignored", reason, eventId });
    });
  });
});

describe("TenantSuspended and TenantReactivated", () => {
  const EVENT_ID = "018f3c1e-7a00-7000-8000-000000000e02";
  const OTHER_TENANT = "018f3c1e-7a00-7000-8000-0000000000bb";

  const suspendedData = { tenantId: UPPER_ID, reason: "spam", statusVersion: 1, suspendedAt: "2026-11-01T10:00:00Z" };
  const reactivatedData = { tenantId: UPPER_ID, statusVersion: 2, reactivatedAt: "2026-11-02T10:00:00Z" };

  /** A well-formed event of `type`; a key set to undefined is removed. */
  function message(type: string, data: unknown, changes: Record<string, unknown> = {}): Record<string, unknown> {
    const event: Record<string, unknown> = { specversion: "1.0", id: EVENT_ID, type, tenantid: UPPER_ID, correlationid: "corr-2", data, ...changes };
    return Object.fromEntries(Object.entries(event).filter(([, value]) => value !== undefined));
  }

  it("reads a suspension as the status suspended with its version, and lower-cases the tenant", () => {
    expect(readTenantSuspended(message(TENANT_SUSPENDED_TYPE, suspendedData))).toEqual({
      kind: "tenant_status",
      notice: { eventId: EVENT_ID, eventType: TENANT_SUSPENDED_TYPE, tenantId: LOWER_ID, correlationId: "corr-2", status: "suspended", statusVersion: 1 },
    });
  });

  it("reads a reactivation as the status active with its version", () => {
    expect(readTenantReactivated(message(TENANT_REACTIVATED_TYPE, reactivatedData))).toEqual({
      kind: "tenant_status",
      notice: { eventId: EVENT_ID, eventType: TENANT_REACTIVATED_TYPE, tenantId: LOWER_ID, correlationId: "corr-2", status: "active", statusVersion: 2 },
    });
  });

  it("reads the highest version the registry can hold", () => {
    const read = readTenantSuspended(message(TENANT_SUSPENDED_TYPE, { ...suspendedData, statusVersion: MAX_STATUS_VERSION }));
    expect(read).toMatchObject({ kind: "tenant_status", notice: { statusVersion: MAX_STATUS_VERSION } });
  });

  describe("skips a message that", () => {
    const noVersion = "data.statusVersion is missing or not a whole number above 0";

    it.each([
      ["is no CloudEvent 1.0", { specversion: "0.3" }, "The message is not a CloudEvent 1.0"],
      ["is of a newer version", { type: "si.chance.tenants.TenantSuspended.v2" }, "Unknown event type si.chance.tenants.TenantSuspended.v2"],
      ["is the other status event", { type: TENANT_REACTIVATED_TYPE }, `Unknown event type ${TENANT_REACTIVATED_TYPE}`],
      ["has an id that is no UUID", { id: "evt" }, "The event id is missing or not a UUID"],
      ["has a tenantid that is no UUID", { tenantid: "acme" }, "The tenantid attribute is missing or not a UUID"],
      ["names another tenant in its data", { data: { ...suspendedData, tenantId: OTHER_TENANT } }, "data.tenantId differs from the tenantid attribute"],
      ["has no data", { data: undefined }, noVersion],
      ["has a status version of 0", { data: { ...suspendedData, statusVersion: 0 } }, noVersion],
      ["has a negative status version", { data: { ...suspendedData, statusVersion: -3 } }, noVersion],
      ["has a status version that is not whole", { data: { ...suspendedData, statusVersion: 1.5 } }, noVersion],
      ["has a status version in text", { data: { ...suspendedData, statusVersion: "1" } }, noVersion],
      ["has a status version beyond the column", { data: { ...suspendedData, statusVersion: MAX_STATUS_VERSION + 1 } }, noVersion],
    ])("%s", (_what, changes, reason) => {
      const body = message(TENANT_SUSPENDED_TYPE, suspendedData, changes);
      expect(readTenantSuspended(body)).toMatchObject({ kind: "ignored", reason });
    });

    it("is not an object", () => {
      expect(readTenantReactivated([1])).toEqual({ kind: "ignored", reason: "The message is not a JSON object", eventId: null });
    });
  });

  describe("readTenantEvent", () => {
    it("sends each of the three types to its reader", () => {
      expect(readTenantEvent(message(TENANT_CREATED_TYPE, {}))).toMatchObject({ kind: "tenant_created" });
      expect(readTenantEvent(message(TENANT_SUSPENDED_TYPE, suspendedData))).toMatchObject({ kind: "tenant_status", notice: { status: "suspended" } });
      expect(readTenantEvent(message(TENANT_REACTIVATED_TYPE, reactivatedData))).toMatchObject({ kind: "tenant_status", notice: { status: "active" } });
    });

    it.each([
      ["another type", message("si.chance.tenants.MemberJoined.v1", {})],
      ["no type", message(TENANT_CREATED_TYPE, {}, { type: undefined })],
      ["no object", "text"],
    ])("skips %s", (_what, body) => {
      expect(readTenantEvent(body)).toMatchObject({ kind: "ignored" });
    });
  });
});
