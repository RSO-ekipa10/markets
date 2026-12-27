import { AUTO_CLOSE_ACTOR } from "../domain/market.js";
import type { Market } from "../domain/market.js";
import { planClose } from "./close-market.js";
import type { TenantStore, UseCaseDeps } from "./ports.js";
import { writeTransition } from "./transition.js";
import type { CloseDueMarketsInput, CloseDueMarketsResult, CloseDueMarketsUseCase } from "./use-cases.js";

/** Runs the close of one market of the tenant, for whoever wants to follow it from outside. */
export type AroundClose = <T>(tenantId: string, work: () => Promise<T>) => Promise<T>;

/**
 * Closes a tenant's markets whose close time has come, as the service itself. Each market is claimed, closed and given
 * its event in a transaction of its own, so several instances share the work, a crash leaves every market either done
 * or untouched, and a market that fails rolls back alone. A suspended tenant is frozen for this as it is for an admin:
 * its markets stay open until it is reactivated.
 */
export class CloseDueMarkets implements CloseDueMarketsUseCase {
  constructor(
    private readonly deps: UseCaseDeps,
    private readonly around: AroundClose = (_tenantId, work) => work(),
  ) {}

  async execute({ tenantId, limit, shouldStop }: CloseDueMarketsInput): Promise<CloseDueMarketsResult> {
    const { store, clock, logger } = this.deps;
    const tenant = await store.forTenant(tenantId);
    // Asked outside a transaction first: almost every time nothing is due.
    if (tenant === null || !(await tenant.repositories.markets.hasDue(clock.now()))) return { closed: 0, failed: 0, more: false };

    let closed = 0;
    // Left alone for the rest of the run, or the next claim would hand out the same market again.
    const failed: string[] = [];
    while (closed + failed.length < limit && !shouldStop?.()) {
      let claimed: string | undefined;
      try {
        const done = await this.closeNext(tenant, failed, (id) => (claimed = id));
        if (done === null) break;
        const { market, correlationId } = done;
        closed += 1;
        logger.info(
          { tenantId, marketId: market.id, correlationId, version: market.version, closeTime: market.closeTime.toISOString() },
          "Market closed at its close time",
        );
      } catch (error) {
        // Nothing claimed: it is not one market that fails.
        if (claimed === undefined) throw error;
        failed.push(claimed);
        logger.error({ tenantId, marketId: claimed, err: error }, "Closing a market at its close time failed; it stays open for the next run");
      }
    }
    return { closed, failed: failed.length, more: closed >= limit };
  }

  private closeNext(tenant: TenantStore, skip: readonly string[], onClaim: (marketId: string) => void) {
    const { clock, ids } = this.deps;
    return tenant.transaction(async (repositories): Promise<{ market: Market; correlationId: string } | null> => {
      if (await repositories.tenants.isSuspended(tenant.tenantId)) return null;
      const now = clock.now();
      const market = await repositories.markets.claimDue(now, skip);
      if (market === null) return null;
      onClaim(market.id);
      return this.around(tenant.tenantId, async () => {
        // No request is behind this close, so it starts a correlation of its own and is its own cause.
        const correlationId = ids.newId();
        const plan = planClose(this.deps, market, { userId: AUTO_CLOSE_ACTOR, correlationId, causationId: correlationId }, now);
        if (!(await writeTransition(repositories, market, plan, now))) throw new Error("The market changed although it was locked");
        return { market: plan.next, correlationId };
      });
    });
  }
}
