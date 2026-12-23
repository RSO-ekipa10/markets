import { describe, expect, it } from "vitest";
import {
  EVENT_SOURCE,
  eventSubject,
  eventType,
  marketClosedEvent,
  marketOpenedEvent,
  marketResolvedEvent,
  marketSubject,
  shareLinkCreatedEvent,
  shareLinkRevokedEvent,
} from "../../src/domain/events.js";
import type { EventContext } from "../../src/domain/events.js";
import { beginOpening, closeMarket, completeOpening, newMarket, resolveMarket } from "../../src/domain/market.js";
import type { Market } from "../../src/domain/market.js";
import { hashShareToken, newShareLink } from "../../src/domain/share-link.js";

const now = new Date("2026-11-01T10:00:00.000Z");
const later = new Date("2026-11-01T11:00:00.000Z");
const TENANT = "018f3c1e-7a00-7000-8000-0000000000aa";
const ctx: EventContext = { eventId: "00000000-0000-7000-8000-0000000000e1", now: later, correlationId: "corr-1", causationId: "req-1" };

const draft = newMarket(
  {
    id: "00000000-0000-7000-8000-000000000001",
    tenantId: TENANT,
    question: "Will the bridge open before 2027?",
    closeTime: "2026-12-01T00:00:00Z",
    startingPrice: 0.35,
    fundingAmount: 1000,
    createdBy: "admin-1",
    now,
  },
  { fundingMin: 100, fundingMax: 100_000, minLeadMs: 300_000 },
);
const open: Market = completeOpening(beginOpening(draft, now), later);
const closed: Market = closeMarket(open, "admin-2", later);
const resolved: Market = resolveMarket(closed, "YES", "admin-3", later);

describe("event names", () => {
  it("build the CloudEvents type and the subject per event and tenant", () => {
    expect(eventType("MarketOpened")).toBe("si.chance.markets.MarketOpened.v1");
    expect(eventSubject("MarketResolved", TENANT)).toBe(`chance.markets.MarketResolved.${TENANT}`);
    expect(marketSubject(draft.id)).toBe(`market/${draft.id}`);
  });
});

describe("event builders", () => {
  it("MarketOpened carries the terms of the market, the creator and the version", () => {
    expect(marketOpenedEvent(open, ctx)).toEqual({
      specversion: "1.0",
      id: ctx.eventId,
      source: EVENT_SOURCE,
      type: "si.chance.markets.MarketOpened.v1",
      subject: `market/${draft.id}`,
      time: later.toISOString(),
      datacontenttype: "application/json",
      tenantid: TENANT,
      correlationid: "corr-1",
      causationid: "req-1",
      data: {
        marketId: draft.id,
        question: "Will the bridge open before 2027?",
        closeTime: "2026-12-01T00:00:00.000Z",
        startingPrice: 0.35,
        fundingAmount: 1000,
        creatorId: "admin-1",
        version: 3,
        openedAt: later.toISOString(),
      },
    });
  });

  it("MarketClosed and MarketResolved carry ids and times only", () => {
    expect(marketClosedEvent(closed, ctx).data).toEqual({ marketId: draft.id, version: 4, closedAt: later.toISOString(), closedBy: "admin-2" });
    expect(marketResolvedEvent(resolved, ctx).data).toEqual({
      marketId: draft.id,
      outcome: "YES",
      version: 5,
      resolvedAt: later.toISOString(),
      resolvedBy: "admin-3",
      creatorId: "admin-1",
    });
    expect(marketClosedEvent(closed, ctx).type).toBe("si.chance.markets.MarketClosed.v1");
  });

  it("refuses a market that has not made the transition of the event", () => {
    expect(() => marketOpenedEvent(draft, ctx)).toThrow(/needs a market that is open, not draft/);
    expect(() => marketClosedEvent(open, ctx)).toThrow(/closed, not open/);
    expect(() => marketResolvedEvent(closed, ctx)).toThrow(/resolved, not closed/);
  });

  it("refuses a market that lacks a field of its status", () => {
    expect(() => marketOpenedEvent({ ...open, openedAt: null }, ctx)).toThrow(/no openedAt/);
    expect(() => marketClosedEvent({ ...closed, closedBy: null }, ctx)).toThrow(/no closedBy/);
    expect(() => marketClosedEvent({ ...closed, closedAt: null }, ctx)).toThrow(/no closedAt/);
    expect(() => marketResolvedEvent({ ...resolved, outcome: null }, ctx)).toThrow(/no outcome/);
    expect(() => marketResolvedEvent({ ...resolved, resolvedAt: null }, ctx)).toThrow(/no resolvedAt/);
    expect(() => marketResolvedEvent({ ...resolved, resolvedBy: null }, ctx)).toThrow(/no resolvedBy/);
  });
});

describe("share link events", () => {
  const link = newShareLink({
    id: "00000000-0000-7000-8000-000000000021",
    tenantId: TENANT,
    marketId: draft.id,
    tokenHash: hashShareToken("s".repeat(43)),
    type: "profiles",
    emails: ["ana@example.test"],
    expiresAt: "2026-11-05T00:00:00Z",
    createdBy: "trader-1",
    now,
  });

  it("are about the market, name the link by its id, and have exactly these fields: no hash, no address, no version", () => {
    const created = shareLinkCreatedEvent(link, ctx);
    expect(created).toMatchObject({ type: "si.chance.markets.ShareLinkCreated.v1", subject: `market/${draft.id}`, tenantid: TENANT, correlationid: "corr-1" });
    expect(created.data).toEqual({
      marketId: draft.id,
      shareLinkId: link.id,
      actorId: "trader-1",
      linkType: "profiles",
      expiresAt: "2026-11-05T00:00:00.000Z",
    });

    const revoked = shareLinkRevokedEvent(link, "admin-2", ctx);
    expect(revoked.type).toBe("si.chance.markets.ShareLinkRevoked.v1");
    expect(revoked.data).toEqual({ marketId: draft.id, shareLinkId: link.id, actorId: "admin-2", revokedAt: later.toISOString() });
  });

  it("say null for a link that does not expire", () => {
    expect(shareLinkCreatedEvent({ ...link, expiresAt: null }, ctx).data.expiresAt).toBeNull();
  });
});
