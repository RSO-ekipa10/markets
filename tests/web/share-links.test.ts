import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashShareToken } from "../../src/domain/share-link.js";
import { changeTenantStatus } from "../support/core.js";
import { TENANT_A, TENANT_B } from "../support/fakes.js";
import { SHARED_WITH_ALL, asAdmin, asPlatformAdmin, asService, asTrader, call, createHarness, draftMarket, expectContract, openedMarket, shareLink } from "../support/harness.js";
import type { Answer, CallOptions, Harness } from "../support/harness.js";
import { AUDIENCE, INTERNAL_AUDIENCE } from "../support/tokens.js";
import type { TokenOptions } from "../support/tokens.js";

const LINKS = "/v1/markets/{id}/share-links";
const LINK = "/v1/markets/{id}/share-links/{linkId}";
const LOOKUP = "/v1/shared-markets/lookup";
const ADMISSION = "/v1/internal/share-links/admission";
const UNKNOWN_TOKEN = "u".repeat(43);

let h: Harness;
let market: Record<string, any>;
beforeAll(async () => {
  h = await createHarness();
  market = await openedMarket(h, asAdmin(), SHARED_WITH_ALL);
});
afterAll(async () => {
  await h.app.close();
});

const linksUrl = (id: unknown = market["id"]) => `/v1/markets/${String(id)}/share-links`;
const lookUp = (token: unknown, options: CallOptions = { token: null }) => call(h, "POST", LOOKUP, { ...options, body: { token } });
const admit = (token: unknown, options: CallOptions = { token: asService() }) =>
  call(h, "POST", ADMISSION, { body: { token, userEmail: null, emailVerified: false }, ...options });
const withEmail = (token: TokenOptions, email: string, verified: unknown = true): TokenOptions => ({ ...token, claims: { email, email_verified: verified } });
const fieldsOf = (answer: Answer): string[] => (answer.body?.["errors"] as Array<{ field: string }>).map(({ field }) => field);

describe("POST /v1/markets/{id}/share-links", () => {
  it("answers 201 with the token, the path for people with the token after the #, and a Location without it", async () => {
    const answer = await call(h, "POST", linksUrl(), { token: asTrader("trader-7"), body: { type: "profiles", emails: ["Ana@Example.test"], expiresAt: "2027-01-01T00:00:00+01:00" } });

    expect(answer.status).toBe(201);
    expectContract(LINKS, "POST", answer);
    const { id, token, urlPath } = answer.body ?? {};
    expect(answer.body).toEqual({
      id,
      marketId: market["id"],
      type: "profiles",
      status: "active",
      emails: ["ana@example.test"],
      createdBy: "trader-7",
      createdAt: h.core.clock.now().toISOString(),
      expiresAt: "2026-12-31T23:00:00.000Z",
      revokedAt: null,
      token,
      urlPath,
    });
    expect(urlPath).toBe(`/share#${token}`);
    expect(answer.headers["location"]).toBe(`${linksUrl()}/${id}`);
    expect(h.core.store.snapshot().shareLinks.at(-1)?.tokenHash).toBe(hashShareToken(token as string));
  });

  it.each<[string, Record<string, unknown>, string]>([
    ["no type", {}, "type"],
    ["an unknown type", { type: "friends" }, "type"],
    ["an unknown field", { type: "everyone", maxUses: 1 }, "maxUses"],
    ["one address instead of a list", { type: "profiles", emails: "ana@example.test" }, "emails"],
    ["an address that is a number", { type: "profiles", emails: [7] }, "emails.0"],
    ["an address that is none", { type: "profiles", emails: ["ana@example.test", "eva"] }, "emails.1"],
    ["addresses for everyone", { type: "everyone", emails: ["ana@example.test"] }, "emails"],
    ["an expiry without a zone", { type: "everyone", expiresAt: "2027-01-01T00:00:00" }, "expiresAt"],
    ["an expiry in the past", { type: "everyone", expiresAt: "2026-01-01T00:00:00Z" }, "expiresAt"],
  ])("answers 400 for %s and names the field", async (_what, body, field) => {
    const answer = await call(h, "POST", linksUrl(), { body });

    expect(answer.status).toBe(400);
    expect(fieldsOf(answer)).toEqual([field]);
    expectContract(LINKS, "POST", answer);
  });

  it("answers 403 where the policy forbids it, 409 for a draft and 404 for a market the caller cannot see", async () => {
    const members = await openedMarket(h);
    const draft = await draftMarket(h);
    const refusals: Array<[number, string, Answer]> = [
      [403, "forbidden", await call(h, "POST", linksUrl(members["id"]), { body: { type: "everyone" } })],
      [409, "invalid_state", await call(h, "POST", linksUrl(draft["id"]), { body: { type: "members" } })],
      [404, "not_found", await call(h, "POST", linksUrl(draft["id"]), { token: asTrader(), body: { type: "members" } })],
      [404, "not_found", await call(h, "POST", linksUrl(UNKNOWN_ID), { body: { type: "members" } })],
      [400, "validation_failed", await call(h, "POST", linksUrl("not-a-uuid"), { body: { type: "members" } })],
    ];
    for (const [status, code, answer] of refusals) {
      expect(answer.status).toBe(status);
      expect(answer.body).toMatchObject({ code });
      expectContract(LINKS, "POST", answer);
    }
  });

  it("answers 409 too_many_share_links for one link more than a person may have", async () => {
    const shared = await openedMarket(h, asAdmin(), SHARED_WITH_ALL);
    const make = () => call(h, "POST", linksUrl(shared["id"]), { token: asTrader(), body: { type: "everyone" } });
    for (let n = 1; n <= 20; n += 1) expect((await make()).status).toBe(201);

    const answer = await make();

    expect(answer.status).toBe(409);
    expect(answer.body).toMatchObject({ type: "urn:chance:problem:too-many-share-links", code: "too_many_share_links" });
    expectContract(LINKS, "POST", answer);
  });

  it("answers 429 share_link_limit_reached with Retry-After when a person has made as many as a day allows", async () => {
    const [shared, other] = [await openedMarket(h, asAdmin(), SHARED_WITH_ALL), await openedMarket(h, asAdmin(), SHARED_WITH_ALL)];
    const make = (market: typeof shared) => call(h, "POST", linksUrl(market["id"]), { token: asTrader("trader-counted"), body: { type: "everyone" } });
    expect((await make(shared)).status).toBe(201);

    // The other tests of this file share the service.
    const usual = h.core.rules.get();
    h.core.rules.set({ ...usual, dailyLimits: { ...usual.dailyLimits, shareLinks: 1 } });
    const answer = await make(other).finally(() => h.core.rules.set(usual));

    expect(answer.status).toBe(429);
    expect(answer.headers["retry-after"]).toBe(String(24 * 3600));
    expect(answer.body).toMatchObject({ type: "urn:chance:problem:share-link-limit-reached", code: "share_link_limit_reached" });
    expectContract(LINKS, "POST", answer);
  });

  const UNKNOWN_ID = "018f3c1e-7a00-7000-8000-0000000000f2";
});

describe("GET and DELETE of share links", () => {
  it("lists the links page by page without their tokens, and takes ids in upper case", async () => {
    const shared = await openedMarket(h, asAdmin(), SHARED_WITH_ALL);
    const older = await shareLink(h, shared, { type: "members" });
    const newer = await shareLink(h, shared);

    const first = await call(h, "GET", `${linksUrl(String(shared["id"]).toUpperCase())}?limit=1`);
    expect(first.status).toBe(200);
    expectContract(LINKS, "GET", first);
    const { token: _token, urlPath: _path, ...listed } = newer;
    expect(first.body?.["items"]).toEqual([listed]);

    const second = await call(h, "GET", `${linksUrl(shared["id"])}?limit=1&cursor=${first.body?.["nextCursor"]}`);
    expect(second.body).toMatchObject({ items: [{ id: older["id"], type: "members" }], nextCursor: null });
    expect((await call(h, "GET", `${linksUrl(shared["id"])}?limit=0`)).status).toBe(400);
    expect((await call(h, "GET", `${linksUrl(shared["id"])}?token=x`)).status).toBe(400);
  });

  it("revokes with an empty 204 that can be repeated, and the token opens nothing afterwards", async () => {
    const link = await shareLink(h, market);
    expect((await lookUp(link["token"])).status).toBe(200);

    for (let time = 0; time < 2; time += 1) {
      const answer = await call(h, "DELETE", `${linksUrl()}/${String(link["id"]).toUpperCase()}`);
      expect(answer.status).toBe(204);
      expect(answer.body).toBeNull();
      expect(answer.headers["cache-control"]).toBe("private, no-store");
      expectContract(LINK, "DELETE", answer);
    }
    expect((await lookUp(link["token"])).status).toBe(404);

    const missing = await call(h, "DELETE", `${linksUrl()}/${market["id"]}`);
    expect(missing.status).toBe(404);
    expectContract(LINK, "DELETE", missing);
    expect((await call(h, "DELETE", `${linksUrl()}/not-a-uuid`)).status).toBe(400);
  });
});

describe("POST /v1/shared-markets/lookup", () => {
  it("shows a link for everyone to someone who has not signed in", async () => {
    const link = await shareLink(h, market);

    const answer = await lookUp(link["token"]);

    expect(answer.status).toBe(200);
    expectContract(LOOKUP, "POST", answer);
    expect(answer.headers["cache-control"]).toBe("private, no-store");
    expect(answer.body).toEqual({
      linkType: "everyone",
      market: { id: market["id"], question: market["question"], status: "open", closeTime: market["closeTime"] },
      organization: { alias: TENANT_A, name: "Organization aa" },
      next: ["sign_in"],
    });
  });

  it("reads the caller from the token: organization, role and verified address", async () => {
    const members = await shareLink(h, market, { type: "members" });
    const profiles = await shareLink(h, market, { type: "profiles", emails: ["ana@example.test"] });
    const nobody = { sub: "u-1" };
    const cases: Array<[string, Record<string, any>, TokenOptions, number, string[]]> = [
      ["a trader of the organization", members, asTrader(), 200, ["trade"]],
      ["an alias in capitals", members, asTrader("t", TENANT_A.toUpperCase()), 200, ["trade"]],
      ["a trader of another organization", members, asTrader("t", TENANT_B), 403, ["switch_organization"]],
      ["a member without a role", members, { ...nobody, organization: [TENANT_A] }, 403, ["switch_organization"]],
      ["a realm role of that name", members, { ...nobody, organization: [TENANT_A], realmAccessRoles: ["trader"] }, 403, ["switch_organization"]],
      ["a platform admin", members, { ...asPlatformAdmin(), roles: ["platform-admin", "trader"], organization: [TENANT_A] }, 403, ["switch_organization"]],
      ["a verified address", profiles, withEmail(nobody, "Ana@example.test"), 200, ["join"]],
      ["an address that is not verified", profiles, withEmail(nobody, "ana@example.test", false), 403, []],
      ["a verification that is text", profiles, withEmail(nobody, "ana@example.test", "true"), 403, []],
      ["no address", profiles, nobody, 403, []],
    ];
    for (const [who, link, token, status, next] of cases) {
      const answer = await lookUp(link["token"], { token });
      expect(answer.status, who).toBe(status);
      expect(answer.body?.["next"], who).toEqual(next);
      expectContract(LOOKUP, "POST", answer);
    }
  });

  it("refuses with a problem that says what to do and nothing about the market", async () => {
    const link = await shareLink(h, market, { type: "members" });

    const visitor = await lookUp(link["token"]);
    const stranger = await lookUp(link["token"], { token: asTrader("t", TENANT_B) });

    const problem = {
      type: "urn:chance:problem:share-link-not-permitted",
      title: "Forbidden",
      status: 403,
      detail: "This share link is not meant for you",
      instance: LOOKUP,
      code: "share_link_not_permitted",
    };
    expect(visitor.body).toEqual({ ...problem, organization: { name: null }, next: ["sign_in"] });
    expect(stranger.body).toEqual({ ...problem, organization: { name: "Organization aa" }, next: ["switch_organization"] });
  });

  it("answers with an empty next for a suspended organization, still a 200 with the market", async () => {
    const link = await shareLink(h, market);
    await changeTenantStatus(h.core, TENANT_A, "suspended", 1);
    try {
      for (const token of [asTrader(), asTrader("t", TENANT_B)]) {
        const answer = await lookUp(link["token"], { token });
        expect(answer.status).toBe(200);
        expect(answer.body).toMatchObject({ market: { id: market["id"], status: "open" }, next: [] });
        expectContract(LOOKUP, "POST", answer);
      }
    } finally {
      await changeTenantStatus(h.core, TENANT_A, "active", 2);
    }
  });

  it("gives one and the same answer for a token that never was, has expired or was revoked", async () => {
    const expired = await shareLink(h, market, { type: "everyone", expiresAt: new Date(h.core.clock.now().getTime() + 1000).toISOString() });
    const revoked = await shareLink(h, market, { type: "members" });
    await call(h, "DELETE", `${linksUrl()}/${revoked["id"]}`);
    h.core.clock.advanceMs(1000);

    const answers = [await lookUp(UNKNOWN_TOKEN), await lookUp(expired["token"]), await lookUp(revoked["token"]), await lookUp(revoked["token"], { token: asTrader() })];

    for (const answer of answers) {
      expect(answer.status).toBe(404);
      expect(answer.body).toEqual(answers[0]?.body);
      const { "x-correlation-id": _id, date: _date, ...headers } = answer.headers;
      const { "x-correlation-id": _firstId, date: _firstDate, ...firstHeaders } = answers[0]?.headers ?? {};
      expect(headers).toEqual(firstHeaders);
      expectContract(LOOKUP, "POST", answer);
    }
  });

  it("answers 401 for a bad token, which is not the same as none, and 503 when it cannot be checked", async () => {
    const link = await shareLink(h, market);

    const expired = await lookUp(link["token"], { token: { ...asTrader(), expiresIn: -60 } });
    const empty = await lookUp(link["token"], { token: null, headers: { authorization: "" } });
    for (const answer of [expired, empty]) {
      expect(answer.status).toBe(401);
      expectContract(LOOKUP, "POST", answer);
    }

    h.failKeys(new TypeError("fetch failed"));
    try {
      const unknown = await lookUp(link["token"], { token: asTrader() });
      expect(unknown.status).toBe(503);
      expect(unknown.headers["retry-after"]).toBe("5");
      expectContract(LOOKUP, "POST", unknown);
      expect((await lookUp(link["token"])).status).toBe(200);
    } finally {
      h.failKeys(null);
    }
  });

  it("answers 400 for anything that cannot be a token", async () => {
    for (const token of ["", "short", "x".repeat(44), `${"x".repeat(42)}=`, 7, null, undefined]) {
      const answer = await lookUp(token);
      expect(answer.status, String(token)).toBe(400);
      expect(fieldsOf(answer)).toEqual(["token"]);
      expectContract(LOOKUP, "POST", answer);
    }
  });
});

describe("POST /v1/internal/share-links/admission", () => {
  it("is for the tenants service: no other client, no user and no other audience gets in, before the body is looked at", async () => {
    const link = await shareLink(h, market);
    expect((await admit(link["token"])).body).toEqual({ decision: "join", linkType: "everyone", tenantId: TENANT_A, marketId: market["id"] });

    const refused: Array<[string, number, TokenOptions | null]> = [
      ["no token", 401, null],
      ["a user's token", 401, asAdmin()],
      ["the right client with the users' audience", 401, { ...asService(), audience: AUDIENCE }],
      ["an expired token", 401, { ...asService(), expiresIn: -60 }],
      ["another service", 403, asService("payments")],
      ["a client whose name only starts the same", 403, asService("tenants-markets-2")],
      ["a user who signed in for that audience", 403, { ...asAdmin(), audience: INTERNAL_AUDIENCE, claims: { azp: "web" } }],
      ["a token that names no client", 403, { ...asAdmin(), audience: INTERNAL_AUDIENCE }],
      ["a client in a list", 403, { ...asService(), claims: { azp: ["tenants-markets"] } }],
    ];
    for (const [who, status, token] of refused) {
      for (const body of [{ token: link["token"], userEmail: null, emailVerified: false }, { nonsense: true }]) {
        const answer = await admit(null, { token, body });
        expect(answer.status, who).toBe(status);
        expect(answer.body, who).toMatchObject({ code: status === 401 ? "unauthorized" : "forbidden" });
        expectContract(ADMISSION, "POST", answer);
      }
    }
  });

  it("does not make a user of the service: its token opens no market", async () => {
    const answer = await call(h, "GET", "/v1/markets", { token: { ...asService(), audience: AUDIENCE } });
    expect(answer.status).toBe(403);
  });
});

describe("the token of a link", () => {
  it("is in no log line, whatever becomes of the request, and malformed JSON is not repeated to anyone", async () => {
    const own = await createHarness();
    const shared = await openedMarket(own, asAdmin(), SHARED_WITH_ALL);
    const link = await shareLink(own, shared, { type: "profiles", emails: ["ana@example.test"] });
    const token = link["token"] as string;
    const ask = (options: CallOptions) => call(own, "POST", LOOKUP, { body: { token }, ...options });

    await ask({ token: null });
    await ask({ token: withEmail(asTrader(), "ana@example.test") });
    await ask({ body: { token: `${token}=` } });
    await call(own, "POST", ADMISSION, { token: asService(), body: { token, userEmail: "ana@example.test", emailVerified: true } });
    await call(own, "GET", `/v1/markets/${shared["id"]}/share-links`);
    const malformed = await own.app.inject({ method: "POST", url: LOOKUP, headers: { "content-type": "application/json" }, payload: `{"token":"${token}"` });
    expect(malformed.statusCode).toBe(400);
    own.core.useCases.lookupSharedMarket.execute = () => Promise.reject(Object.assign(new Error("store down"), { token }));
    expect((await ask({ token: null })).status).toBe(500);
    await call(own, "DELETE", `/v1/markets/${shared["id"]}/share-links/${link["id"]}`);
    await own.app.close();

    expect(malformed.body).not.toContain(token.slice(0, 10));
    const written = own.logLines.join("") + JSON.stringify(own.core.logger.lines) + JSON.stringify(own.core.store.snapshot().outbox);
    expect(written).toContain("store down");
    expect(written).toContain(link["id"]);
    for (const secret of [token, hashShareToken(token), "ana@example.test"]) expect(written).not.toContain(secret);
  });
});
