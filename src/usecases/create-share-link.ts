import { shareLinkCreatedEvent } from "../domain/events.js";
import type { Market } from "../domain/market.js";
import { hashShareToken, newShareLink } from "../domain/share-link.js";
import { sharingRefusal } from "../domain/sharing.js";
import type { LinkType } from "../domain/sharing.js";
import { Forbidden, guardDomain, invalidState } from "./errors.js";
import type { Actor, ShareLinkDeps } from "./ports.js";
import { viewOf, visibleMarket } from "./share-support.js";
import { canSee, eventContext, outboxMessage, requireActiveTenant } from "./support.js";
import type { CreateShareLinkInput, CreateShareLinkUseCase, CreatedShareLink } from "./use-cases.js";

function requireShareable(market: Market, actor: Actor, type: LinkType): void {
  const refusal = sharingRefusal(market.sharing, { isAdmin: actor.role === "tenant-admin" }, type);
  if (refusal === "caller") throw new Forbidden("The sharing policy of this market does not let you share it");
  if (refusal === "link_type") throw new Forbidden(`The sharing policy of this market has no links of type ${type}`);
  // Nobody outside the admins may know about it yet.
  if (!canSee("trader", market.status)) throw invalidState(`A market that is ${market.status} cannot be shared yet`);
}

/**
 * Makes a share link and returns its token, which is stored nowhere: the database gets the hash. Link and event are
 * written in one transaction. Neither the token nor an address goes into the log.
 */
export class CreateShareLink implements CreateShareLinkUseCase {
  constructor(private readonly deps: ShareLinkDeps) {}

  async execute({ actor, marketId, type, emails, expiresAt }: CreateShareLinkInput): Promise<CreatedShareLink> {
    const { store, clock, ids, tokens, logger } = this.deps;
    const tenant = await requireActiveTenant(store, actor.tenantId);
    const market = await visibleMarket(tenant, actor, marketId);
    requireShareable(market, actor, type);

    const now = clock.now();
    const token = tokens.newToken();
    const link = guardDomain(() =>
      newShareLink({
        id: ids.newId(), tenantId: tenant.tenantId, marketId: market.id, tokenHash: hashShareToken(token),
        type, emails, expiresAt, createdBy: actor.userId, now,
      }),
    );
    const event = shareLinkCreatedEvent(link, eventContext(this.deps, actor, now));
    await tenant.transaction(async ({ shareLinks, outbox }) => {
      await shareLinks.insert(link);
      await outbox.add(outboxMessage("ShareLinkCreated", event, market.id, now));
    });

    logger.info({ tenantId: link.tenantId, marketId: link.marketId, shareLinkId: link.id, linkType: type, correlationId: actor.correlationId }, "Share link created");
    return { link: viewOf(link, now), token };
  }
}
