import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { DomainError } from "../../src/domain/errors.js";
import { MAX_LINK_EMAILS, endOfLink, hashShareToken, listsPerson, newShareLink, sameTokenHash, shareLinkStatus } from "../../src/domain/share-link.js";
import type { NewShareLinkInput } from "../../src/domain/share-link.js";

const NOW = new Date("2026-11-01T10:00:00.000Z");
const TOKEN = "abcDEF123_-".padEnd(43, "x");

const input = (changes: Partial<NewShareLinkInput> = {}): NewShareLinkInput => ({
  id: "00000000-0000-7000-8000-000000000021",
  tenantId: "018f3c1e-7a00-7000-8000-0000000000aa",
  marketId: "00000000-0000-7000-8000-000000000011",
  tokenHash: hashShareToken(TOKEN),
  type: "everyone",
  createdBy: "trader-1",
  now: NOW,
  ...changes,
});
const profiles = (emails: string[] | undefined, changes: Partial<NewShareLinkInput> = {}) => newShareLink(input({ type: "profiles", emails, ...changes }));

/** Runs `attempt`, which has to break a rule, and returns the DomainError it throws. */
function thrown(attempt: () => unknown): DomainError {
  try {
    attempt();
  } catch (error) {
    if (error instanceof DomainError) return error;
    throw error;
  }
  throw new Error("expected a DomainError");
}

describe("the token's hash", () => {
  it("is the SHA-256 of the token's text in hex", () => {
    expect(hashShareToken(TOKEN)).toBe(createHash("sha256").update(TOKEN).digest("hex"));
    expect(hashShareToken(TOKEN)).toMatch(/^[0-9a-f]{64}$/);
  });

  it("equals itself and nothing else, whatever the length", () => {
    const hash = hashShareToken(TOKEN);
    expect(sameTokenHash(hash, hashShareToken(TOKEN))).toBe(true);
    expect(sameTokenHash(hash, hashShareToken(`${TOKEN}x`))).toBe(false);
    expect(sameTokenHash(hash, hash.slice(1))).toBe(false);
    expect(sameTokenHash(hash, "")).toBe(false);
  });
});

describe("newShareLink", () => {
  it("makes an active link without addresses that does not expire", () => {
    const { now: _now, ...given } = input();
    expect(newShareLink(input())).toEqual({ ...given, emails: [], createdAt: NOW, expiresAt: null, revokedAt: null });
  });

  it("trims the addresses, puts them in lower case and keeps each once", () => {
    expect(profiles([" Ana.Novak@Example.TEST ", "ana.novak@example.test", "marko+chance@mail.example.test"]).emails).toEqual([
      "ana.novak@example.test",
      "marko+chance@mail.example.test",
    ]);
  });

  it("takes 1 to 50 addresses", () => {
    const addresses = (count: number) => Array.from({ length: count }, (_, n) => `person-${n}@example.test`);
    expect(profiles(addresses(1)).emails).toHaveLength(1);
    expect(profiles(addresses(MAX_LINK_EMAILS)).emails).toHaveLength(MAX_LINK_EMAILS);
    for (const emails of [undefined, [], addresses(MAX_LINK_EMAILS + 1)]) {
      expect(thrown(() => profiles(emails))).toMatchObject({ code: "invalid_share_link", field: "emails" });
    }
  });

  it.each([
    ["no @", "ana.example.test"],
    ["two of them", "ana@home@example.test"],
    ["no dot in the domain", "ana@localhost"],
    ["a domain that ends in a dot", "ana@example."],
    ["a label that starts with a dash", "ana@-example.test"],
    ["a name before the address", "Ana <ana@example.test>"],
    ["a space inside", "ana novak@example.test"],
    ["two addresses in one", "ana@example.test,eva@example.test"],
    ["65 characters before the @", `${"a".repeat(65)}@example.test`],
    ["255 characters", `a@${"b.".repeat(125)}test`.padEnd(255, "t")],
    // PostgreSQL takes neither, and its refusal would be a 500.
    ["a zero byte", "ana\u0000@example.test"],
    ["half of a surrogate pair", "ana\ud83d@example.test"],
  ])("refuses an address with %s, names its place and does not repeat it", (_what, address) => {
    const error = thrown(() => profiles(["eva@example.test", address]));
    expect(error).toMatchObject({ code: "invalid_share_link", field: "emails.1" });
    expect(error.message).not.toContain("ana");
  });

  it.each(["members", "everyone"] as const)("refuses addresses, even an empty list, for the type %s", (type) => {
    for (const emails of [["ana@example.test"], []]) {
      expect(thrown(() => newShareLink(input({ type, emails })))).toMatchObject({ code: "invalid_share_link", field: "emails" });
    }
  });

  it("expires at the given time, which needs a zone and has to lie ahead", () => {
    expect(newShareLink(input({ expiresAt: "2026-11-01T11:00:00.001+01:00" })).expiresAt).toEqual(new Date("2026-11-01T10:00:00.001Z"));
    for (const expiresAt of ["2026-11-01T10:00:00Z", "2026-10-31T10:00:00Z", "2026-11-02T10:00:00", "2026-11-31T10:00:00Z", "tomorrow", ""]) {
      expect(thrown(() => newShareLink(input({ expiresAt }))), expiresAt).toMatchObject({ code: "invalid_share_link", field: "expiresAt" });
    }
  });
});

describe("shareLinkStatus", () => {
  const soon = new Date(NOW.getTime() + 1);

  it("is expired from expiresAt on, and revoked for good once revoked", () => {
    expect(shareLinkStatus({ expiresAt: null, revokedAt: null }, NOW)).toBe("active");
    expect(shareLinkStatus({ expiresAt: soon, revokedAt: null }, NOW)).toBe("active");
    expect(shareLinkStatus({ expiresAt: NOW, revokedAt: null }, NOW)).toBe("expired");
    expect(shareLinkStatus({ expiresAt: soon, revokedAt: NOW }, NOW)).toBe("revoked");
    expect(shareLinkStatus({ expiresAt: NOW, revokedAt: NOW }, soon)).toBe("revoked");
  });
});

describe("endOfLink", () => {
  const later = new Date(NOW.getTime() + 1);

  it("is the expiry or the revocation, whichever comes first, and null for a link without either", () => {
    expect(endOfLink({ expiresAt: null, revokedAt: null })).toBeNull();
    expect(endOfLink({ expiresAt: later, revokedAt: null })).toEqual(later);
    expect(endOfLink({ expiresAt: null, revokedAt: NOW })).toEqual(NOW);
    expect(endOfLink({ expiresAt: later, revokedAt: NOW })).toEqual(NOW);
    // A link can be revoked after it has expired, and that does not keep it longer.
    expect(endOfLink({ expiresAt: NOW, revokedAt: later })).toEqual(NOW);
  });
});

describe("listsPerson", () => {
  const link = profiles(["ana@example.test"]);

  it("finds a verified address in any letter case", () => {
    expect(listsPerson(link, { email: "Ana@Example.Test", emailVerified: true })).toBe(true);
  });

  it.each([
    ["an address that is not verified", { email: "ana@example.test", emailVerified: false }],
    ["another address", { email: "eva@example.test", emailVerified: true }],
    ["part of the address", { email: "ana@example", emailVerified: true }],
    ["no address", { email: null, emailVerified: true }],
    ["an empty address", { email: "", emailVerified: true }],
  ])("does not find %s", (_what, claims) => {
    expect(listsPerson(link, claims)).toBe(false);
  });

  it("finds nobody on a link of another type", () => {
    expect(listsPerson(newShareLink(input()), { email: "ana@example.test", emailVerified: true })).toBe(false);
  });
});
