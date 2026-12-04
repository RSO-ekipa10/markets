import { describe, expect, it } from "vitest";
import { DomainError } from "../../src/domain/errors.js";
import { TENANT_SCHEMA_PATTERN, isTenantId, parseTenantId, tenantSchemaIdentifier, tenantSchemaName } from "../../src/domain/tenant.js";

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
    // Request input can never reach SQL text through it.
    expect(() => tenantSchemaName('x"; DROP SCHEMA shared; --')).toThrow(DomainError);
  });
});
