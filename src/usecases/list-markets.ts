import type { Market } from "../domain/market.js";
import { TenantNotReady } from "./errors.js";
import type { Store } from "./ports.js";
import { readPage, visibleStatuses } from "./support.js";
import type { PageOf } from "./support.js";
import type { ListMarketsInput, ListMarketsUseCase } from "./use-cases.js";

/**
 * Lists the markets of the caller's tenant, newest first. The role and the status filter are checked before the store
 * is touched, so a trader who asks for draft or opening markets gets a 403 even when the tenant is not set up yet.
 */
export class ListMarkets implements ListMarketsUseCase {
  private readonly store: Store;

  constructor(store: Store) {
    this.store = store;
  }

  async execute(input: ListMarketsInput): Promise<PageOf<Market>> {
    const { actor, status } = input;
    const statuses = visibleStatuses(actor.role, status);

    const tenantStore = await this.store.forTenant(actor.tenantId);
    if (tenantStore === null) throw new TenantNotReady();
    const { markets } = tenantStore.repositories;

    return readPage(
      input,
      (rowCount, beforeId) => markets.list({ statuses, limit: rowCount, beforeId }),
      ({ id }) => id,
    );
  }
}
