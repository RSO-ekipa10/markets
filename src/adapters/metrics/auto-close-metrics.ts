import { Counter } from "prom-client";
import type { Registry } from "prom-client";
import type { CloseDueMarketsUseCase } from "../../usecases/use-cases.js";

// What the automatic close did, on the registry of the request metrics. The one label has three values and never an
// id: "closed" and "market_failed" count markets, "tenant_failed" counts the runs of a tenant that ended in an error.

const OUTCOMES = ["closed", "market_failed", "tenant_failed"] as const;

/** `close` with its outcomes counted; its results and errors pass through unchanged. */
export function countAutoCloses(close: CloseDueMarketsUseCase, registry: Registry): CloseDueMarketsUseCase {
  const markets = new Counter({
    name: "markets_auto_close_total",
    help: "What the automatic close did: markets closed, markets that failed to close, and tenant runs that failed.",
    labelNames: ["outcome"],
    registers: [registry],
  });
  // All three exist from the start, so that rate() has something to read before the first close.
  for (const outcome of OUTCOMES) markets.inc({ outcome }, 0);

  return {
    execute: async (input) => {
      try {
        const result = await close.execute(input);
        markets.inc({ outcome: "closed" }, result.closed);
        markets.inc({ outcome: "market_failed" }, result.failed);
        return result;
      } catch (error) {
        markets.inc({ outcome: "tenant_failed" });
        throw error;
      }
    },
  };
}
