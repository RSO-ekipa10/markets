import { newMarket } from "../domain/market.js";
import type { Market } from "../domain/market.js";
import { guardDomain } from "./errors.js";
import type { MarketRulesSource, UseCaseDeps } from "./ports.js";
import { requireActiveTenant, requireTenantAdmin } from "./support.js";
import type { CreateMarketInput, CreateMarketUseCase } from "./use-cases.js";

/**
 * Stores a draft, which only the tenant's admins can see. The limits are read from the rules source on every call, so
 * a changed limit holds for the next request without a restart.
 */
export class CreateMarket implements CreateMarketUseCase {
  constructor(
    private readonly deps: UseCaseDeps,
    private readonly rules: MarketRulesSource,
  ) {}

  async execute({ actor, ...terms }: CreateMarketInput): Promise<Market> {
    const { store, clock, ids, logger } = this.deps;
    // Role, then tenant, then the input: the order of the refusals tells a caller nothing about the other two.
    requireTenantAdmin(actor.role);
    const tenantStore = await requireActiveTenant(store, actor.tenantId);

    const draft = guardDomain(() =>
      newMarket({ ...terms, id: ids.newId(), tenantId: actor.tenantId, createdBy: actor.userId, now: clock.now() }, this.rules.current()),
    );
    await tenantStore.transaction(({ markets }) => markets.insert(draft));

    logger.info({ tenantId: draft.tenantId, marketId: draft.id, correlationId: actor.correlationId }, "Market created as a draft");
    return draft;
  }
}
