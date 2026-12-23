import { shareLinkRevokedEvent } from "../domain/events.js";
import { NotFound } from "./errors.js";
import type { UseCaseDeps } from "./ports.js";
import { eventContext, outboxMessage, requireTenantStore } from "./support.js";
import type { RevokeShareLinkInput, RevokeShareLinkUseCase } from "./use-cases.js";

/**
 * Takes a link back; from then on its token opens nothing. Also in a suspended tenant, which must be able to close a
 * door. Of two calls at once one revokes the link and writes the event, and the other finds the work done.
 */
export class RevokeShareLink implements RevokeShareLinkUseCase {
  constructor(private readonly deps: UseCaseDeps) {}

  async execute({ actor, marketId, linkId }: RevokeShareLinkInput): Promise<void> {
    const { store, clock, logger } = this.deps;
    const tenant = await requireTenantStore(store, actor.tenantId);
    const link = await tenant.repositories.shareLinks.findById(linkId);
    const mayRevoke = link !== null && (actor.role === "tenant-admin" || link.createdBy === actor.userId);
    // Another trader's link is answered like one that does not exist, as the list hides it too.
    if (!mayRevoke || link.marketId !== marketId) throw new NotFound("There is no such share link");

    const now = clock.now();
    const event = shareLinkRevokedEvent(link, actor.userId, eventContext(this.deps, actor, now));
    const revoked = await tenant.transaction(async ({ shareLinks, outbox }) => {
      const first = await shareLinks.revoke(link.id, now);
      if (first) await outbox.add(outboxMessage("ShareLinkRevoked", event, link.marketId, now));
      return first;
    });
    if (revoked) logger.info({ tenantId: tenant.tenantId, marketId, shareLinkId: link.id, correlationId: actor.correlationId }, "Share link revoked");
  }
}
