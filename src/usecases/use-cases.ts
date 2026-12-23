import type { Market, MarketStatus } from "../domain/market.js";
import type { SharingInput } from "../domain/sharing.js";
import type { TenantCreatedNotice, TenantStatusNotice } from "../domain/tenant.js";
import type { Actor, PendingOpening } from "./ports.js";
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
 * The opening saga (DM-19), run by the creator, who has to be a tenant admin. A market already opening answers
 * "opening" and triggers no further funding call. Errors: Forbidden, NotFound, Conflict invalid_state,
 * InsufficientCredits, FundingRejected, TradingUnavailable, TenantNotReady, TenantSuspended.
 */
export type OpenMarketUseCase = UseCase<MarketInput, OpenMarketResult>;

/** open -> closed by any tenant admin. Errors: Forbidden, NotFound, Conflict invalid_state, TenantNotReady, TenantSuspended. */
export type CloseMarketUseCase = UseCase<MarketInput, Market>;

export type ResolveMarketInput = MarketInput & {
  /** "YES" or "NO"; the domain looks at it once more. */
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

/** The use cases the web layer needs (src/web/context.ts). */
export type MarketUseCases = {
  createMarket: CreateMarketUseCase; listMarkets: ListMarketsUseCase; getMarket: GetMarketUseCase;
  openMarket: OpenMarketUseCase; closeMarket: CloseMarketUseCase; resolveMarket: ResolveMarketUseCase;
};
