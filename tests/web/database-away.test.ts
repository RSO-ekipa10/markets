import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { asAdmin, asService, call, createHarness, draftMarket, expectContract, validMarket } from "../support/harness.js";
import type { Answer, CallOptions, Harness, Method } from "../support/harness.js";
import { openapi } from "../support/contracts.js";

const ID = "018f3c1e-7a00-7000-8000-0000000000f1";
const TOKEN = "A".repeat(43);

/** What pg throws while the server restarts. */
const connectionLost = (): Error => new Error("Connection terminated unexpectedly");

let h: Harness;
beforeEach(async () => {
  h = await createHarness();
});
afterEach(async () => {
  await h.app.close();
});

/** From now on every call to the store fails with `error`. */
function breakStore(error: Error): void {
  const fail = (): Promise<never> => Promise.reject(error);
  const failing = new Proxy({}, { get: () => fail });
  const repositories = new Proxy({}, { get: () => failing });
  Object.assign(h.core.store, { repositories, forTenant: fail, transaction: fail });
}

const REQUESTS: [method: Method, path: string, options?: (h: Harness) => CallOptions][] = [
  ["GET", "/v1/markets"],
  ["POST", "/v1/markets", (harness) => ({ body: validMarket(harness) })],
  ["GET", "/v1/markets/{id}"],
  ["POST", "/v1/markets/{id}/open"],
  ["POST", "/v1/markets/{id}/close"],
  ["POST", "/v1/markets/{id}/resolve", () => ({ body: { outcome: "YES" } })],
  ["POST", "/v1/markets/{id}/share-links", () => ({ body: { type: "everyone" } })],
  ["GET", "/v1/markets/{id}/share-links"],
  ["DELETE", "/v1/markets/{id}/share-links/{linkId}"],
  ["POST", "/v1/shared-markets/lookup", () => ({ token: null, body: { token: TOKEN } })],
  ["POST", "/v1/internal/share-links/admission", () => ({ token: asService(), body: ADMISSION })],
];

const ADMISSION = { token: TOKEN, userEmail: "ana@example.test", emailVerified: true };

function expectUnavailable(path: string, method: Method, answer: Answer): void {
  expect(answer.status, JSON.stringify(answer.body)).toBe(503);
  expect(answer.headers["retry-after"]).toBe("5");
  expect(answer.body).toMatchObject({ status: 503, code: "database_unavailable", type: "urn:chance:problem:database-unavailable" });
  expectContract(path, method, answer);
}

describe("while the database is away", () => {
  it.each(REQUESTS)("%s %s answers 503 with Retry-After", async (method, path, options) => {
    breakStore(connectionLost());

    expectUnavailable(path, method, await call(h, method, path.replace(/\{\w+\}/g, ID), options?.(h)));
  });

  it("covers every endpoint of the API", () => {
    const documented = Object.entries(openapi["paths"] as Record<string, object>).flatMap(([path, item]) =>
      Object.keys(item).filter((key) => /^(get|post|put|patch|delete)$/.test(key)).map((method) => `${method.toUpperCase()} ${path}`),
    );
    expect(REQUESTS.map(([method, path]) => `${method} ${path}`).sort()).toEqual(documented.filter((route) => route.includes(" /v1/")).sort());
  });

  it("answers 500 for any other error of the store, without its text", async () => {
    breakStore(Object.assign(new Error("relation markets does not exist"), { code: "42P01" }));

    const answer = await call(h, "GET", "/v1/markets");

    expect(answer.status).toBe(500);
    expect(JSON.stringify(answer.body)).not.toContain("relation");
  });

  it("does not say that an opening was refused when it is lost after the funding: the market stays opening, and a retry with the same key opens it", async () => {
    const draft = await draftMarket(h);
    const open = `/v1/markets/${draft["id"]}/open`;
    const { store, funding, clock } = h.core;
    // The database goes away between trading's answer and the transaction that settles the market.
    const forTenant = store.forTenant.bind(store);
    store.forTenant = async (id) => {
      const tenant = await forTenant(id);
      return tenant && { ...tenant, transaction: (work) => (funding.calls.length === 1 ? Promise.reject(connectionLost()) : tenant.transaction(work)) };
    };

    expectUnavailable("/v1/markets/{id}/open", "POST", await call(h, "POST", open, { token: asAdmin() }));
    store.forTenant = forTenant;
    const again = await call(h, "POST", open);
    expect([again.status, again.body?.["status"]]).toEqual([202, "opening"]);

    clock.advanceMs(61_000);
    const [row] = await store.repositories.pendingOpenings.claim(5, new Date(clock.now().getTime() + 60_000), clock.now());
    await h.core.retryOpening.execute(row!);

    expect((await call(h, "GET", `/v1/markets/${draft["id"]}`)).body).toMatchObject({ status: "open" });
    expect(funding.calls.map(({ idempotencyKey }) => idempotencyKey)).toEqual([draft["id"], draft["id"]]);
  });
});
