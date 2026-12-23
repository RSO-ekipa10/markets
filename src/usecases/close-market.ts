import { marketClosedEvent } from "../domain/events.js";
import { closeMarket } from "../domain/market.js";
import type { Market } from "../domain/market.js";
import { guardDomain } from "./errors.js";
import type { Caller, UseCaseDeps } from "./ports.js";
import { eventContext } from "./support.js";
import { runAdminTransition } from "./transition.js";
import type { TransitionPlan } from "./transition.js";
import type { CloseMarketUseCase, MarketInput } from "./use-cases.js";

/** What closing a market is, whether an admin asks for it or its close time has come. `by.userId` becomes closedBy. */
export function planClose(deps: Pick<UseCaseDeps, "ids">, market: Market, by: Caller, now: Date): TransitionPlan {
  const next = guardDomain(() => closeMarket(market, by.userId, now));
  return {
    next,
    eventName: "MarketClosed",
    event: marketClosedEvent(next, eventContext(deps, by, now)),
    logMessage: "Market closed",
  };
}

/** open -> closed by any admin of the tenant. When two closes race, the first wins and the second is told 409. */
export class CloseMarket implements CloseMarketUseCase {
  constructor(private readonly deps: UseCaseDeps) {}

  execute(input: MarketInput): Promise<Market> {
    return runAdminTransition(this.deps, input, (market, now) => planClose(this.deps, market, input.actor, now));
  }
}
