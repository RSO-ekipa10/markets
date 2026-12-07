import type { Market } from "../domain/market.js";
import type { Store } from "./ports.js";
import { readPage, requireTenantStore, visibleStatuses } from "./support.js";
import type { PageOf } from "./support.js";
import type { ListMarketsInput, ListMarketsUseCase } from "./use-cases.js";

/**
 * Lists the markets of the caller's tenant, newest first. Role and status filter are checked before the store is
 * asked, so a trader who wants draft or opening markets gets a 403 even while the tenant is not set up.
 */
export class ListMarkets implements ListMarketsUseCase {
  constructor(private readonly store: Store) {}

  async execute(input: ListMarketsInput): Promise<PageOf<Market>> {
    const statuses = visibleStatuses(input.actor.role, input.status);
    const { repositories } = await requireTenantStore(this.store, input.actor.tenantId);

    return readPage(
      input,
      (size, beforeId) => repositories.markets.list({ statuses, limit: size, beforeId }),
      (market) => market.id,
    );
  }
}
