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

const tenantId = "018F3C1E-7A00-7000-8000-0000000000AA";

describe("tenant ids and schema names", () => {
  it("accepts UUIDs only and returns them in lower case", () => {
    expect(isTenantId(tenantId)).toBe(true);
    expect(parseTenantId(tenantId)).toBe("018f3c1e-7a00-7000-8000-0000000000aa");
    for (const bad of ["acme", "", "018f3c1e7a0070008000000000aa", `${tenantId}x`, 42, null]) {
      expect(isTenantId(bad), String(bad)).toBe(false);
    }
    expect(() => parseTenantId("acme", "tenantid")).toThrow(DomainError);
  });

  it("maps a tenant id to tenant_ and its 32 hex digits, as the payments service does", () => {
    expect(tenantSchemaName(tenantId)).toBe("tenant_018f3c1e7a00700080000000000000aa");
    expect(tenantSchemaName("018f3c1e-7a00-7000-8000-0000000000aa")).toBe(tenantSchemaName(tenantId));
    expect(TENANT_SCHEMA_PATTERN.test(tenantSchemaName(tenantId))).toBe(true);
    expect(tenantSchemaIdentifier(tenantId)).toBe(`"${tenantSchemaName(tenantId)}"`);
    // Request input can never become part of a name through it.
    expect(() => tenantSchemaName('x"; other; --')).toThrow(DomainError);
  });
});

describe("readTenantCreated", () => {
  const EVENT_ID = "018f3c1e-7a00-7000-8000-000000000e01";
  const created = (changes: Record<string, unknown> = {}): Record<string, unknown> => {
    const body: Record<string, unknown> = {
      specversion: "1.0",
      id: EVENT_ID,
      type: TENANT_CREATED_TYPE,
      tenantid: tenantId,
      correlationid: "corr-1",
      data: { tenantId, name: "Acme", slug: "acme", createdAt: "2026-11-01T10:00:00Z" },
      ...changes,
    };
    for (const [key, value] of Object.entries(changes)) if (value === undefined) delete body[key];
    return body;
  };
  const skipped = (changes: Record<string, unknown>) => readTenantCreated(created(changes));

  it("takes the ids from the event, the tenant in lower case, and ignores every other field", () => {
    expect(readTenantCreated(created())).toEqual({
      kind: "tenant_created",
      notice: { eventId: EVENT_ID, eventType: TENANT_CREATED_TYPE, tenantId: tenantId.toLowerCase(), correlationId: "corr-1" },
    });
  });

  it("does not need data to repeat the tenant, and has no correlation id when the event has none or an empty one", () => {
    for (const changes of [{ data: {} }, { data: undefined }, { data: "text" }]) {
      expect(skipped(changes), JSON.stringify(changes)).toMatchObject({ kind: "tenant_created" });
    }
    for (const correlationid of [undefined, "", 7]) {
      expect(skipped({ correlationid })).toMatchObject({ notice: { correlationId: null } });
    }
  });

  it("accepts data.tenantId in another letter case", () => {
    expect(skipped({ data: { tenantId: tenantId.toLowerCase() } })).toMatchObject({ kind: "tenant_created" });
  });

  it.each([
    ["is no object", [1, 2], "The message is not a JSON object", null],
    ["is null", null, "The message is not a JSON object", null],
    ["is no CloudEvent 1.0", created({ specversion: "0.3" }), "The message is not a CloudEvent 1.0", EVENT_ID],
    ["is of another type", created({ type: "si.chance.tenants.MemberJoined.v1" }), "Unknown event type si.chance.tenants.MemberJoined.v1", EVENT_ID],
    ["is of a newer version", created({ type: "si.chance.tenants.TenantCreated.v2" }), "Unknown event type si.chance.tenants.TenantCreated.v2", EVENT_ID],
    ["has no id", created({ id: undefined }), "The event id is missing or not a UUID", null],
    ["has an id that is no UUID", created({ id: "evt-1" }), "The event id is missing or not a UUID", null],
    ["has no tenantid", created({ tenantid: undefined }), "The tenantid attribute is missing or not a UUID", EVENT_ID],
    ["has a tenantid that is no UUID", created({ tenantid: "acme" }), "The tenantid attribute is missing or not a UUID", EVENT_ID],
    ["names another tenant in its data", created({ data: { tenantId: "018f3c1e-7a00-7000-8000-0000000000bb" } }), "data.tenantId differs from the tenantid attribute", EVENT_ID],
    ["has a data.tenantId that is no text", created({ data: { tenantId: 5 } }), "data.tenantId differs from the tenantid attribute", EVENT_ID],
  ])("skips a message that %s", (_what, body, reason, eventId) => {
    expect(readTenantCreated(body)).toEqual({ kind: "ignored", reason, eventId });
  });

  it("tells objects from arrays, null and text", () => {
    expect([{}, { a: 1 }].every(isObject)).toBe(true);
    expect([[], null, "x", 3, undefined].some(isObject)).toBe(false);
  });
});
