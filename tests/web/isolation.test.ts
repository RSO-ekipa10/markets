import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openapi } from "../support/contracts.js";
import { TENANT_A, TENANT_B } from "../support/fakes.js";
import { SHARED_WITH_ALL, asAdmin, asTrader, call, createHarness, draftMarket, openedMarket, shareLink, validMarket } from "../support/harness.js";
import type { Harness, Method } from "../support/harness.js";

// Two organizations, and every endpoint of the contract called for the data of one with the token of the other. The
// list comes from the contract, so an endpoint that is added without a case here fails the first test.

type Body = Record<string, unknown>;

/** What an outsider sends to an endpoint that names a market of TENANT_A. */
const NAMES_A_MARKET: Record<string, Body | undefined> = {
  "GET /v1/markets/{id}": undefined,
  "POST /v1/markets/{id}/open": undefined,
  "POST /v1/markets/{id}/close": undefined,
  "POST /v1/markets/{id}/resolve": { outcome: "YES" },
  "POST /v1/markets/{id}/share-links": { type: "members" },
  "GET /v1/markets/{id}/share-links": undefined,
  "DELETE /v1/markets/{id}/share-links/{linkId}": undefined,
};
const OWN_DATA_ONLY = ["GET /v1/markets", "POST /v1/markets"];
/** Not for a member's token, or open to outsiders on purpose; tests/web/share-links.test.ts has their rules. */
const NOT_BY_TENANT = ["POST /v1/shared-markets/lookup", "POST /v1/internal/share-links/admission", "GET /health/startup", "GET /health/ready", "GET /health/live"];

let h: Harness;
let market: Record<string, any>;
let draft: Record<string, any>;
let link: Record<string, any>;
beforeAll(async () => {
  h = await createHarness();
  market = await openedMarket(h, asAdmin("admin-a", TENANT_A), SHARED_WITH_ALL);
  draft = await draftMarket(h, asAdmin("admin-a", TENANT_A));
  link = await shareLink(h, market, { type: "everyone" }, asAdmin("admin-a", TENANT_A));
});
afterAll(async () => {
  await h.app.close();
});

it("has a case for every endpoint of the contract", () => {
  const paths = openapi["paths"] as Record<string, Record<string, unknown>>;
  const documented = Object.entries(paths).flatMap(([path, item]) => Object.keys(item).map((method) => `${method.toUpperCase()} ${path}`));
  expect([...Object.keys(NAMES_A_MARKET), ...OWN_DATA_ONLY, ...NOT_BY_TENANT].sort()).toEqual(documented.sort());
});

describe.each([
  ["admin", asAdmin("admin-b", TENANT_B)],
  // The same person may belong to both organizations: the token says for which one they act.
  ["admin of both, signed in for the other one", asAdmin("admin-a", TENANT_B)],
  ["trader", asTrader("trader-b", TENANT_B)],
])("a token of another organization (%s)", (_who, token) => {
  it("reads and changes nothing through an endpoint that names a market, and does not learn that it exists", async () => {
    const before = h.core.store.snapshot();
    for (const [endpoint, body] of Object.entries(NAMES_A_MARKET)) {
      const [method, path] = endpoint.split(" ") as [Method, string];
      const urlOf = (id: string) => path.replace("{id}", id).replace("{linkId}", String(link["id"]));
      const missing = await call(h, method, urlOf("018f3c1e-7a00-7000-8000-0000000000f2"), { token, body });
      for (const id of [market["id"], draft["id"]] as string[]) {
        const answer = await call(h, method, urlOf(id), { token, body });
        // A trader is refused by role on the admins' endpoints, before any market is looked up.
        expect([403, 404], endpoint).toContain(answer.status);
        expect({ ...answer.body, instance: null }, endpoint).toEqual({ ...missing.body, instance: null });
      }
    }
    expect(h.core.store.snapshot()).toEqual(before);
  });

  it("lists none of its markets", async () => {
    const listed = await call(h, "GET", "/v1/markets?limit=100", { token });
    expect(listed.body?.["items"].every((item: { tenantId: string }) => item.tenantId === TENANT_B)).toBe(true);
  });
});

it("makes a market for the organization of the token, whatever else the request says", async () => {
  const answer = await call(h, "POST", "/v1/markets", { token: asAdmin("admin-b", TENANT_B), body: validMarket(h), headers: { "x-tenant-id": TENANT_A } });
  expect(answer.body?.["tenantId"]).toBe(TENANT_B);
});

it("shows an outsider who has the link only what the link says, and no more endpoints than before", async () => {
  const outsider = asTrader("trader-b", TENANT_B);
  const shown = await call(h, "POST", "/v1/shared-markets/lookup", { token: outsider, body: { token: link["token"] } });
  expect(shown.status).toBe(200);
  expect(Object.keys(shown.body?.["market"] as object).sort()).toEqual(["closeTime", "id", "question", "status"]);

  expect((await call(h, "GET", `/v1/markets/${market["id"]}`, { token: outsider })).status).toBe(404);
});
