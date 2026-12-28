import { marketOpenedEvent } from "../domain/events.js";
import { completeOpening, revertOpening } from "../domain/market.js";
import type { Market } from "../domain/market.js";
import type { FundingResult, OpeningDeps, TenantStore } from "./ports.js";
import { eventContext, fundingIdempotencyKey, openingRetryDelayMs, outboxMessage } from "./support.js";
import type { FinishOpeningInput, FinishOpeningOutcome, FinishOpeningUseCase } from "./use-cases.js";

/** A funding answer that ends the opening, one way or the other. */
type Settling = Exclude<FundingResult, { kind: "unknown" }>;

/** What to do with a funding answer: end the opening, or leave the market opening and ask again later. */
type Decision = { action: "settle"; answer: Settling } | { action: "wait"; reason: string; minWaitMs: number; refusedWith: number | null };

/** Trading refuses the service itself and not one market's request: the same cause for every market. */
const refusesAuthentication = (status: number): boolean => status === 401 || status === 403;

const waitAndAsk = (reason: string, minWaitMs = 0, refusedWith: number | null = null): Decision => ({ action: "wait", reason, minWaitMs, refusedWith });

/**
 * Only the first call of an opening can show that nothing was taken. On a repeat, an earlier call may have been booked
 * with its answer lost, so neither "not sent" nor a 401 or 403 proves anything; trading checks authentication before it
 * looks at the idempotency key.
 */
function decide(reply: FundingResult, firstCall: boolean): Decision {
  if (reply.kind === "unknown") return waitAndAsk(reply.reason);
  if (firstCall) return { action: "settle", answer: reply };
  if (reply.kind === "not_sent") return waitAndAsk(reply.reason, reply.retryAfterSeconds * 1000);
  if (reply.kind === "rejected" && refusesAuthentication(reply.status)) {
    return waitAndAsk(`trading refused the authentication of a repeat (${reply.status}); an earlier call may have been booked`, 0, reply.status);
  }
  return { action: "settle", answer: reply };
}

/**
 * The back half of the opening saga: a single funding call made outside any transaction, then the transaction
 * that settles the market. OpenMarket runs it for a request and RetryOpening for each row the worker claims, with one
 * idempotency key for both, so repeating after an unknown outcome cannot fund the market twice.
 *
 * It returns what happened and never throws for it; OpenMarket makes the HTTP answer. A market whose outcome stays
 * unknown is left "opening" and its row is pushed back by a growing delay. Funding opens the market and records
 * MarketOpened; every other settling answer sends it back to draft. Either way the pending row goes in the same
 * transaction.
 */
export class FinishOpening implements FinishOpeningUseCase {
  /** The refusals of trading, by status, for which this process has asked for a person already. */
  private readonly reported = new Set<string>();

  constructor(private readonly deps: OpeningDeps) {}

  async execute(input: FinishOpeningInput): Promise<FinishOpeningOutcome> {
    const { tenantId, marketId, correlationId } = input;
    const logFields = { tenantId, marketId, correlationId };

    const found = await this.locate(tenantId, marketId, logFields);
    if (found.over) return found.outcome;
    const { tenant, market } = found;

    const reply = await this.deps.funding.fund(
      { marketId, tenantId, creatorId: market.createdBy, amount: market.fundingAmount },
      fundingIdempotencyKey(marketId),
    );
    this.forgetMendedRefusal(reply);
    // The call may have taken seconds, so the settlement is stamped with the time after it.
    const now = this.deps.clock.now();
    const decision = decide(reply, input.firstCall);
    if (decision.action === "wait") return this.postpone(market, input, decision, now, logFields);
    return this.settle({ tenant, market, input, answer: decision.answer, now, logFields });
  }

  /** The market to settle, or the outcome to return when there is nothing left to do (its pending row is removed then). */
  private async locate(tenantId: string, marketId: string, logFields: object): Promise<{ over: false; tenant: TenantStore; market: Market } | { over: true; outcome: FinishOpeningOutcome }> {
    const { store, logger } = this.deps;
    const tenant = await store.forTenant(tenantId);
    const market = tenant === null ? null : await tenant.repositories.markets.findById(marketId);
    if (tenant === null || market === null) {
      await store.repositories.pendingOpenings.remove(tenantId, marketId);
      logger.warn(logFields, "The market of a pending opening does not exist; its pending row was removed");
      return { over: true, outcome: { kind: "missing" } };
    }
    if (market.status !== "opening") {
      // Somebody else settled it already, so there is nothing to call.
      await store.repositories.pendingOpenings.remove(tenantId, marketId);
      return { over: true, outcome: { kind: "settled_before", market } };
    }
    return { over: false, tenant, market };
  }

  /** The field that asks for a person, once per cause: many markets and many attempts can meet the same one. */
  private askOnce(status: number): { needsPerson?: true } {
    const cause = refusesAuthentication(status) ? "authentication" : String(status);
    if (this.reported.has(cause)) return {};
    this.reported.add(cause);
    return { needsPerson: true };
  }

  /** An answer about the request itself shows that trading accepts the service again. */
  private forgetMendedRefusal(reply: FundingResult): void {
    const accepted = reply.kind === "funded" || reply.kind === "insufficient_credits" || (reply.kind === "rejected" && !refusesAuthentication(reply.status));
    if (accepted) this.reported.delete("authentication");
  }

  /** The funding outcome is unknown: the market stays opening and its row is rescheduled further out each time. */
  private async postpone(market: Market, input: FinishOpeningInput, decision: Extract<Decision, { action: "wait" }>, now: Date, logFields: object): Promise<FinishOpeningOutcome> {
    const { store, logger } = this.deps;
    const attempts = input.attempts + 1;
    const retryAt = new Date(now.getTime() + Math.max(openingRetryDelayMs(attempts), decision.minWaitMs));
    await store.repositories.pendingOpenings.reschedule(input.tenantId, input.marketId, retryAt, decision.reason);
    const details = { ...logFields, attempts, retryAt: retryAt.toISOString(), reason: decision.reason };
    if (decision.refusedWith !== null) {
      logger.error({ ...details, ...this.askOnce(decision.refusedWith) }, "Trading refused the authentication of a repeated funding call; the market stays opening (check the service token and trading's setup)");
    } else {
      logger.warn(details, "Funding outcome unknown; the market stays opening and will be tried again");
    }
    return { kind: "unknown", market };
  }

  private async settle(job: {
    tenant: TenantStore;
    market: Market;
    input: FinishOpeningInput;
    answer: Settling;
    now: Date;
    logFields: object;
  }): Promise<FinishOpeningOutcome> {
    const { tenant, market, input, answer, now, logFields } = job;
    const { logger } = this.deps;
    const funded = answer.kind === "funded";
    const next = funded ? completeOpening(market, now) : revertOpening(market, now);
    const event = funded ? marketOpenedEvent(next, eventContext(this.deps, input, now)) : null;

    // The update matches only the opening that was read; if another call settled it in the meantime, nothing is written.
    const written = await tenant.transaction(async (repositories) => {
      const matched = await repositories.markets.update(next, { status: "opening", version: market.version });
      if (!matched) return false;
      if (event !== null) await repositories.outbox.add(outboxMessage("MarketOpened", event, market.id, now));
      await repositories.pendingOpenings.remove(input.tenantId, input.marketId);
      return true;
    });
    if (!written) {
      const latest = await tenant.repositories.markets.findById(input.marketId);
      logger.info(logFields, "Another call settled the market while this funding call was running");
      return latest === null ? { kind: "missing" } : { kind: "settled_before", market: latest };
    }

    switch (answer.kind) {
      case "funded":
        logger.info({ ...logFields, attempts: input.attempts, version: next.version }, "Funding taken; the market is open");
        return { kind: "opened", market: next };
      case "insufficient_credits":
        logger.info(logFields, "The creator cannot pay for the market; it is back in draft");
        return { kind: "insufficient_credits", market: next };
      case "rejected":
        // The request itself was refused (a contract or configuration fault), not the credits, so this one is an alert.
        logger.error({ ...logFields, status: answer.status, detail: answer.detail, ...this.askOnce(answer.status) }, "Trading refused the funding request; the market is back in draft");
        return { kind: "rejected", market: next, status: answer.status };
      case "not_sent":
        logger.warn({ ...logFields, reason: answer.reason }, "Nothing was sent to trading; the market is back in draft");
        return { kind: "not_sent", market: next, retryAfterSeconds: answer.retryAfterSeconds };
    }
  }
}
