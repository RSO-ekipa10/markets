import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TENANT_A, TENANT_B } from "../support/fakes.js";
import { asAdmin, asTrader, call, closedMarket, createHarness, draftMarket, expectContract, openedMarket } from "../support/harness.js";
import type { Harness } from "../support/harness.js";

const MISSING = "018f3c1e-7a00-7000-8000-0000000000f1";

let h: Harness;
beforeEach(async () => {
  h = await createHarness();
});
afterEach(async () => {
  await h.app.close();
});

const post = (url: string, options: Parameters<typeof call>[3] = {}) => call(h, "POST", url, options);

describe("POST /v1/markets/{id}/open", () => {
  it("funds the market and answers 200 with the open market, version 3 and the time of opening", async () => {
    const draft = await draftMarket(h);
    h.core.clock.advanceMs(5000);
    const answer = await post(`/v1/markets/${draft["id"]}/open`);

    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({ id: draft["id"], status: "open", version: 3, outcome: null, openedAt: h.core.clock.now().toISOString() });
    expectContract("/v1/markets/{id}/open", "POST", answer);
    expect(h.core.store.snapshot().outbox.map((row) => row.type)).toEqual(["si.chance.markets.MarketOpened.v1"]);
  });

  it("makes the market visible to traders", async () => {
    const draft = await draftMarket(h);
    expect((await call(h, "GET", `/v1/markets/${draft["id"]}`, { token: asTrader() })).status).toBe(404);
    await post(`/v1/markets/${draft["id"]}/open`);
    expect((await call(h, "GET", `/v1/markets/${draft["id"]}`, { token: asTrader() })).status).toBe(200);
  });

  it("answers 202 with the opening market when the funding outcome is unknown, and 202 again for a repeat without a new call", async () => {
    h = await createHarness({ fundingMode: "unknown" });
    const draft = await draftMarket(h);
    const first = await post(`/v1/markets/${draft["id"]}/open`);
    const second = await post(`/v1/markets/${draft["id"]}/open`);

    for (const answer of [first, second]) {
      expect(answer.status).toBe(202);
      expect(answer.body).toMatchObject({ status: "opening", version: 2, openedAt: null });
      expectContract("/v1/markets/{id}/open", "POST", answer);
    }
    expect(h.core.funding.calls).toHaveLength(1);
    expect(h.core.store.snapshot().outbox).toEqual([]);
  });

  it("is finished by the retry once trading answers", async () => {
    h = await createHarness({ fundingMode: "unknown" });
    const draft = await draftMarket(h);
    await post(`/v1/markets/${draft["id"]}/open`);
    h.core.funding.mode = "funded";
    h.core.clock.advanceMs(2000);
    const [row] = await h.core.store.repositories.pendingOpenings.claim(5, new Date(h.core.clock.now().getTime() + 60_000), h.core.clock.now());
    await h.core.retryOpening.execute(row!);

    const answer = await call(h, "GET", `/v1/markets/${draft["id"]}`);
    expect(answer.body).toMatchObject({ status: "open", version: 3 });
  });

  it("answers 409 insufficient_credits with the market back in draft, and lets the creator try again", async () => {
    h = await createHarness({ fundingMode: "insufficient" });
    const draft = await draftMarket(h);
    const answer = await post(`/v1/markets/${draft["id"]}/open`);

    expect(answer.status).toBe(409);
    expect(answer.body).toMatchObject({ code: "insufficient_credits", type: "urn:chance:problem:insufficient-credits", status: 409 });
    expectContract("/v1/markets/{id}/open", "POST", answer);
    expect((await call(h, "GET", `/v1/markets/${draft["id"]}`)).body).toMatchObject({ status: "draft", version: 3 });

    h.core.funding.mode = "funded";
    expect((await post(`/v1/markets/${draft["id"]}/open`)).status).toBe(200);
  });

  it("answers 502 funding_rejected when trading refuses the request itself", async () => {
    const draft = await draftMarket(h);
    h.core.funding.enqueue({ kind: "rejected", status: 422, detail: "amount is not allowed" });
    const answer = await post(`/v1/markets/${draft["id"]}/open`);

    expect(answer.status).toBe(502);
    expect(answer.body).toMatchObject({ code: "funding_rejected", type: "urn:chance:problem:funding-rejected" });
    expectContract("/v1/markets/{id}/open", "POST", answer);
    expect(h.core.store.snapshot().markets[0]?.status).toBe("draft");
  });

  it("answers 503 trading_unavailable with Retry-After when nothing was sent", async () => {
    const draft = await draftMarket(h);
    h.core.funding.enqueue({ kind: "not_sent", reason: "circuit open", retryAfterSeconds: 9 });
    const answer = await post(`/v1/markets/${draft["id"]}/open`);

    expect(answer.status).toBe(503);
    expect(answer.headers["retry-after"]).toBe("9");
    expect(answer.body).toMatchObject({ code: "trading_unavailable" });
    expectContract("/v1/markets/{id}/open", "POST", answer);
    expect(h.core.store.snapshot().markets[0]?.status).toBe("draft");
  });

  it("answers 403 to another tenant admin, 404 for an unknown market and for another tenant's, 409 for a market that is open", async () => {
    const draft = await draftMarket(h, asAdmin("creator-1"));
    const other = await post(`/v1/markets/${draft["id"]}/open`, { token: asAdmin("someone-else") });
    expect(other.status).toBe(403);
    expectContract("/v1/markets/{id}/open", "POST", other);

    expect((await post(`/v1/markets/${MISSING}/open`)).status).toBe(404);
    expect((await post(`/v1/markets/${draft["id"]}/open`, { token: asAdmin("creator-1", TENANT_B) })).status).toBe(404);

    await post(`/v1/markets/${draft["id"]}/open`, { token: asAdmin("creator-1") });
    const again = await post(`/v1/markets/${draft["id"]}/open`, { token: asAdmin("creator-1") });
    expect(again.status).toBe(409);
    expect(again.body).toMatchObject({ code: "invalid_state" });
    expectContract("/v1/markets/{id}/open", "POST", again);
  });

  it("accepts the id in upper case and answers 400 for an id that is not a UUID", async () => {
    const draft = await draftMarket(h);
    expect((await post(`/v1/markets/${String(draft["id"]).toUpperCase()}/open`)).status).toBe(200);
    const bad = await post("/v1/markets/not-a-uuid/open");
    expect(bad.status).toBe(400);
    expectContract("/v1/markets/{id}/open", "POST", bad);
  });
});

describe("POST /v1/markets/{id}/close", () => {
  it("closes an open market: 200, version 4, who closed it and when", async () => {
    const open = await openedMarket(h, asAdmin("creator-1"));
    h.core.clock.advanceMs(60_000);
    const answer = await post(`/v1/markets/${open["id"]}/close`, { token: asAdmin("admin-2") });

    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({ status: "closed", version: 4, closedBy: "admin-2", closedAt: h.core.clock.now().toISOString() });
    expectContract("/v1/markets/{id}/close", "POST", answer);
    expect(h.core.store.snapshot().outbox.map((row) => row.type)).toEqual(["si.chance.markets.MarketOpened.v1", "si.chance.markets.MarketClosed.v1"]);
  });

  it("answers 409 invalid_state for a draft, a closed and a resolved market, 404 for an unknown one", async () => {
    const draft = await draftMarket(h);
    const closed = await closedMarket(h);
    const resolved = await closedMarket(h);
    await post(`/v1/markets/${resolved["id"]}/resolve`, { body: { outcome: "YES" } });

    for (const market of [draft, closed, resolved]) {
      const answer = await post(`/v1/markets/${market["id"]}/close`);
      expect(answer.status).toBe(409);
      expect(answer.body).toMatchObject({ code: "invalid_state", type: "urn:chance:problem:invalid-state" });
      expectContract("/v1/markets/{id}/close", "POST", answer);
    }
    const missing = await post(`/v1/markets/${MISSING}/close`);
    expect(missing.status).toBe(404);
    expectContract("/v1/markets/{id}/close", "POST", missing);
  });
});

describe("POST /v1/markets/{id}/resolve", () => {
  it.each(["YES", "NO", "INVALID"])("resolves a closed market as %s: 200, version 5, the resolver", async (outcome) => {
    const closed = await closedMarket(h, asAdmin("creator-1"));
    h.core.clock.advanceMs(1000);
    const answer = await post(`/v1/markets/${closed["id"]}/resolve`, { token: asAdmin("admin-2"), body: { outcome } });

    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({ status: "resolved", outcome, version: 5, resolvedBy: "admin-2", resolvedAt: h.core.clock.now().toISOString() });
    expectContract("/v1/markets/{id}/resolve", "POST", answer);
    const last = h.core.store.snapshot().outbox.at(-1);
    expect(last?.payload).toMatchObject({ type: "si.chance.markets.MarketResolved.v1", data: { outcome, creatorId: "creator-1" } });
  });

  it.each([
    ["MAYBE", { outcome: "MAYBE" }],
    ["lower case", { outcome: "yes" }],
    ["an outcome the contract does not have", { outcome: "DRAW" }],
    ["no outcome", {}],
    ["an unknown field", { outcome: "YES", reason: "because" }],
    ["a number", { outcome: 1 }],
  ])("answers 400 for %s and changes nothing", async (_name, body) => {
    const closed = await closedMarket(h);
    const answer = await post(`/v1/markets/${closed["id"]}/resolve`, { body });
    expect(answer.status).toBe(400);
    expect(answer.body).toMatchObject({ code: "validation_failed" });
    expectContract("/v1/markets/{id}/resolve", "POST", answer);
    expect((await call(h, "GET", `/v1/markets/${closed["id"]}`)).body).toMatchObject({ status: "closed", outcome: null });
  });

  it("answers 400 when the body is missing", async () => {
    const closed = await closedMarket(h);
    expect((await post(`/v1/markets/${closed["id"]}/resolve`)).status).toBe(400);
  });

  it("answers 409 for a market that is not closed or is resolved already, and 404 for another tenant's", async () => {
    const draft = await draftMarket(h);
    const open = await openedMarket(h);
    const resolved = await closedMarket(h);
    await post(`/v1/markets/${resolved["id"]}/resolve`, { body: { outcome: "NO" } });

    for (const market of [draft, open, resolved]) {
      const answer = await post(`/v1/markets/${market["id"]}/resolve`, { body: { outcome: "YES" } });
      expect(answer.status, String(market["status"])).toBe(409);
      expectContract("/v1/markets/{id}/resolve", "POST", answer);
    }
    expect((await call(h, "GET", `/v1/markets/${resolved["id"]}`)).body).toMatchObject({ outcome: "NO", version: 5 });
    expect((await post(`/v1/markets/${resolved["id"]}/resolve`, { token: asAdmin("a", TENANT_B), body: { outcome: "YES" } })).status).toBe(404);
  });
});

describe("the lifecycle as a whole", () => {
  it("takes a market from draft to resolved with four versions and three events in order", async () => {
    const draft = await draftMarket(h);
    await post(`/v1/markets/${draft["id"]}/open`);
    await post(`/v1/markets/${draft["id"]}/close`);
    const answer = await post(`/v1/markets/${draft["id"]}/resolve`, { body: { outcome: "YES" } });

    expect(answer.body).toMatchObject({ status: "resolved", version: 5, tenantId: TENANT_A });
    const events = h.core.store.snapshot().outbox.map((row) => [row.type.split(".")[3], (row.payload.data as { version: number }).version]);
    expect(events).toEqual([["MarketOpened", 3], ["MarketClosed", 4], ["MarketResolved", 5]]);
  });
});
