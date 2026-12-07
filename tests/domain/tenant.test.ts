import { describe, expect, it } from "vitest";
import { DomainError } from "../../src/domain/errors.js";
import {
  TENANT_CREATED_TYPE,
  TENANT_SCHEMA_PATTERN,
  isObject,
  isTenantId,
  parseTenantId,
  readTenantCreated,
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

  it("keeps the event id and the correlation id, lower-cases the tenant, and drops every other field", () => {
    expect(readTenantCreated(message())).toEqual({
      kind: "tenant_created",
      notice: { eventId: EVENT_ID, eventType: TENANT_CREATED_TYPE, tenantId: LOWER_ID, correlationId: "corr-1" },
    });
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
