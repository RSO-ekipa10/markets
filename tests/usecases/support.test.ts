import { describe, expect, it } from "vitest";
import { DomainError } from "../../src/domain/errors.js";
import { NotFound, TENANT_NOT_READY_RETRY_AFTER_SECONDS, TenantNotReady, Unavailable, ValidationFailed, fromDomainError, guardDomain } from "../../src/usecases/errors.js";
import { MAX_PAGE_SIZE, canSee, decodeCursor, encodeCursor, readPage, requireTenantAdmin, visibleStatuses } from "../../src/usecases/support.js";

const ids = Array.from({ length: 5 }, (_, index) => `00000000-0000-7000-8000-00000000000${5 - index}`);

describe("use-case errors", () => {
  it("turn a domain rule into a validation error that names the field", () => {
    expect(fromDomainError(new DomainError("invalid_question", "too short", "question"))).toMatchObject({
      kind: "validation",
      code: "validation_failed",
      fields: [{ field: "question", message: "too short" }],
    });
    expect(fromDomainError(new DomainError("invalid_tenant_id", "bad"))).toMatchObject({ fields: [{ field: "request" }] });
    expect(() => guardDomain(() => { throw new DomainError("invalid_funding_amount", "no", "fundingAmount"); })).toThrow(ValidationFailed);
    expect(() => guardDomain(() => { throw new Error("bug"); })).toThrow("bug");
    expect(guardDomain(() => 7)).toBe(7);
  });

  it("carry the kinds, codes and Retry-After values the web layer maps", () => {
    expect(new NotFound()).toMatchObject({ kind: "not_found", code: "not_found", name: "NotFound" });
    const notReady = new TenantNotReady();
    expect(notReady).toBeInstanceOf(Unavailable);
    expect(notReady).toMatchObject({ kind: "unavailable", code: "tenant_not_ready", retryAfterSeconds: TENANT_NOT_READY_RETRY_AFTER_SECONDS });
    expect(new TenantNotReady(30).retryAfterSeconds).toBe(30);
    expect(notReady.extensions).toEqual({});
  });
});

describe("visibility and roles", () => {
  it("shows traders open, closed and resolved markets only", () => {
    expect(canSee("trader", "open") && canSee("trader", "resolved")).toBe(true);
    expect(canSee("trader", "draft") || canSee("trader", "opening")).toBe(false);
    expect(canSee("tenant-admin", "draft")).toBe(true);
    expect(visibleStatuses("trader", undefined)).toEqual(["open", "closed", "resolved"]);
    expect(visibleStatuses("tenant-admin", undefined)).toEqual(["draft", "opening", "open", "closed", "resolved"]);
    expect(visibleStatuses("trader", "closed")).toEqual(["closed"]);
    expect(() => visibleStatuses("trader", "draft")).toThrow(/cannot list draft/);
    expect(() => requireTenantAdmin("trader")).toThrow(/tenant-admin/);
    expect(() => requireTenantAdmin("tenant-admin")).not.toThrow();
  });
});

describe("cursor pagination", () => {
  const fetchRows = (limit: number, beforeId: string | null) => Promise.resolve(ids.filter((id) => beforeId === null || id < beforeId).slice(0, limit));

  it("pages through ids newest first and ends with a null cursor", async () => {
    const first = await readPage({ limit: 2 }, fetchRows, (id) => id);
    expect(first.items).toEqual(ids.slice(0, 2));
    const second = await readPage({ limit: 2, cursor: first.nextCursor ?? undefined }, fetchRows, (id) => id);
    expect(second.items).toEqual(ids.slice(2, 4));
    const last = await readPage({ limit: 2, cursor: second.nextCursor ?? undefined }, fetchRows, (id) => id);
    expect(last).toEqual({ items: ids.slice(4), nextCursor: null });
    expect((await readPage({}, fetchRows, (id) => id)).items).toHaveLength(5);
  });

  it("refuses a bad limit or a crafted cursor with a validation error", async () => {
    await expect(readPage({ limit: 0 }, fetchRows, (id) => id)).rejects.toThrow(ValidationFailed);
    await expect(readPage({ limit: MAX_PAGE_SIZE + 1 }, fetchRows, (id) => id)).rejects.toThrow(ValidationFailed);
    for (const bad of ["%%%", Buffer.from("[1]").toString("base64url"), Buffer.from('{"k":"1; DROP"}').toString("base64url"), Buffer.from("{}").toString("base64url")]) {
      expect(() => decodeCursor(bad), bad).toThrow(ValidationFailed);
    }
    expect(decodeCursor(undefined)).toBeNull();
    expect(decodeCursor(encodeCursor(ids[0]!.toUpperCase()))).toBe(ids[0]);
  });
});
