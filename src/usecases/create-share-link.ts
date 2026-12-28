import { shareLinkCreatedEvent } from "../domain/events.js";
import type { Market } from "../domain/market.js";
import { MAX_ACTIVE_LINKS, MAX_LINKS_A_DAY, hashShareToken, newShareLink } from "../domain/share-link.js";
import { sharingRefusal } from "../domain/sharing.js";
import type { LinkType } from "../domain/sharing.js";
import { Conflict, Forbidden, guardDomain, invalidState } from "./errors.js";
import type { Actor, ShareLinkDeps, ShareLinkLimits } from "./ports.js";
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

const TOO_MANY: Record<keyof ShareLinkLimits, string> = {
  active: `You already have ${MAX_ACTIVE_LINKS} active links to this market; revoke one to make another`,
  lastDay: `You have made ${MAX_LINKS_A_DAY} links to this market in the last 24 hours; try again later`,
};

/**
 * Makes a share link and returns its token, which is stored nowhere: the database gets the hash. Link and event are
 * written in one transaction, which also counts the links the caller has already, so that no number of requests at the
 * same time gets past the limits. Neither the token nor an address goes into the log.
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
      const exceeded = await shareLinks.exceededLimit(link, { active: MAX_ACTIVE_LINKS, lastDay: MAX_LINKS_A_DAY });
      if (exceeded !== null) throw new Conflict("too_many_share_links", TOO_MANY[exceeded]);
      await shareLinks.insert(link);
      await outbox.add(outboxMessage("ShareLinkCreated", event, market.id, now));
    });

    logger.info({ tenantId: link.tenantId, marketId: link.marketId, shareLinkId: link.id, linkType: type, correlationId: actor.correlationId }, "Share link created");
    return { link: viewOf(link, now), token };
  }
}
