import { describe, expect, it } from "vitest";
import { randomIds, randomShareTokens, systemClock } from "../../src/adapters/system.js";
import { SHARE_TOKEN_PATTERN } from "../../src/domain/share-link.js";

const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe("systemClock", () => {
  it("gives a fresh Date on every call, never earlier than the one before", () => {
    const start = Date.now();
    const [a, b] = [systemClock.now(), systemClock.now()] as const;

    expect(a).not.toBe(b);
    expect(a.getTime()).toBeGreaterThanOrEqual(start);
    expect(b.getTime()).toBeGreaterThanOrEqual(a.getTime());
  });
});

describe("randomIds", () => {
  it("makes UUIDv7 ids that differ and sort by creation time", async () => {
    const earlier = randomIds.newId();
    await sleep(3);
    const later = randomIds.newId();

    expect(earlier).toMatch(UUID_V7);
    expect(later).toMatch(UUID_V7);
    expect(later).not.toBe(earlier);
    // The leading 48 bits are the Unix time in milliseconds. The market list is ordered by id, newest first, and its
    // cursor compares ids, so a later id has to sort after an earlier one.
    expect(later > earlier).toBe(true);
  });

  it("does not repeat an id within a burst", () => {
    const burst = new Set<string>();
    for (let i = 0; i < 500; i += 1) burst.add(randomIds.newId());

    expect(burst.size).toBe(500);
  });
});

describe("randomShareTokens", () => {
  it("makes 32 bytes in base64url, never the same twice and never in a row", () => {
    const tokens = Array.from({ length: 500 }, () => randomShareTokens.newToken());

    for (const token of tokens) {
      expect(token).toMatch(SHARE_TOKEN_PATTERN);
      expect(Buffer.from(token, "base64url")).toHaveLength(32);
    }
    expect(new Set(tokens).size).toBe(500);
    // Ids made from the time start alike; a secret must not.
    expect(new Set(tokens.map((token) => token.slice(0, 6))).size).toBeGreaterThan(490);
  });
});
