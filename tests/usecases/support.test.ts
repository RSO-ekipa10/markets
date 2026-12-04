import { describe, expect, it } from "vitest";
import { DomainError } from "../../src/domain/errors.js";
import {
  Conflict,
  FundingRejected,
  InsufficientCredits,
  NotFound,
  TENANT_NOT_READY_RETRY_AFTER_SECONDS,
  TenantNotReady,
  TradingUnavailable,
  Unavailable,
  ValidationFailed,
  fromDomainError,
  guardDomain,
  invalidState,
} from "../../src/usecases/errors.js";
import {
  MAX_PAGE_SIZE,
  OPENING_MAX_RETRY_DELAY_MS,
  canSee,
  decodeCursor,
  encodeCursor,
  eventContext,
  fundingIdempotencyKey,
  openingRetryDelayMs,
  outboxMessage,
  readPage,
  requireTenantAdmin,
  visibleStatuses,
} from "../../src/usecases/support.js";
import { marketClosedEvent } from "../../src/domain/events.js";
import { beginOpening, closeMarket, completeOpening, newMarket } from "../../src/domain/market.js";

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

  it("turn a bad outcome into a validation error and an invalid transition into a conflict", () => {
    expect(fromDomainError(new DomainError("invalid_outcome", "no", "outcome"))).toMatchObject({ kind: "validation", fields: [{ field: "outcome" }] });
    const conflict = fromDomainError(new DomainError("invalid_transition", "A market that is draft cannot become closed", "status"));
    expect(conflict).toBeInstanceOf(Conflict);
    expect(conflict).toMatchObject({ kind: "conflict", code: "invalid_state", message: "A market that is draft cannot become closed" });
    expect(invalidState("x")).toMatchObject({ kind: "conflict", code: "invalid_state" });
  });

  it("describe a funding that failed: 409, 502 with the upstream status, and 503 with Retry-After", () => {
    expect(new InsufficientCredits()).toMatchObject({ kind: "conflict", code: "insufficient_credits" });
    expect(new FundingRejected(422)).toMatchObject({ kind: "bad_gateway", code: "funding_rejected", upstreamStatus: 422 });
    const unavailable = new TradingUnavailable(12);
    expect(unavailable).toBeInstanceOf(Unavailable);
    expect(unavailable).toMatchObject({ kind: "unavailable", code: "trading_unavailable", retryAfterSeconds: 12 });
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
    for (const bad of ["%%%", Buffer.from("[1]").toString("base64url"), Buffer.from('{"k":"not-an-id"}').toString("base64url"), Buffer.from("{}").toString("base64url")]) {
      expect(() => decodeCursor(bad), bad).toThrow(ValidationFailed);
    }
    expect(decodeCursor(undefined)).toBeNull();
    expect(decodeCursor(encodeCursor(ids[0]!.toUpperCase()))).toBe(ids[0]);
  });
});

describe("the opening saga's helpers", () => {
  it("waits 2 s, then doubles, up to five minutes, and never gives up", () => {
    expect([1, 2, 3, 4, 8, 9].map(openingRetryDelayMs)).toEqual([2000, 4000, 8000, 16_000, 256_000, OPENING_MAX_RETRY_DELAY_MS]);
    expect(openingRetryDelayMs(0)).toBe(2000);
    expect(openingRetryDelayMs(10_000)).toBe(OPENING_MAX_RETRY_DELAY_MS);
  });

  it("uses the market id as the idempotency key", () => {
    expect(fundingIdempotencyKey("m-1")).toBe("m-1");
  });
});

describe("events for the outbox", () => {
  it("take their id from the generator and their ids of origin from the caller", () => {
    const now = new Date("2026-11-01T10:00:00.000Z");
    const ctx = eventContext({ ids: { newId: () => "event-1" } }, { correlationId: "c", causationId: "r" }, now);
    expect(ctx).toEqual({ eventId: "event-1", now, correlationId: "c", causationId: "r" });
  });

  it("become an outbox message that uses the event id, the tenant's subject and the whole event as payload", () => {
    const now = new Date("2026-11-01T10:00:00.000Z");
    const draft = newMarket(
      { id: "m-1", tenantId: "t-1", question: "Will the bridge open?", closeTime: "2026-12-01T00:00:00Z", startingPrice: 0.5, fundingAmount: 200, createdBy: "a", now },
      { fundingMin: 100, fundingMax: 1000, minLeadMs: 0 },
    );
    const closed = closeMarket(completeOpening(beginOpening(draft, now), now), "a", now);
    const event = marketClosedEvent(closed, { eventId: "event-2", now, correlationId: "c", causationId: "r" });
    expect(outboxMessage("MarketClosed", event, "m-1", now)).toEqual({
      id: "event-2",
      aggregateId: "m-1",
      subject: "chance.markets.MarketClosed.t-1",
      type: "si.chance.markets.MarketClosed.v1",
      payload: event,
      createdAt: now,
    });
  });
});
