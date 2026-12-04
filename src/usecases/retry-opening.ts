import type { Logger, PendingOpening } from "./ports.js";
import type { FinishOpeningOutcome, FinishOpeningUseCase, RetryOpeningUseCase } from "./use-cases.js";

/**
 * What the opening-retry worker runs for one claimed row: the same FinishOpening as the request, with the same
 * idempotency key, so a retry after an unknown outcome is safe (DM-19).
 */
export class RetryOpening implements RetryOpeningUseCase {
  constructor(
    private readonly finishOpening: FinishOpeningUseCase,
    private readonly logger?: Logger,
  ) {}

  async execute(pending: PendingOpening): Promise<FinishOpeningOutcome> {
    const outcome = await this.finishOpening.execute({
      tenantId: pending.tenantId,
      marketId: pending.marketId,
      correlationId: pending.correlationId,
      causationId: pending.causationId,
      attempts: pending.attempts,
      // An earlier call may have sent the funding, so "not sent" now proves nothing.
      firstCall: false,
    });
    this.logger?.info(
      { tenantId: pending.tenantId, marketId: pending.marketId, correlationId: pending.correlationId, attempts: pending.attempts, outcome: outcome.kind },
      "Opening retry attempt finished",
    );
    return outcome;
  }
}
