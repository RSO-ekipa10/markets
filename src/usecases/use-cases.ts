import type { Market, MarketStatus } from "../domain/market.js";
import type { EmailClaims, ShareLink, ShareLinkStatus } from "../domain/share-link.js";
import type { LinkType, SharingInput } from "../domain/sharing.js";
import type { TenantCreatedNotice, TenantStatusNotice } from "../domain/tenant.js";
import type { NextAction } from "./errors.js";
import type { Actor, MarketRole, PendingOpening } from "./ports.js";
import type { PageInput, PageOf } from "./support.js";

// What callers see of the use cases: one `execute` each. The classes behind them live next to this file, the
// composition root wires them, and callers depend on these types alone. The errors are those in ./errors.ts.

export interface UseCase<Input, Output> {
  execute(input: Input): Promise<Output>;
}

// ---------------------------------------------------------------------------------------------------------------
// Reading and creating

export type MarketInput = { actor: Actor; marketId: string };

/** Errors: NotFound (for a trader also a draft or opening market), TenantNotReady. */
export type GetMarketUseCase = UseCase<MarketInput, Market>;

export type ListMarketsInput = PageInput & { actor: Actor; status?: MarketStatus | undefined };

/** Newest first; a trader gets open, closed and resolved markets only. Errors: Forbidden (a trader asking for draft or opening), ValidationFailed, TenantNotReady. */
export type ListMarketsUseCase = UseCase<ListMarketsInput, PageOf<Market>>;

export type CreateMarketInput = {
  actor: Actor;
  question: string; description?: string | undefined;
  /** RFC 3339 date-time with a zone. */
  closeTime: string;
  startingPrice: number; fundingAmount: number;
  /** Members share with members when it is left out. */
  sharing?: SharingInput | undefined;
};

/** Tenant admins only; stores a draft at version 1. Errors: Forbidden, ValidationFailed, TenantNotReady, TenantSuspended. */
export type CreateMarketUseCase = UseCase<CreateMarketInput, Market>;

// ---------------------------------------------------------------------------------------------------------------
// Moving a market along

export type OpenMarketResult = {
  market: Market;
  /** "open" means funded (HTTP 200); "opening" means the funding outcome is unknown and is retried in the background (HTTP 202). */
  state: Extract<MarketStatus, "open" | "opening">;
};

/**
 * The opening saga, run by the creator, who has to be a tenant admin. A market already opening answers
 * "opening" and triggers no further funding call. Errors: Forbidden, NotFound, Conflict invalid_state,
 * InsufficientCredits, FundingRejected, TradingUnavailable, TenantNotReady, TenantSuspended.
 */
export type OpenMarketUseCase = UseCase<MarketInput, OpenMarketResult>;

/** open -> closed by any tenant admin. Errors: Forbidden, NotFound, Conflict invalid_state, TenantNotReady, TenantSuspended. */
export type CloseMarketUseCase = UseCase<MarketInput, Market>;

export type CloseDueMarketsInput = {
  tenantId: string;
  /** The most markets this run takes on. */
  limit: number;
  /** Asked before each market; true ends the run and leaves the rest open. */
  shouldStop?: (() => boolean) | undefined;
};

export type CloseDueMarketsResult = {
  closed: number;
  /** Markets whose close failed; they stay open. */
  failed: number;
  /** The limit was reached with nothing failing, so more may be due. */
  more: boolean;
};

/** open -> closed for the tenant's markets whose close time has come. Throws only when the tenant's markets cannot be read. */
export type CloseDueMarketsUseCase = UseCase<CloseDueMarketsInput, CloseDueMarketsResult>;

export type ResolveMarketInput = MarketInput & {
  /** "YES", "NO" or "INVALID"; the domain looks at it once more. */
  outcome: string;
};

/** closed -> resolved by any tenant admin. Errors: Forbidden, NotFound, Conflict invalid_state, ValidationFailed, TenantNotReady, TenantSuspended. */
export type ResolveMarketUseCase = UseCase<ResolveMarketInput, Market>;

// ---------------------------------------------------------------------------------------------------------------
// The funding half of the opening saga

export type FinishOpeningInput = {
  tenantId: string; marketId: string; correlationId: string; causationId: string;
  /** Unknown outcomes so far: 0 for a request, the row's own count for the worker. */
  attempts: number;
  /**
   * True only for the request that wrote the pending row a moment ago (OpenMarket). No earlier call exists then, so
   * "nothing was sent" proves nothing was taken. False for the worker, whose row may follow a call with a lost
   * answer, even at 0 attempts (a request that died in the middle of its call).
   */
  firstCall: boolean;
};

/** An outcome that still has a market to show, with whatever else it needs to say. */
type OfMarket<Kind extends string, Extra extends object = object> = { kind: Kind; market: Market } & Extra;

/** The result of one funding call on a market that was "opening". It is returned, never thrown; OpenMarket makes the HTTP answer of it. */
export type FinishOpeningOutcome =
  | OfMarket<"opened">
  | OfMarket<"insufficient_credits">
  | OfMarket<"rejected", { status: number }>
  | OfMarket<"not_sent", { retryAfterSeconds: number }>
  /** Still opening, with its pending row rescheduled. */
  | OfMarket<"unknown">
  /** Not opening any more because another call settled it first; the pending row was removed. */
  | OfMarket<"settled_before">
  /** The market or its tenant no longer exists; the pending row was removed. */
  | { kind: "missing" };

/** A funding call plus the transaction that settles the market; shared by OpenMarket and RetryOpening. */
export type FinishOpeningUseCase = UseCase<FinishOpeningInput, FinishOpeningOutcome>;

/** What the opening-retry worker runs for one claimed pending opening. */
export type RetryOpeningUseCase = UseCase<PendingOpening, FinishOpeningOutcome>;

// ---------------------------------------------------------------------------------------------------------------
// Share links

/** A link as its maker and the admins see it. Its token cannot be shown again, and the hash is nobody's business. */
export type ShareLinkView = Omit<ShareLink, "tokenHash"> & { status: ShareLinkStatus };

export type CreateShareLinkInput = MarketInput & {
  type: LinkType;
  emails?: readonly string[] | undefined;
  /** RFC 3339 date-time with a zone. */
  expiresAt?: string | undefined;
};

/** `token` exists in this answer only. */
export type CreatedShareLink = { link: ShareLinkView; token: string };

/**
 * Whoever the market's sharing policy allows, for a market that is open, closed or resolved. Errors: NotFound,
 * Forbidden, Conflict invalid_state, ValidationFailed, TenantNotReady, TenantSuspended.
 */
export type CreateShareLinkUseCase = UseCase<CreateShareLinkInput, CreatedShareLink>;

export type ListShareLinksInput = PageInput & MarketInput;

/** Newest first; a trader gets only the own links. Errors: NotFound, ValidationFailed, TenantNotReady. */
export type ListShareLinksUseCase = UseCase<ListShareLinksInput, PageOf<ShareLinkView>>;

export type RevokeShareLinkInput = MarketInput & { linkId: string };

/**
 * By the link's maker or a tenant admin; repeating it changes nothing. A suspended tenant may do it too, since it
 * only takes access away. Errors: NotFound (also for another trader's link), TenantNotReady.
 */
export type RevokeShareLinkUseCase = UseCase<RevokeShareLinkInput, void>;

/** Someone with a valid token who opens a share link. Tenant and role are null when the token names none. */
export type Visitor = EmailClaims & { tenantId: string | null; role: MarketRole | null };

export type LookupSharedMarketInput = {
  token: string;
  /** Null for someone who has not signed in. */
  visitor: Visitor | null;
};

export type SharedMarket = {
  linkType: LinkType;
  market: Pick<Market, "id" | "question" | "status" | "closeTime">;
  organization: { alias: string; name: string | null };
  next: NextAction[];
};

/** Errors: NotFound (one answer for every token that opens nothing), ShareLinkNotPermitted. */
export type LookupSharedMarketUseCase = UseCase<LookupSharedMarketInput, SharedMarket>;

export type AdmitShareLinkInput = { token: string; userEmail: string | null; emailVerified: boolean };

/** `join`: may become a trader of the organization. `members_only`: the link adds nobody. `denied`: not on the list. */
export type ShareLinkAdmission = { decision: "join" | "members_only" | "denied"; linkType: LinkType; tenantId: string; marketId: string };

/** Asked by the tenants service, which knows the memberships and adds one itself. Errors: NotFound, as the lookup. */
export type AdmitShareLinkUseCase = UseCase<AdmitShareLinkInput, ShareLinkAdmission>;

// ---------------------------------------------------------------------------------------------------------------
// Tenants

/** "duplicate" means the event id was in the inbox already and nothing changed; "named" that only the missing name was added. */
export type ProvisionTenantResult = "provisioned" | "named" | "duplicate";

/**
 * Handles TenantCreated: in one transaction record the event in the inbox (a duplicate adds the name where there is
 * none and changes nothing else), create and migrate the tenant's schema, and register the tenant with its name.
 */
export type ProvisionTenantUseCase = UseCase<TenantCreatedNotice, ProvisionTenantResult>;

/** "duplicate": the event id was in the inbox already. "stale": its version is not above the one the tenant holds. */
export type ChangeTenantStatusResult = "applied" | "stale" | "duplicate";

/**
 * Handles TenantSuspended and TenantReactivated: in one transaction record the event in the inbox, register the tenant
 * if TenantCreated has not been handled yet (so a suspension that arrives first is not lost), and apply the status
 * when its version is above the stored one.
 */
export type ChangeTenantStatusUseCase = UseCase<TenantStatusNotice, ChangeTenantStatusResult>;

// The use cases the web layer needs (src/web/context.ts).
export type MarketUseCases = {
  createMarket: CreateMarketUseCase; listMarkets: ListMarketsUseCase; getMarket: GetMarketUseCase;
  openMarket: OpenMarketUseCase; closeMarket: CloseMarketUseCase; resolveMarket: ResolveMarketUseCase;
};

export type ShareLinkUseCases = {
  createShareLink: CreateShareLinkUseCase; listShareLinks: ListShareLinksUseCase; revokeShareLink: RevokeShareLinkUseCase;
  lookupSharedMarket: LookupSharedMarketUseCase; admitShareLink: AdmitShareLinkUseCase;
};
