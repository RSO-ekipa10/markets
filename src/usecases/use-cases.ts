import type { Market, MarketStatus } from "../domain/market.js";
import type { TenantCreatedNotice } from "../domain/tenant.js";
import type { Actor, PendingOpening } from "./ports.js";
import type { PageInput, PageOf } from "./support.js";

// The use cases as their callers see them. Each one is a class in its own file
// (src/usecases/<name>.ts) that implements an interface below; the composition root wires the classes, and the callers
// depend on these interfaces only. Errors are those of ./errors.ts.

export interface CreateMarketInput {
  actor: Actor;
  question: string;
  description?: string | undefined;
  /** RFC 3339 date-time with a time zone. */
  closeTime: string;
  startingPrice: number;
  fundingAmount: number;
}

/** Tenant admin only. Stores a draft market, version 1. Errors: Forbidden, ValidationFailed, TenantNotReady. */
export interface CreateMarketUseCase {
  execute(input: CreateMarketInput): Promise<Market>;
}

export interface ListMarketsInput extends PageInput {
  actor: Actor;
  status?: MarketStatus | undefined;
}

/** Newest first. Traders see open, closed and resolved only. Errors: Forbidden (a trader asking draft or opening), ValidationFailed, TenantNotReady. */
export interface ListMarketsUseCase {
  execute(input: ListMarketsInput): Promise<PageOf<Market>>;
}

export interface MarketInput {
  actor: Actor;
  marketId: string;
}

/** Errors: NotFound (also a draft or opening market for a trader), TenantNotReady. */
export interface GetMarketUseCase {
  execute(input: MarketInput): Promise<Market>;
}

export interface OpenMarketResult {
  market: Market;
  /** "open": funded (HTTP 200). "opening": the funding outcome is unknown and retried in the background (HTTP 202). */
  state: "open" | "opening";
}

/**
 * The opening saga (DM-19), for the creator, who is a tenant admin. A market that is already opening answers "opening"
 * without a new funding call. Errors: Forbidden, NotFound, Conflict invalid_state, InsufficientCredits, FundingRejected,
 * TradingUnavailable, TenantNotReady.
 */
export interface OpenMarketUseCase {
  execute(input: MarketInput): Promise<OpenMarketResult>;
}

/** open -> closed, any tenant admin. Errors: Forbidden, NotFound, Conflict invalid_state, TenantNotReady. */
export interface CloseMarketUseCase {
  execute(input: MarketInput): Promise<Market>;
}

export interface ResolveMarketInput extends MarketInput {
  /** "YES" or "NO"; the domain checks it again. */
  outcome: string;
}

/** closed -> resolved, any tenant admin. Errors: Forbidden, NotFound, Conflict invalid_state, ValidationFailed, TenantNotReady. */
export interface ResolveMarketUseCase {
  execute(input: ResolveMarketInput): Promise<Market>;
}

export interface FinishOpeningInput {
  tenantId: string;
  marketId: string;
  correlationId: string;
  causationId: string;
  /** Unknown outcomes so far: 0 from the request, the row's attempts from the worker. */
  attempts: number;
  /**
   * True only for the call of the request that has just written the pending row (OpenMarket): no earlier call of this
   * opening exists, so "nothing was sent" proves that nothing was taken. False for the retry worker, whose row may
   * follow a call whose answer was lost, even when the row's attempts are 0 (the request died mid-call).
   */
  firstCall: boolean;
}

/** What one funding call did to a market in "opening". Never thrown: OpenMarket turns it into the HTTP answer. */
export type FinishOpeningOutcome =
  | { kind: "opened"; market: Market }
  | { kind: "insufficient_credits"; market: Market }
  | { kind: "rejected"; market: Market; status: number }
  | { kind: "not_sent"; market: Market; retryAfterSeconds: number }
  /** Still opening; the pending row was rescheduled. */
  | { kind: "unknown"; market: Market }
  /** The market was not opening any more (another call settled it first); its pending row was removed. */
  | { kind: "settled_before"; market: Market }
  /** The market or its tenant is gone; its pending row was removed. */
  | { kind: "missing" };

/** One funding call and the transaction that settles the market; OpenMarket and RetryOpening share it. */
export interface FinishOpeningUseCase {
  execute(input: FinishOpeningInput): Promise<FinishOpeningOutcome>;
}

/** What the opening-retry worker runs: FinishOpening for one claimed pending opening. */
export interface RetryOpeningUseCase {
  execute(pending: PendingOpening): Promise<FinishOpeningOutcome>;
}

/** "duplicate": the event id was in the inbox already, nothing changed. */
export type ProvisionTenantResult = "provisioned" | "duplicate";

/**
 * TenantCreated: in one transaction, record the event in the inbox (a duplicate commits and changes nothing), create
 * and migrate the tenant's schema and register the tenant.
 */
export interface ProvisionTenantUseCase {
  execute(notice: TenantCreatedNotice): Promise<ProvisionTenantResult>;
}

/** What the web layer needs (src/web/context.ts). */
export interface MarketUseCases {
  createMarket: CreateMarketUseCase;
  listMarkets: ListMarketsUseCase;
  getMarket: GetMarketUseCase;
  openMarket: OpenMarketUseCase;
  closeMarket: CloseMarketUseCase;
  resolveMarket: ResolveMarketUseCase;
}
