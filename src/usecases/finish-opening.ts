import { marketOpenedEvent } from "../domain/events.js";
import { completeOpening, revertOpening } from "../domain/market.js";
import type { FundingResult, OpeningDeps, TenantStore } from "./ports.js";
import { eventContext, fundingIdempotencyKey, openingRetryDelayMs, outboxMessage } from "./support.js";
import type { FinishOpeningInput, FinishOpeningOutcome, FinishOpeningUseCase } from "./use-cases.js";

/** What one funding answer means: a settlement, or "keep the market opening and try again later". */
type Answer = Exclude<FundingResult, { kind: "unknown" }> | { kind: "retry"; reason: string; minWaitMs: number; alert: boolean };

/**
 * Only the first call of an opening proves that nothing was taken. On a retry an earlier call may have been booked
 * with its answer lost, so "not sent" proves nothing, and neither does a 401 or 403: trading's authentication answers
 * before it looks at the idempotency key.
 */
function answerOf(result: FundingResult, firstCall: boolean): Answer {
  switch (result.kind) {
    case "unknown":
      return { kind: "retry", reason: result.reason, minWaitMs: 0, alert: false };
    case "not_sent":
      return firstCall ? result : { kind: "retry", reason: result.reason, minWaitMs: result.retryAfterSeconds * 1000, alert: false };
    case "rejected":
      if (!firstCall && (result.status === 401 || result.status === 403)) {
        return {
          kind: "retry",
          reason: `trading refused the authentication of a repeat (${result.status}); an earlier call may have been booked`,
          minWaitMs: 0,
          alert: true,
        };
      }
      return result;
    default:
      return result;
  }
}

/**
 * The second half of the opening saga (DM-19): one funding call outside any transaction, then the transaction that
 * settles the market. OpenMarket runs it for a request and RetryOpening for every row the worker claims, both with the
 * same idempotency key, so a repeat after an unknown outcome never funds a market twice.
 *
 * An outcome is returned, never thrown; OpenMarket turns it into the HTTP answer. A market whose outcome stays unknown
 * remains "opening" and its row is rescheduled with a growing wait. Funded opens the market and writes MarketOpened;
 * every other settling answer puts it back in draft. Both end by removing the pending row in the same transaction.
 */
export class FinishOpening implements FinishOpeningUseCase {
  constructor(private readonly deps: OpeningDeps) {}

  async execute(input: FinishOpeningInput): Promise<FinishOpeningOutcome> {
    const { store, funding, clock, logger } = this.deps;
    const { tenantId, marketId } = input;
    const logFields = { tenantId, marketId, correlationId: input.correlationId };

    const tenant = await store.forTenant(tenantId);
    const market = tenant ? await tenant.repositories.markets.findById(marketId) : null;
    if (!tenant || !market) {
      await store.repositories.pendingOpenings.remove(tenantId, marketId);
      logger.warn(logFields, "The market of a pending opening does not exist; its pending row was removed");
      return { kind: "missing" };
    }
    if (market.status !== "opening") {
      // Another call settled it first: nothing to do and nothing to call.
      await store.repositories.pendingOpenings.remove(tenantId, marketId);
      return { kind: "settled_before", market };
    }

    const answered = await funding.fund({ marketId, tenantId, creatorId: market.createdBy, amount: market.fundingAmount }, fundingIdempotencyKey(marketId));
    // Read after the call, which can take seconds: these are the times of the settlement.
    const now = clock.now();
    const result = answerOf(answered, input.firstCall);

    if (result.kind === "retry") {
      const attempts = input.attempts + 1;
      const retryAt = new Date(now.getTime() + Math.max(openingRetryDelayMs(attempts), result.minWaitMs));
      await store.repositories.pendingOpenings.reschedule(tenantId, marketId, retryAt, result.reason);
      const fields = { ...logFields, attempts, retryAt: retryAt.toISOString(), reason: result.reason };
      if (result.alert) logger.error(fields, "Trading refused the authentication of a funding repeat; the market stays opening (check the service token and trading's configuration)");
      else logger.warn(fields, "The funding outcome is unknown; the market stays opening and is retried");
      return { kind: "unknown", market };
    }

    const next = result.kind === "funded" ? completeOpening(market, now) : revertOpening(market, now);
    const event = result.kind === "funded" ? marketOpenedEvent(next, eventContext(this.deps, input, now)) : null;
    // The update matches only the opening that was read; when another call settled it meanwhile, nothing is written.
    const settled = await tenant.transaction(async (repositories) => {
      if (!(await repositories.markets.update(next, { status: "opening", version: market.version }))) return false;
      if (event) await repositories.outbox.add(outboxMessage("MarketOpened", event, market.id, now));
      await repositories.pendingOpenings.remove(tenantId, marketId);
      return true;
    });
    if (!settled) return this.settledMeanwhile(tenant, marketId, logFields);

    switch (result.kind) {
      case "funded":
        logger.info({ ...logFields, attempts: input.attempts, version: next.version }, "Market opened after funding");
        return { kind: "opened", market: next };
      case "insufficient_credits":
        logger.info(logFields, "Funding refused: not enough credits; the market is back in draft");
        return { kind: "insufficient_credits", market: next };
      case "rejected":
        // The request itself was refused (a contract or configuration problem), not the credits: worth an alert.
        logger.error({ ...logFields, status: result.status, detail: result.detail }, "Trading rejected the funding request; the market is back in draft");
        return { kind: "rejected", market: next, status: result.status };
      case "not_sent":
        logger.warn({ ...logFields, reason: result.reason }, "The funding was not sent; the market is back in draft");
        return { kind: "not_sent", market: next, retryAfterSeconds: result.retryAfterSeconds };
    }
  }

  private async settledMeanwhile(tenant: TenantStore, marketId: string, logFields: object): Promise<FinishOpeningOutcome> {
    const current = await tenant.repositories.markets.findById(marketId);
    this.deps.logger.info(logFields, "The market was settled by another call while this funding call ran");
    return current ? { kind: "settled_before", market: current } : { kind: "missing" };
  }
}
