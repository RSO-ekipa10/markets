import { listsPerson } from "../domain/share-link.js";
import type { ShareLink } from "../domain/share-link.js";
import type { Clock, Store } from "./ports.js";
import { openShareLink } from "./share-support.js";
import type { AdmitShareLinkInput, AdmitShareLinkUseCase, ShareLinkAdmission } from "./use-cases.js";

function decide(link: ShareLink, { userEmail: email, emailVerified }: AdmitShareLinkInput): ShareLinkAdmission["decision"] {
  if (link.type === "everyone") return "join";
  if (link.type === "members") return "members_only";
  return listsPerson(link, { email, emailVerified }) ? "join" : "denied";
}

/**
 * Whether the person tenants asks about may join the organization through the link. It only reads, so tenants may
 * repeat it. A suspended tenant is not refused here: tenants knows the status first and refuses the join itself, and a
 * refusal would look to it like an outage of this service.
 */
export class AdmitShareLink implements AdmitShareLinkUseCase {
  constructor(private readonly deps: { store: Store; clock: Clock }) {}

  async execute(input: AdmitShareLinkInput): Promise<ShareLinkAdmission> {
    const { link, market } = await openShareLink(this.deps.store, input.token, this.deps.clock.now());
    return { decision: decide(link, input), linkType: link.type, tenantId: link.tenantId, marketId: market.id };
  }
}
