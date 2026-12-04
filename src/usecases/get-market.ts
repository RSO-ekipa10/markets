import type { Market } from "../domain/market.js";
import { NotFound, TenantNotReady } from "./errors.js";
import type { Store } from "./ports.js";
import { canSee } from "./support.js";
import type { GetMarketUseCase, MarketInput } from "./use-cases.js";

/**
 * Reads one market of the caller's tenant. When the caller's role may not see the market, the answer is the same 404 as
 * for an id that does not exist, so a trader cannot tell a draft from a missing market. Markets of other tenants are
 * never reachable through this tenant's store.
 */
export class GetMarket implements GetMarketUseCase {
  private readonly store: Store;

  constructor(store: Store) {
    this.store = store;
  }

  async execute({ actor, marketId }: MarketInput): Promise<Market> {
    const tenantStore = await this.store.forTenant(actor.tenantId);
    if (tenantStore === null) throw new TenantNotReady();

    const found = await tenantStore.repositories.markets.findById(marketId);
    if (found === null || !canSee(actor.role, found.status)) throw new NotFound();
    return found;
  }
}
