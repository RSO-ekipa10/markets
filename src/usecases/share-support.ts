import type { Market } from "../domain/market.js";
import { hashShareToken, sameTokenHash, shareLinkStatus } from "../domain/share-link.js";
import type { ShareLink } from "../domain/share-link.js";
import { NotFound } from "./errors.js";
import type { Actor, Store, TenantStore } from "./ports.js";
import { canSee } from "./support.js";
import type { ShareLinkView } from "./use-cases.js";

export function viewOf({ tokenHash: _secret, ...link }: ShareLink, now: Date): ShareLinkView {
  return { ...link, status: shareLinkStatus(link, now) };
}

/** The market whose links the caller works with. One that is not visible to the caller's role does not exist. */
export async function visibleMarket(tenant: TenantStore, actor: Actor, marketId: string): Promise<Market> {
  const market = await tenant.repositories.markets.findById(marketId);
  if (market === null || !canSee(actor.role, market.status)) throw new NotFound();
  return market;
}

/** Same words for a link that never was, has expired or was revoked: the answer is no help to someone who tries tokens. */
const opensNothing = (): NotFound => new NotFound("No valid share link has this token");

/** The link of a token together with its market, for whoever brings the token. */
export async function openShareLink(store: Store, token: string, now: Date): Promise<{ link: ShareLink; market: Market }> {
  const tokenHash = hashShareToken(token);
  const link = await store.repositories.shareLinkIndex.findByTokenHash(tokenHash);
  if (link === null || !sameTokenHash(link.tokenHash, tokenHash) || shareLinkStatus(link, now) !== "active") throw opensNothing();

  const tenant = await store.forTenant(link.tenantId);
  const market = (await tenant?.repositories.markets.findById(link.marketId)) ?? null;
  // A link shows what a trader of the organization may see, never a draft.
  if (market === null || !canSee("trader", market.status)) throw opensNothing();
  return { link, market };
}
