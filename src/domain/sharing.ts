import { DomainError } from "./errors.js";

// Who may share a market by link, and with whom. The creator decides it with the other terms of the market.

export const WHO_MAY_SHARE = ["none", "admins", "members"] as const;
export type WhoMayShare = (typeof WHO_MAY_SHARE)[number];

/**
 * Whom a link lets in: members of the organization, the owners of listed e-mail addresses, or everyone who holds it.
 * A policy lists its types in this order.
 */
export const LINK_TYPES = ["members", "profiles", "everyone"] as const;
export type LinkType = (typeof LINK_TYPES)[number];

export type SharingPolicy = Readonly<{ whoMayShare: WhoMayShare; linkTypes: readonly LinkType[] }>;

/** Of a market made without a policy, and of every market older than the policies: nobody outside gets in. */
export const DEFAULT_SHARING: SharingPolicy = { whoMayShare: "members", linkTypes: ["members"] };

/** A policy as a request or a database row has it. */
export type SharingInput = { whoMayShare?: string | undefined; linkTypes?: readonly string[] | undefined };

const linkTypeOf = (value: string): LinkType | undefined => LINK_TYPES.find((known) => known === value);

/**
 * Fills in the default of a missing field and refuses an unknown value. Repeated types count once, so two requests
 * that mean the same are stored the same.
 */
export function parseSharing(input: SharingInput = {}): SharingPolicy {
  const { whoMayShare = DEFAULT_SHARING.whoMayShare, linkTypes = DEFAULT_SHARING.linkTypes } = input;
  const who = WHO_MAY_SHARE.find((known) => known === whoMayShare);
  if (who === undefined) throw new DomainError("invalid_sharing", `whoMayShare has to be one of: ${WHO_MAY_SHARE.join(", ")}`, "sharing.whoMayShare");
  if (linkTypes.some((type) => linkTypeOf(type) === undefined)) {
    throw new DomainError("invalid_sharing", `linkTypes can only hold: ${LINK_TYPES.join(", ")}`, "sharing.linkTypes");
  }
  return { whoMayShare: who, linkTypes: LINK_TYPES.filter((type) => linkTypes.includes(type)) };
}

/** What stands in the way of a new link: the caller may not share this market at all, or not with this type of link. */
export type SharingRefusal = "caller" | "link_type";

export function sharingRefusal(policy: SharingPolicy, caller: { isAdmin: boolean }, type: LinkType): SharingRefusal | null {
  const callerMay = policy.whoMayShare === "members" || (policy.whoMayShare === "admins" && caller.isAdmin);
  if (!callerMay) return "caller";
  return policy.linkTypes.includes(type) ? null : "link_type";
}
