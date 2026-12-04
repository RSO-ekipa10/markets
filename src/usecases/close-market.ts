import { marketClosedEvent } from "../domain/events.js";
import { closeMarket } from "../domain/market.js";
import type { Market } from "../domain/market.js";
import { guardDomain } from "./errors.js";
import type { UseCaseDeps } from "./ports.js";
import { eventContext } from "./support.js";
import { runAdminTransition } from "./transition.js";
import type { CloseMarketUseCase, MarketInput } from "./use-cases.js";

/** open -> closed by any admin of the tenant. When two closes race, the first wins and the second is told 409. */
export class CloseMarket implements CloseMarketUseCase {
  constructor(private readonly deps: UseCaseDeps) {}

  execute(input: MarketInput): Promise<Market> {
    const { actor } = input;
    return runAdminTransition(this.deps, input, (market, now) => {
      const next = guardDomain(() => closeMarket(market, actor.userId, now));
      return {
        next,
        eventName: "MarketClosed",
        event: marketClosedEvent(next, eventContext(this.deps, actor, now)),
        logMessage: "Market closed",
      };
    });
  }
}
