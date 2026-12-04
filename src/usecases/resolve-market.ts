import { marketResolvedEvent } from "../domain/events.js";
import { parseOutcome, resolveMarket } from "../domain/market.js";
import type { Market } from "../domain/market.js";
import { guardDomain } from "./errors.js";
import type { UseCaseDeps } from "./ports.js";
import { eventContext } from "./support.js";
import { runAdminTransition } from "./transition.js";
import type { ResolveMarketInput, ResolveMarketUseCase } from "./use-cases.js";

/**
 * closed -> resolved with an outcome, by any admin of the tenant; stored with its event like a close. The web schema
 * already limits the outcome, but it is parsed here too, and a bad one is a validation error that comes before any
 * complaint about the market's state.
 */
export class ResolveMarket implements ResolveMarketUseCase {
  constructor(private readonly deps: UseCaseDeps) {}

  execute(input: ResolveMarketInput): Promise<Market> {
    const { actor } = input;
    return runAdminTransition(this.deps, input, (market, now) => {
      const next = guardDomain(() => {
        const outcome = parseOutcome(input.outcome);
        return resolveMarket(market, outcome, actor.userId, now);
      });
      return {
        next,
        eventName: "MarketResolved",
        event: marketResolvedEvent(next, eventContext(this.deps, actor, now)),
        logMessage: "Market resolved",
        logFields: { outcome: next.outcome },
      };
    });
  }
}
