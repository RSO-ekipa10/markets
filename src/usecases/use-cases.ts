import type { Market, MarketStatus } from "../domain/market.js";
import type { TenantCreatedNotice } from "../domain/tenant.js";
import type { Actor } from "./ports.js";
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
}
