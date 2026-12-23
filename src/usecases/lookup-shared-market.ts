import type { MarketStatus } from "../domain/market.js";
import { listsPerson } from "../domain/share-link.js";
import type { ShareLink } from "../domain/share-link.js";
import { ShareLinkNotPermitted } from "./errors.js";
import type { NextAction } from "./errors.js";
import type { Clock, Store } from "./ports.js";
import { openShareLink } from "./share-support.js";
import type { LookupSharedMarketInput, LookupSharedMarketUseCase, SharedMarket, Visitor } from "./use-cases.js";

/** By this token. Someone who belongs to several organizations may be a member with another one. */
const isMember = (link: ShareLink, visitor: Visitor): boolean => visitor.role !== null && visitor.tenantId === link.tenantId;

function shows(link: ShareLink, visitor: Visitor | null): boolean {
  if (link.type === "everyone") return true;
  if (visitor === null) return false;
  return link.type === "members" ? isMember(link, visitor) : listsPerson(link, visitor);
}

function nextFor(link: ShareLink, visitor: Visitor | null, status: MarketStatus, isSuspended: boolean): NextAction[] {
  // Also for a suspended organization: its members can still read the market.
  if (visitor === null) return ["sign_in"];
  // tenants would refuse the join and trading the order.
  if (isSuspended) return [];
  if (!isMember(link, visitor)) return ["join"];
  return status === "open" ? ["trade"] : [];
}

/**
 * What someone who opens a share link gets to see, before they belong to the organization or have signed in at all. The
 * token alone decides whether there is a link; the caller's own token decides whether the link is meant for them.
 */
export class LookupSharedMarket implements LookupSharedMarketUseCase {
  constructor(private readonly deps: { store: Store; clock: Clock }) {}

  async execute({ token, visitor }: LookupSharedMarketInput): Promise<SharedMarket> {
    const { store, clock } = this.deps;
    const { link, market } = await openShareLink(store, token, clock.now());
    const { tenants } = store.repositories;

    if (!shows(link, visitor)) {
      if (visitor === null) throw new ShareLinkNotPermitted(["sign_in"]);
      if (link.type === "profiles") throw new ShareLinkNotPermitted([]);
      throw new ShareLinkNotPermitted(["switch_organization"], await tenants.displayNameOf(link.tenantId));
    }
    return {
      linkType: link.type,
      market: { id: market.id, question: market.question, status: market.status, closeTime: market.closeTime },
      organization: { alias: link.tenantId, name: await tenants.displayNameOf(link.tenantId) },
      next: nextFor(link, visitor, market.status, await tenants.isSuspended(link.tenantId)),
    };
  }
}
