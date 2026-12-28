import { newMarket } from "../domain/market.js";
import type { Market } from "../domain/market.js";
import { DailyLimitReached, guardDomain } from "./errors.js";
import type { DailyLimitsSource, MarketRulesSource, UseCaseDeps } from "./ports.js";
import { requireActiveTenant, requireTenantAdmin } from "./support.js";
import type { CreateMarketInput, CreateMarketUseCase } from "./use-cases.js";

/**
 * Stores a draft, which only the tenant's admins can see. The limits are read from the rules source on every call, so
 * a changed limit holds for the next request without a restart. The number of markets a day is limited because all
 * tenants share the disk and the event stream, and a draft costs nothing. It is counted in the transaction that inserts
 * the draft, so that no number of requests at the same time gets past it.
 */
export class CreateMarket implements CreateMarketUseCase {
  constructor(
    private readonly deps: UseCaseDeps,
    private readonly rules: MarketRulesSource & DailyLimitsSource,
  ) {}

  async execute({ actor, ...terms }: CreateMarketInput): Promise<Market> {
    const { store, clock, ids, logger } = this.deps;
    // Role, then tenant, then the input: the order of the refusals tells a caller nothing about the other two.
    requireTenantAdmin(actor.role);
    const tenantStore = await requireActiveTenant(store, actor.tenantId);

    const now = clock.now();
    const draft = guardDomain(() =>
      newMarket({ ...terms, id: ids.newId(), tenantId: actor.tenantId, createdBy: actor.userId, now }, this.rules.current()),
    );
    const { markets: max } = this.rules.dailyLimits();
    await tenantStore.transaction(async ({ markets }) => {
      const roomAt = await markets.roomAfter(max, now);
      if (roomAt !== null) {
        throw new DailyLimitReached("market_limit_reached", `This organization has made ${max} markets in the last 24 hours; try again later`, { now, roomAt });
      }
      await markets.insert(draft);
    });

    logger.info({ tenantId: draft.tenantId, marketId: draft.id, correlationId: actor.correlationId }, "Market created as a draft");
    return draft;
  }
}
