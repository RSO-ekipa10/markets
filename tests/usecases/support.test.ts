import { describe, expect, it } from "vitest";
import { beginOpening, closeMarket, completeOpening, newMarket } from "../../src/domain/market.js";
import { marketClosedEvent } from "../../src/domain/events.js";
import { DomainError } from "../../src/domain/errors.js";
import {
  InsufficientCredits,
  FundingRejected,
  TradingUnavailable,
  NotFound,
  TenantNotReady,
  TENANT_NOT_READY_RETRY_AFTER_SECONDS,
  Unavailable,
  Conflict,
  ValidationFailed,
  fromDomainError,
  guardDomain,
  invalidState,
} from "../../src/usecases/errors.js";
import {
  encodeCursor,
  decodeCursor,
  readPage,
  MAX_PAGE_SIZE,
  visibleStatuses,
  canSee,
  requireTenantAdmin,
  openingRetryDelayMs,
  OPENING_MAX_RETRY_DELAY_MS,
  fundingIdempotencyKey,
  eventContext,
  outboxMessage,
} from "../../src/usecases/support.js";

const NOW = new Date("2026-11-01T10:00:00.000Z");

describe("mapping domain errors", () => {
  it("makes a validation error that names the field and keeps the message", () => {
    const mapped = fromDomainError(new DomainError("invalid_question", "too short", "question"));

    expect(mapped).toBeInstanceOf(ValidationFailed);
    expect(mapped).toMatchObject({ kind: "validation", code: "validation_failed", fields: [{ field: "question", message: "too short" }] });
  });

  it("falls back to the field 'request' when the rule names none", () => {
    expect(fromDomainError(new DomainError("invalid_tenant_id", "bad"))).toMatchObject({ fields: [{ field: "request" }] });
  });

  it("treats a bad outcome as validation and an impossible transition as the invalid_state conflict", () => {
    expect(fromDomainError(new DomainError("invalid_outcome", "no", "outcome"))).toMatchObject({ kind: "validation", fields: [{ field: "outcome" }] });

    const conflict = fromDomainError(new DomainError("invalid_transition", "A market that is draft cannot become closed", "status"));
    expect(conflict).toBeInstanceOf(Conflict);
    expect(conflict).toMatchObject({ kind: "conflict", code: "invalid_state", message: "A market that is draft cannot become closed" });
    expect(invalidState("x")).toMatchObject({ kind: "conflict", code: "invalid_state" });
  });

  describe("guardDomain", () => {
    it("returns what the function returns", () => {
      expect(guardDomain(() => 7)).toBe(7);
    });

    it("converts a DomainError and lets any other error through", () => {
      const rule = () => {
        throw new DomainError("invalid_funding_amount", "no", "fundingAmount");
      };
      const bug = () => {
        throw new Error("bug");
      };

      expect(() => guardDomain(rule)).toThrow(ValidationFailed);
      expect(() => guardDomain(bug)).toThrow("bug");
    });
  });
});

describe("the errors the web layer maps", () => {
  it("NotFound is a plain 404 kind", () => {
    expect(new NotFound()).toMatchObject({ kind: "not_found", code: "not_found", name: "NotFound" });
  });

  it("TenantNotReady is unavailable, with a default Retry-After that can be overridden", () => {
    const notReady = new TenantNotReady();

    expect(notReady).toBeInstanceOf(Unavailable);
    expect(notReady).toMatchObject({ kind: "unavailable", code: "tenant_not_ready", retryAfterSeconds: TENANT_NOT_READY_RETRY_AFTER_SECONDS });
    expect(notReady.extensions).toEqual({});
    expect(new TenantNotReady(30).retryAfterSeconds).toBe(30);
  });

  it("a failed funding is a 409 for too few credits, a 502 with the upstream status, or a 503 with Retry-After", () => {
    expect(new InsufficientCredits()).toMatchObject({ kind: "conflict", code: "insufficient_credits" });
    expect(new FundingRejected(422)).toMatchObject({ kind: "bad_gateway", code: "funding_rejected", upstreamStatus: 422 });

    const noTrading = new TradingUnavailable(12);
    expect(noTrading).toBeInstanceOf(Unavailable);
    expect(noTrading).toMatchObject({ kind: "unavailable", code: "trading_unavailable", retryAfterSeconds: 12 });
  });
});

describe("who sees what", () => {
  it.each([
    ["trader", "open", true],
    ["trader", "closed", true],
    ["trader", "resolved", true],
    ["trader", "draft", false],
    ["trader", "opening", false],
    ["tenant-admin", "draft", true],
    ["tenant-admin", "opening", true],
  ] as const)("canSee(%s, %s) is %s", (role, status, expected) => {
    expect(canSee(role, status)).toBe(expected);
  });

  it("lists every status for an admin and the three public ones for a trader", () => {
    expect(visibleStatuses("tenant-admin", undefined)).toEqual(["draft", "opening", "open", "closed", "resolved"]);
    expect(visibleStatuses("trader", undefined)).toEqual(["open", "closed", "resolved"]);
  });

  it("narrows a list to the one status asked for, unless a trader asks for a hidden one", () => {
    expect(visibleStatuses("trader", "closed")).toEqual(["closed"]);
    expect(() => visibleStatuses("trader", "draft")).toThrow(/cannot list draft/);
  });

  it("lets only a tenant admin through requireTenantAdmin", () => {
    expect(() => requireTenantAdmin("tenant-admin")).not.toThrow();
    expect(() => requireTenantAdmin("trader")).toThrow(/tenant-admin/);
  });
});

describe("paging", () => {
  // Ids from ...05 down to ...01, the order a store returns them in.
  const allIds = [5, 4, 3, 2, 1].map((n) => `00000000-0000-7000-8000-00000000000${n}`);
  const rowsBefore = (limit: number, beforeId: string | null) => Promise.resolve(allIds.filter((id) => beforeId === null || id < beforeId).slice(0, limit));
  const page = (paging: { limit?: number; cursor?: string }) => readPage(paging, rowsBefore, (id) => id);

  it("walks through the ids newest first and ends on a null cursor", async () => {
    const first = await page({ limit: 2 });
    expect(first.items).toEqual(allIds.slice(0, 2));

    const second = await page({ limit: 2, cursor: first.nextCursor ?? undefined });
    expect(second.items).toEqual(allIds.slice(2, 4));

    await expect(page({ limit: 2, cursor: second.nextCursor ?? undefined })).resolves.toEqual({ items: allIds.slice(4), nextCursor: null });
  });

  it("returns the default page size when no limit is given", async () => {
    expect((await page({})).items).toHaveLength(5);
  });

  it.each([0, MAX_PAGE_SIZE + 1])("refuses a limit of %s", async (limit) => {
    await expect(page({ limit })).rejects.toThrow(ValidationFailed);
  });

  it.each([
    ["no base64url at all", "%%%"],
    ["a JSON array", Buffer.from("[1]").toString("base64url")],
    ["a key that is no id", Buffer.from('{"k":"not-an-id"}').toString("base64url")],
    ["an empty object", Buffer.from("{}").toString("base64url")],
  ])("refuses a crafted cursor: %s", (_what, cursor) => {
    expect(() => decodeCursor(cursor)).toThrow(ValidationFailed);
  });

  it("decodes a missing cursor to null and a valid one to the lower-case id", () => {
    expect(decodeCursor(undefined)).toBeNull();
    expect(decodeCursor(encodeCursor(allIds[0]!.toUpperCase()))).toBe(allIds[0]);
  });
});

describe("the opening saga's helpers", () => {
  it("waits 2 s after the first unknown outcome, doubles each time, and stops growing at five minutes", () => {
    expect([1, 2, 3, 4, 8, 9].map(openingRetryDelayMs)).toEqual([2000, 4000, 8000, 16_000, 256_000, OPENING_MAX_RETRY_DELAY_MS]);
  });

  it("treats zero attempts like one and survives an absurd count", () => {
    expect(openingRetryDelayMs(0)).toBe(2000);
    expect(openingRetryDelayMs(10_000)).toBe(OPENING_MAX_RETRY_DELAY_MS);
  });

  it("funds a market under its own id", () => {
    expect(fundingIdempotencyKey("m-1")).toBe("m-1");
  });
});

describe("events and the outbox", () => {
  it("takes the event id from the generator and the correlation and causation ids from the caller", () => {
    const context = eventContext({ ids: { newId: () => "event-1" } }, { correlationId: "c", causationId: "r" }, NOW);

    expect(context).toEqual({ eventId: "event-1", now: NOW, correlationId: "c", causationId: "r" });
  });

  it("wraps an event as an outbox message with its own id, the tenant's subject and the event as payload", () => {
    const draft = newMarket(
      { id: "m-1", tenantId: "t-1", question: "Will the bridge open?", closeTime: "2026-12-01T00:00:00Z", startingPrice: 0.5, fundingAmount: 200, createdBy: "a", now: NOW },
      { fundingMin: 100, fundingMax: 1000, minLeadMs: 0 },
    );
    const closed = closeMarket(completeOpening(beginOpening(draft, NOW), NOW), "a", NOW);
    const event = marketClosedEvent(closed, { eventId: "event-2", now: NOW, correlationId: "c", causationId: "r" });

    expect(outboxMessage("MarketClosed", event, "m-1", NOW)).toEqual({
      id: "event-2",
      aggregateId: "m-1",
      subject: "chance.markets.MarketClosed.t-1",
      type: "si.chance.markets.MarketClosed.v1",
      payload: event,
      createdAt: NOW,
    });
  });
});
