import { createHash, timingSafeEqual } from "node:crypto";
import { DomainError } from "./errors.js";
import { parseDateTime } from "./market.js";
import type { LinkType } from "./sharing.js";

// A share link: a random token that shows one market to the people its type lets in. Whoever holds the token has the
// link, so it is kept like a password: only its hash is stored, and nothing here puts a token into an error.

/** 32 random bytes in base64url without padding. */
export const SHARE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export const MAX_LINK_EMAILS = 50;
/** Active links one person may have to one market. Each one is an event for all services, and a row that stays for good unless it ends. */
export const MAX_ACTIVE_LINKS = 20;
/** Links one person may make to one market in 24 hours, ended ones included: otherwise revoking would make room without end. */
export const MAX_LINKS_A_DAY = 50;
export const LINK_DAY_MS = 24 * 3_600_000;
/** The longest address a mail server takes (RFC 5321). */
export const MAX_EMAIL_LENGTH = 254;
/**
 * A link that ended is deleted 30 days later, and the addresses on its list with it. Until then the list still shows what
 * became of it. An invite of the tenants service is kept as long.
 */
export const LINK_KEPT_AFTER_END_MS = 30 * 24 * 3_600_000;

export type ShareLink = Readonly<{
  id: string;
  tenantId: string;
  marketId: string;
  /** SHA-256 of the token as 64 lower-case hex digits. */
  tokenHash: string;
  type: LinkType;
  /** In lower case, each once; empty unless the type is "profiles". */
  emails: readonly string[];
  /** Subject of the identity provider. */
  createdBy: string;
  createdAt: Date;
  /** Null: the link does not expire. */
  expiresAt: Date | null;
  revokedAt: Date | null;
}>;

export type ShareLinkStatus = "active" | "expired" | "revoked";

// ---------------------------------------------------------------------------------------------------------------
// Token

export const hashShareToken = (token: string): string => createHash("sha256").update(token, "utf8").digest("hex");

/** Compares in constant time, so the answer's delay does not tell how much of a guess was right. */
export function sameTokenHash(one: string, other: string): boolean {
  const [a, b] = [Buffer.from(one), Buffer.from(other)];
  // timingSafeEqual throws on different lengths, and the length of a hash is no secret.
  return a.length === b.length && timingSafeEqual(a, b);
}

// ---------------------------------------------------------------------------------------------------------------
// Rules of a new link

/** Lower case makes two spellings of an address equal; the identity provider compares addresses the same way. */
const canonicalEmail = (address: string): string => address.trim().toLowerCase();

/** Good enough to catch a typo or a name in the list. That the address exists is proven by the caller's token later. */
const EMAIL = /^[^\s\p{Cc}\p{Cs}@<>()[\]\\,;:"]{1,64}@(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u;

function parseEmails(input: readonly string[] | undefined): string[] {
  if (input === undefined || input.length === 0 || input.length > MAX_LINK_EMAILS) {
    throw new DomainError("invalid_share_link", `A link of type profiles needs 1 to ${MAX_LINK_EMAILS} e-mail addresses`, "emails");
  }
  const addresses = input.map(canonicalEmail);
  const wrong = addresses.findIndex((address) => address.length > MAX_EMAIL_LENGTH || !EMAIL.test(address));
  if (wrong >= 0) throw new DomainError("invalid_share_link", "This is not an e-mail address", `emails.${wrong}`);
  return [...new Set(addresses)];
}

function parseExpiry(text: string, now: Date): Date {
  const expiresAt = parseDateTime(text);
  if (expiresAt === null) throw new DomainError("invalid_share_link", "expiresAt has to be an ISO 8601 date-time that includes a time zone", "expiresAt");
  if (expiresAt.getTime() <= now.getTime()) throw new DomainError("invalid_share_link", "expiresAt has to lie in the future", "expiresAt");
  return expiresAt;
}

export type NewShareLinkInput = Pick<ShareLink, "id" | "tenantId" | "marketId" | "tokenHash" | "type" | "createdBy"> & {
  now: Date;
  /** Required for the type "profiles" and refused for the others, where they would look like a restriction and be none. */
  emails?: readonly string[] | undefined;
  /** RFC 3339 date-time with a zone. */
  expiresAt?: string | undefined;
};

export function newShareLink({ now, emails, expiresAt, ...link }: NewShareLinkInput): ShareLink {
  if (link.type !== "profiles" && emails !== undefined) {
    throw new DomainError("invalid_share_link", "Only a link of type profiles takes e-mail addresses", "emails");
  }
  return {
    ...link,
    emails: link.type === "profiles" ? parseEmails(emails) : [],
    createdAt: now,
    expiresAt: expiresAt === undefined ? null : parseExpiry(expiresAt, now),
    revokedAt: null,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Reading a link

/** A revoked link stays revoked after its expiry. It expires at expiresAt itself. */
export function shareLinkStatus({ expiresAt, revokedAt }: Pick<ShareLink, "expiresAt" | "revokedAt">, now: Date): ShareLinkStatus {
  if (revokedAt !== null) return "revoked";
  return expiresAt !== null && expiresAt.getTime() <= now.getTime() ? "expired" : "active";
}

/** When the link stops working or did: at its revocation or its expiry, whichever comes first. Null: it has no end yet. */
export function endOfLink({ expiresAt, revokedAt }: Pick<ShareLink, "expiresAt" | "revokedAt">): Date | null {
  if (expiresAt === null || revokedAt === null) return expiresAt ?? revokedAt;
  return revokedAt.getTime() < expiresAt.getTime() ? revokedAt : expiresAt;
}

/** The e-mail claims of someone's token. */
export type EmailClaims = { email: string | null; emailVerified: boolean };

/** Whether the person is on the link's list. An address the identity provider has not verified could be anybody's. */
export const listsPerson = (link: Pick<ShareLink, "emails">, { email, emailVerified }: EmailClaims): boolean =>
  emailVerified && email !== null && link.emails.includes(canonicalEmail(email));
