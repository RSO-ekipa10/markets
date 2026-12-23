import { errors } from "jose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TENANT_A } from "../support/fakes.js";
import { asAdmin, asPlatformAdmin, asTrader, call, createHarness, draftMarket, expectContract, validMarket } from "../support/harness.js";
import type { Harness, Method } from "../support/harness.js";
import type { TokenOptions } from "../support/tokens.js";

let h: Harness;
beforeAll(async () => {
  h = await createHarness();
});
afterAll(async () => {
  await h.app.close();
});

const OTHER_TENANT = "018f3c1e-7a00-7000-8000-0000000000bb";
const MARKET_ID = "018f3c1e-7a00-7000-8000-0000000000f1";

const LINKS = `/v1/markets/${MARKET_ID}/share-links`;

interface Endpoint {
  method: Method;
  url: string;
  /** The path as written in contracts/openapi.yaml. */
  path: string;
  body?: unknown;
}

/** The endpoints about a tenant's markets, each with a body that passes validation where one is needed. */
const allEndpoints = (): Endpoint[] => [
  { method: "GET", url: "/v1/markets", path: "/v1/markets" },
  { method: "GET", url: `/v1/markets/${MARKET_ID}`, path: "/v1/markets/{id}" },
  { method: "POST", url: "/v1/markets", path: "/v1/markets", body: validMarket(h) },
  { method: "POST", url: `/v1/markets/${MARKET_ID}/open`, path: "/v1/markets/{id}/open" },
  { method: "POST", url: `/v1/markets/${MARKET_ID}/close`, path: "/v1/markets/{id}/close" },
  { method: "POST", url: `/v1/markets/${MARKET_ID}/resolve`, path: "/v1/markets/{id}/resolve", body: { outcome: "YES" } },
  { method: "POST", url: LINKS, path: "/v1/markets/{id}/share-links", body: { type: "members" } },
  { method: "GET", url: LINKS, path: "/v1/markets/{id}/share-links" },
  { method: "DELETE", url: `${LINKS}/${MARKET_ID}`, path: "/v1/markets/{id}/share-links/{linkId}" },
];

/** Creating a market and moving it along. Sharing one is up to its policy. */
const adminEndpoints = (): Endpoint[] => allEndpoints().filter(({ method, url }) => method === "POST" && url !== LINKS);

const send = (endpoint: Endpoint, token?: TokenOptions | null, headers?: Record<string, string>) =>
  call(h, endpoint.method, endpoint.url, {
    ...(token === undefined ? {} : { token }),
    ...(headers ? { headers } : {}),
    ...(endpoint.body === undefined ? {} : { body: endpoint.body }),
  });

/** GET /v1/markets with a hand-made Authorization header, bypassing the harness' signing. */
const listWithHeader = (authorization: string) => h.app.inject({ method: "GET", url: "/v1/markets", headers: { authorization } });
const listWithToken = async (options: TokenOptions) => listWithHeader(`Bearer ${await h.sign(options)}`);
const statusOfList = async (token: TokenOptions) => (await call(h, "GET", "/v1/markets", { token })).status;

describe("a request that is not authenticated", () => {
  const unusable: Array<[string, Record<string, string>]> = [
    ["no Authorization header", {}],
    ["another scheme", { authorization: "Basic abc" }],
    ["a scheme without a token", { authorization: "Bearer" }],
    ["a token that is no JWT", { authorization: "Bearer not.a.jwt" }],
  ];

  it.each(unusable)("gets a 401 problem with a Bearer challenge on every endpoint: %s", async (_name, headers) => {
    for (const endpoint of allEndpoints()) {
      const answer = await send(endpoint, null, headers);
      expect(answer.status, `${endpoint.method} ${endpoint.url}`).toBe(401);
      expect(answer.headers["content-type"]).toContain("application/problem+json");
      expect(answer.headers["www-authenticate"]).toContain("Bearer");
      expect(answer.body).toMatchObject({ status: 401, code: "unauthorized", type: "urn:chance:problem:unauthorized" });
      expectContract(endpoint.path, endpoint.method, answer);
    }
  });

  it("is refused when the token has more than two parts in the header", async () => {
    const answer = await listWithHeader(`Bearer ${await h.sign(asAdmin())} extra`);
    expect(answer.statusCode).toBe(401);
    expect(answer.json()).toMatchObject({ detail: "The Authorization header must be: Bearer <token>" });
  });

  it("is refused for a wrong issuer, a wrong audience, a foreign signature and an expired token", async () => {
    const tokens = {
      issuer: await h.keys.sign({ ...asAdmin(), issuer: "http://localhost:8081/realms/other" }),
      audience: await h.keys.sign({ ...asAdmin(), audience: "someone-else" }),
      signature: await h.keys.signWithOtherKey(asAdmin()),
      expiry: await h.keys.sign({ ...asAdmin(), expiresIn: -60 }),
    };
    for (const [flaw, token] of Object.entries(tokens)) {
      expect((await listWithHeader(`Bearer ${token}`)).statusCode, flaw).toBe(401);
    }
  });

  it("is refused for a signed token without exp, which would never expire", async () => {
    const answer = await listWithToken({ ...asAdmin(), noExpiry: true });
    expect(answer.statusCode).toBe(401);
    expect(answer.headers["www-authenticate"]).toContain("Bearer");
    expect(answer.json()).toMatchObject({ status: 401, code: "unauthorized" });
  });

  it("is refused for a token without a subject", async () => {
    const answer = await listWithToken({ ...asAdmin(), sub: "" });
    expect(answer.statusCode).toBe(401);
    expect(answer.json()).toMatchObject({ detail: "The token has no subject" });
  });

  it("is refused for a token whose algorithm is none", async () => {
    const part = (json: string) => Buffer.from(json).toString("base64url");
    const answer = await listWithHeader(`Bearer ${part('{"alg":"none"}')}.${part('{"sub":"x"}')}.`);
    expect(answer.statusCode).toBe(401);
  });

  it("is refused when the token names two organizations, whichever claim shape it uses", async () => {
    expect(await statusOfList({ ...asAdmin(), organization: [TENANT_A, "other"] })).toBe(401);
    expect(await statusOfList({ ...asAdmin(), organization: { a: {}, b: {} } })).toBe(401);
  });

  it("does not put the token into the logs", async () => {
    const token = await h.sign(asAdmin("log-admin"));
    await h.app.inject({ method: "GET", url: "/v1/markets", headers: { authorization: `Bearer ${token}` } });
    expect(h.logLines.join("")).not.toContain(token);
  });
});

describe("the organization claim", () => {
  it("takes the tenant from an object keyed by alias", async () => {
    expect(await statusOfList({ ...asAdmin(), organization: { [TENANT_A]: { id: "1" } } })).toBe(200);
  });

  it("grants no role to an organization sent as plain text, since the role is the group's", async () => {
    expect(await statusOfList({ ...asAdmin(), organization: TENANT_A })).toBe(403);
  });
});

describe("when the signing keys cannot be had", () => {
  it("answers 503 with Retry-After instead of 401, and recovers with the keys", async () => {
    h.failKeys(new Error("connect ECONNREFUSED"));
    try {
      const answer = await call(h, "GET", "/v1/markets");
      expect(answer.status).toBe(503);
      expect(answer.headers["retry-after"]).toBe("5");
      expect(answer.body).toMatchObject({ code: "identity_provider_unavailable", status: 503 });
      expectContract("/v1/markets", "GET", answer);
    } finally {
      h.failKeys(null);
    }
    expect((await call(h, "GET", "/v1/markets")).status).toBe(200);
  });

  it("blames the keys for a timeout, a broken key set and a network error, but the token for a key that does not match", async () => {
    const keyProblems = [new errors.JWKSTimeout(), new errors.JWKSInvalid("the key set is not valid"), new TypeError("fetch failed")];
    try {
      for (const problem of keyProblems) {
        h.failKeys(problem);
        expect((await call(h, "GET", "/v1/markets")).status, problem.name).toBe(503);
      }
      h.failKeys(new errors.JWKSNoMatchingKey());
      expect((await call(h, "GET", "/v1/markets")).status).toBe(401);
    } finally {
      h.failKeys(null);
    }
  });
});

describe("a caller without rights to a tenant's markets", () => {
  it("is refused (403) as a platform admin on every endpoint, even with a tenant and a tenant role in the token", async () => {
    const platformAdmins = [asPlatformAdmin(), { sub: "p-2", roles: ["platform-admin", "tenant-admin"], organization: [TENANT_A] }];
    for (const token of platformAdmins) {
      for (const endpoint of allEndpoints()) {
        const answer = await send(endpoint, token);
        expect(answer.status, `${endpoint.method} ${endpoint.url}`).toBe(403);
        expect(answer.body).toMatchObject({ status: 403, code: "forbidden", type: "urn:chance:problem:forbidden" });
        expectContract(endpoint.path, endpoint.method, answer);
      }
    }
  });

  const incomplete: Array<[string, TokenOptions]> = [
    ["has no organization", { sub: "u", roles: ["tenant-admin"] }],
    ["has a null organization", { sub: "u", roles: ["trader"], organization: null }],
    ["names a tenant that is no UUID", { sub: "u", roles: ["tenant-admin"], organization: ["acme"] }],
    ["has no role", { sub: "u", roles: [], organization: [TENANT_A] }],
    ["has only roles of no meaning here", { sub: "u", roles: ["viewer", "something-else"], organization: [TENANT_A] }],
  ];

  it.each(incomplete)("is refused (403) on every endpoint when the token %s", async (_name, token) => {
    for (const endpoint of allEndpoints()) {
      expect((await send(endpoint, token)).status, `${endpoint.method} ${endpoint.url}`).toBe(403);
    }
  });

  it("is refused (403) when only the realm roles say trader or tenant-admin: the organization's group decides", async () => {
    const realmOnly = { sub: "realm-1", organization: [TENANT_A], realmAccessRoles: ["tenant-admin", "trader"] };
    expect(await statusOfList(realmOnly)).toBe(403);
    expect((await call(h, "POST", "/v1/markets", { token: realmOnly, body: validMarket(h) })).status).toBe(403);
  });

  it("is refused (403) when the token holds both tenant groups, since exactly one counts", async () => {
    const both = { sub: "both-1", roles: ["trader", "tenant-admin"], organization: [TENANT_A] };
    expect((await call(h, "POST", "/v1/markets", { token: both, body: validMarket(h) })).status).toBe(403);
    expect((await call(h, "GET", "/v1/markets?status=draft", { token: both })).status).toBe(403);
  });

  it("is refused before the query, the path or the body is validated", async () => {
    const refusals: Array<[Method, string, TokenOptions, unknown?]> = [
      ["GET", "/v1/markets?limit=0&nonsense=1", asPlatformAdmin()],
      ["GET", "/v1/markets/not-a-uuid", asPlatformAdmin()],
      ["POST", "/v1/markets", asTrader(), { nonsense: true }],
      ["POST", "/v1/markets/not-a-uuid/resolve", asTrader(), { outcome: "MAYBE" }],
    ];
    for (const [method, url, token, body] of refusals) {
      const answer = await call(h, method, url, { token, ...(body === undefined ? {} : { body }) });
      expect(answer.status, `${method} ${url}`).toBe(403);
    }
  });
});

describe("a trader", () => {
  it("may read the list", async () => {
    expect(await statusOfList(asTrader())).toBe(200);
  });

  it("may not create a market or move one along", async () => {
    for (const endpoint of adminEndpoints()) {
      const answer = await send(endpoint, asTrader());
      expect(answer.status, endpoint.url).toBe(403);
      expectContract(endpoint.path, endpoint.method, answer);
    }
  });
});

describe("groups of the organization", () => {
  it("skips groups that are no tenant role and finds the role among them", async () => {
    const withExtraGroups = { sub: "grp-1", roles: ["trader"], groups: ["/finance", "/trader/team-a"], organization: [TENANT_A] };
    expect(await statusOfList(withExtraGroups)).toBe(200);
    expect((await call(h, "POST", "/v1/markets", { token: withExtraGroups, body: validMarket(h) })).status).toBe(403);
    expect(await statusOfList({ sub: "grp-2", groups: ["/finance"], organization: [TENANT_A] })).toBe(403);
  });
});

describe("the tenant of a request", () => {
  it("is the token's: no header, query or body field can name another", async () => {
    const draft = await draftMarket(h, asAdmin("owner-1"));
    const read = await call(h, "GET", `/v1/markets/${draft["id"]}`, { token: asAdmin("owner-1"), headers: { "x-tenant-id": OTHER_TENANT } });
    expect(read.status).toBe(200);
    expect(read.body?.["tenantId"]).toBe(TENANT_A);
    // Query and body are closed schemas, so naming a tenant there is a plain 400.
    expect((await call(h, "GET", `/v1/markets?tenantId=${OTHER_TENANT}`)).status).toBe(400);
    expect((await call(h, "POST", "/v1/markets", { body: validMarket(h, { tenantId: OTHER_TENANT }) })).status).toBe(400);
  });
});
