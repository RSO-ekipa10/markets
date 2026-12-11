import { beginOpening } from "../domain/market.js";
import type { Market } from "../domain/market.js";
import { Forbidden, FundingRejected, InsufficientCredits, NotFound, TradingUnavailable, guardDomain, invalidState } from "./errors.js";
import type { Actor, TenantStore, UseCaseDeps } from "./ports.js";
import { OPENING_LEASE_MS, requireActiveTenant, requireTenantAdmin } from "./support.js";
import type { FinishOpeningOutcome, FinishOpeningUseCase, MarketInput, OpenMarketResult, OpenMarketUseCase } from "./use-cases.js";

/** The ids that follow an opening from the request through every funding call and retry. */
const trailOf = (actor: Actor, marketId: string) => ({
  tenantId: actor.tenantId,
  marketId,
  correlationId: actor.correlationId,
  causationId: actor.causationId,
});

const stillOpening = (market: Market): OpenMarketResult => ({ market, state: "opening" });

/** Turns what the funding call came to into the answer of the request: a result, or the error that explains the failure. */
function answerFor(outcome: FinishOpeningOutcome): OpenMarketResult {
  if (outcome.kind === "opened") return { market: outcome.market, state: "open" };
  if (outcome.kind === "unknown") return stillOpening(outcome.market);
  if (outcome.kind === "insufficient_credits") throw new InsufficientCredits();
  if (outcome.kind === "rejected") throw new FundingRejected(outcome.status);
  if (outcome.kind === "not_sent") throw new TradingUnavailable(outcome.retryAfterSeconds);
  if (outcome.kind === "missing") throw new NotFound();
  // settled_before: the worker got the row after the lease ran out and finished the market while this request waited.
  const { market } = outcome;
  if (market.status === "open" || market.status === "opening") return { market, state: market.status };
  throw invalidState(`The market was changed by another request and is now ${market.status}`);
}

/**
 * The front half of the opening saga (DM-19). It checks who is asking, moves the draft to "opening" together with its
 * pending row in one transaction, and then hands over to FinishOpening for the funding call. Only the creator may
 * open a market, since the creator's credits pay for it. A market that is already opening gets the "opening" answer
 * without another call: the request in flight or the retry worker will settle it.
 */
export class OpenMarket implements OpenMarketUseCase {
  constructor(
    private readonly deps: UseCaseDeps,
    private readonly finishOpening: FinishOpeningUseCase,
  ) {}

  async execute(input: MarketInput): Promise<OpenMarketResult> {
    const { actor } = input;
    requireTenantAdmin(actor.role);
    const tenant = await requireActiveTenant(this.deps.store, actor.tenantId);
    const market = await tenant.repositories.markets.findById(input.marketId);
    if (market === null) throw new NotFound();
    if (market.createdBy !== actor.userId) throw new Forbidden("Only the creator of a market can open it: their credits fund it");
    if (market.status === "opening") return stillOpening(market);

    const reserved = await this.reserve(tenant, market, actor);
    if (!reserved) {
      const latest = await tenant.repositories.markets.findById(market.id);
      if (latest?.status === "opening") return stillOpening(latest);
      throw invalidState("The market was changed by another request; read it and try again");
    }

    // The pending row was written a moment ago, so no funding call can have been sent before this one.
    const outcome = await this.finishOpening.execute({ ...trailOf(actor, market.id), attempts: 0, firstCall: true });
    return answerFor(outcome);
  }

  /**
   * Moves the draft to "opening" and adds its pending row, leased to this request because it makes the first funding
   * call itself. The update only matches the draft that was read, so when two requests race exactly one reserves it.
   */
  private reserve(tenant: TenantStore, market: Market, actor: Actor): Promise<boolean> {
    const now = this.deps.clock.now();
    const opening = guardDomain(() => beginOpening(market, now));
    return tenant.transaction(async (repositories) => {
      const moved = await repositories.markets.update(opening, { status: "draft", version: market.version });
      if (!moved) return false;
      const leaseUntil = new Date(now.getTime() + OPENING_LEASE_MS);
      await repositories.pendingOpenings.add({ ...trailOf(actor, market.id), now, leaseUntil });
      return true;
    });
  }
}
