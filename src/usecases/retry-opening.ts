import type { Logger, PendingOpening } from "./ports.js";
import type { FinishOpeningOutcome, FinishOpeningUseCase, RetryOpeningUseCase } from "./use-cases.js";

/**
 * Run by the opening-retry worker for each row it claims. It is the request's FinishOpening again, with the same
 * idempotency key, so repeating a call whose outcome was unknown cannot fund the market twice (DM-19).
 */
export class RetryOpening implements RetryOpeningUseCase {
  constructor(private readonly finishOpening: FinishOpeningUseCase, private readonly logger?: Logger) {}

  async execute(claimed: PendingOpening): Promise<FinishOpeningOutcome> {
    const { tenantId, marketId, correlationId, causationId, attempts } = claimed;
    // firstCall stays false: a call from before may have reached trading, so "nothing was sent" proves nothing.
    const outcome = await this.finishOpening.execute({ tenantId, marketId, correlationId, causationId, attempts, firstCall: false });
    this.logger?.info({ tenantId, marketId, correlationId, attempts, outcome: outcome.kind }, "Opening retry attempt finished");
    return outcome;
  }
}
