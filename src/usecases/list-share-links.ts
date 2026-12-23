import type { Clock, Store } from "./ports.js";
import { viewOf, visibleMarket } from "./share-support.js";
import { readPage, requireTenantStore } from "./support.js";
import type { PageOf } from "./support.js";
import type { ListShareLinksInput, ListShareLinksUseCase, ShareLinkView } from "./use-cases.js";

/**
 * An admin sees all links of a market, a trader the own ones: the others may list addresses of people the trader does
 * not know.
 */
export class ListShareLinks implements ListShareLinksUseCase {
  constructor(private readonly deps: { store: Store; clock: Clock }) {}

  async execute({ actor, marketId, ...paging }: ListShareLinksInput): Promise<PageOf<ShareLinkView>> {
    const tenant = await requireTenantStore(this.deps.store, actor.tenantId);
    const market = await visibleMarket(tenant, actor, marketId);
    const createdBy = actor.role === "tenant-admin" ? null : actor.userId;

    const { items, nextCursor } = await readPage(
      paging,
      (limit, beforeId) => tenant.repositories.shareLinks.list({ marketId: market.id, createdBy, limit, beforeId }),
      (link) => link.id,
    );
    const now = this.deps.clock.now();
    return { items: items.map((link) => viewOf(link, now)), nextCursor };
  }
}
