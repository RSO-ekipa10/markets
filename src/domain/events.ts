import type { Market, MarketStatus, Outcome } from "./market.js";
import type { ShareLink } from "./share-link.js";
import type { LinkType } from "./sharing.js";

// The integration events of the service travel as structured-JSON CloudEvents 1.0; contracts/asyncapi.yaml describes
// them. They name things by id only, never by person (DM-14).
export const EVENT_SOURCE = "/chance/markets";
export const SUBJECT_PREFIX = "chance.markets";

export type EventName = "MarketOpened" | "MarketClosed" | "MarketResolved" | "ShareLinkCreated" | "ShareLinkRevoked";

export type CloudEvent<TData> = {
  specversion: "1.0"; id: string; source: typeof EVENT_SOURCE; type: string; subject: string; time: string;
  datacontenttype: "application/json"; tenantid: string; correlationid: string; causationid: string;
  data: TData;
};

/** The facts about one request that every event it causes repeats. */
export type EventContext = { eventId: string; now: Date; correlationId: string; causationId: string };

/** Fields every payload about a change of a market starts with. */
type OfMarket = { marketId: string; version: number };

export type MarketOpenedData = OfMarket & {
  creatorId: string; question: string; closeTime: string;
  startingPrice: number; fundingAmount: number; openedAt: string;
};

export type MarketClosedData = OfMarket & { closedAt: string; closedBy: string };

export type MarketResolvedData = OfMarket & { creatorId: string; outcome: Outcome; resolvedAt: string; resolvedBy: string };

interface DataByEvent {
  MarketOpened: MarketOpenedData;
  MarketClosed: MarketClosedData;
  MarketResolved: MarketResolvedData;
}

/** A link does not change its market, so its events have no version. The actor made or revoked the link. */
type OfShareLink = { marketId: string; shareLinkId: string; actorId: string };

export type ShareLinkCreatedData = OfShareLink & { linkType: LinkType; expiresAt: string | null };

export type ShareLinkRevokedData = OfShareLink & { revokedAt: string };

/** CloudEvents type of an event, e.g. si.chance.markets.MarketOpened.v1. */
export const eventType = (name: EventName): string => `si.chance.markets.${name}.v1`;

/** Broker subject of an event: chance.markets.<Event>.<tenantId>. */
export const eventSubject = (name: EventName, tenantId: string): string => [SUBJECT_PREFIX, name, tenantId].join(".");

/** CloudEvents subject shared by every event of one market. */
export const marketSubject = (marketId: string): string => "market/" + marketId;

// A market still missing a field its event needs was not moved through the transition first: a bug, not bad input.
function mustHave<T>(value: T | null, field: string): T {
  if (value !== null) return value;
  throw new Error(`The market has no ${field}: build the event after the transition`);
}

const iso = (value: Date | null, field: string): string => mustHave(value, field).toISOString();

/** For each event: the status its market must be in, and how the market becomes the payload. */
const RECIPES: { [N in keyof DataByEvent]: { requires: MarketStatus; payload: (market: Market) => DataByEvent[N] } } = {
  MarketOpened: {
    requires: "open",
    payload: (m) => ({
      marketId: m.id,
      question: m.question,
      closeTime: m.closeTime.toISOString(),
      startingPrice: m.startingPrice,
      fundingAmount: m.fundingAmount,
      creatorId: m.createdBy,
      version: m.version,
      openedAt: iso(m.openedAt, "openedAt"),
    }),
  },
  MarketClosed: {
    requires: "closed",
    payload: (m) => ({
      marketId: m.id,
      version: m.version,
      closedAt: iso(m.closedAt, "closedAt"),
      closedBy: mustHave(m.closedBy, "closedBy"),
    }),
  },
  MarketResolved: {
    requires: "resolved",
    payload: (m) => ({
      marketId: m.id,
      outcome: mustHave(m.outcome, "outcome"),
      version: m.version,
      resolvedAt: iso(m.resolvedAt, "resolvedAt"),
      resolvedBy: mustHave(m.resolvedBy, "resolvedBy"),
      creatorId: m.createdBy,
    }),
  },
};

function envelope<TData>(name: EventName, about: { marketId: string; tenantId: string }, ctx: EventContext, data: TData): CloudEvent<TData> {
  const { eventId: id, correlationId: correlationid, causationId: causationid, now } = ctx;
  return {
    specversion: "1.0", datacontenttype: "application/json", source: EVENT_SOURCE,
    id,
    type: eventType(name),
    subject: marketSubject(about.marketId),
    time: now.toISOString(),
    tenantid: about.tenantId,
    correlationid,
    causationid,
    data,
  };
}

function build<N extends keyof DataByEvent>(name: N, market: Market, ctx: EventContext): CloudEvent<DataByEvent[N]> {
  const recipe = RECIPES[name];
  if (market.status !== recipe.requires) {
    throw new Error(`${name} needs a market that is ${recipe.requires}, not ${market.status}`);
  }
  return envelope(name, { marketId: market.id, tenantId: market.tenantId }, ctx, recipe.payload(market));
}

export const marketOpenedEvent = (market: Market, ctx: EventContext): CloudEvent<MarketOpenedData> => build("MarketOpened", market, ctx);

export const marketClosedEvent = (market: Market, ctx: EventContext): CloudEvent<MarketClosedData> => build("MarketClosed", market, ctx);

export const marketResolvedEvent = (market: Market, ctx: EventContext): CloudEvent<MarketResolvedData> => build("MarketResolved", market, ctx);

// Built field by field: the link's token hash and its e-mail addresses must never get into an event.
const ofShareLink = (link: ShareLink, actorId: string): OfShareLink => ({ marketId: link.marketId, shareLinkId: link.id, actorId });

export const shareLinkCreatedEvent = (link: ShareLink, ctx: EventContext): CloudEvent<ShareLinkCreatedData> =>
  envelope("ShareLinkCreated", link, ctx, {
    ...ofShareLink(link, link.createdBy),
    linkType: link.type,
    expiresAt: link.expiresAt === null ? null : link.expiresAt.toISOString(),
  });

/** The link was revoked at the context's time. */
export const shareLinkRevokedEvent = (link: ShareLink, revokedBy: string, ctx: EventContext): CloudEvent<ShareLinkRevokedData> =>
  envelope("ShareLinkRevoked", link, ctx, { ...ofShareLink(link, revokedBy), revokedAt: ctx.now.toISOString() });
