import { beforeEach, describe, expect, it } from "vitest";
import { TENANT_A, TENANT_B } from "../support/fakes.js";
import { changeTenantStatus } from "../support/core.js";
import { asAdmin, asTrader, call, closedMarket, createHarness, draftMarket, expectContract, openedMarket, validMarket } from "../support/harness.js";
import type { Answer, Harness } from "../support/harness.js";
import type { TokenOptions } from "../support/tokens.js";

const UNPROVISIONED = "018f3c1e-7a00-7000-8000-0000000000cc";
const ABSENT_MARKET = "018f3c1e-7a00-7000-8000-0000000000f2";
const COLLECTION = "/v1/markets";
const PROBLEM_JSON = "application/problem+json";

let h: Harness;
beforeEach(async () => {
  h = await createHarness();
});

const createMarket = (body?: unknown, token: TokenOptions = asAdmin()) => call(h, "POST", COLLECTION, { token, body });
const listMarkets = (query = "", token: TokenOptions = asAdmin()) => call(h, "GET", query === "" ? COLLECTION : `${COLLECTION}?${query}`, { token });
const idsOf = (answer: Answer): string[] => (answer.body?.["items"] as Array<{ id: string }>).map((item) => item.id);
const fieldsOf = (answer: Answer): string[] => (answer.body?.["errors"] as Array<{ field: string }>).map((error) => error.field);
const storedMarkets = () => h.core.store.snapshot().markets;

describe("POST /v1/markets", () => {
  it("stores a trimmed draft for the caller's tenant and answers 201 with a Location header", async () => {
    const answer = await createMarket(validMarket(h, { question: "  Will the new bridge open before 2027?  " }), asAdmin("admin-7"));
    const created = answer.body;

    expect(answer.status).toBe(201);
    expect(answer.headers["location"]).toBe(`${COLLECTION}/${created?.["id"]}`);
    expect(created).toMatchObject({
      tenantId: TENANT_A,
      question: "Will the new bridge open before 2027?",
      description: "Counts the first day the bridge is open to traffic.",
      startingPrice: 0.4,
      fundingAmount: 500,
    });
    expect(created).toMatchObject({
      status: "draft",
      outcome: null,
      version: 1,
      createdBy: "admin-7",
      openedAt: null,
      closedAt: null,
      closedBy: null,
      resolvedAt: null,
      resolvedBy: null,
    });
    expect(created?.["closeTime"]).toBe(validMarket(h)["closeTime"]);
    expect(created?.["createdAt"]).toBe("2026-11-01T10:00:00.000Z");
    expect(created?.["sharing"]).toEqual({ whoMayShare: "members", linkTypes: ["members"] });
    expectContract(COLLECTION, "POST", answer);
  });

  it("stores the sharing policy of the request, each type once and in the fixed order, and returns it with every read", async () => {
    const answer = await createMarket(validMarket(h, { sharing: { whoMayShare: "admins", linkTypes: ["everyone", "members", "everyone"] } }));
    expect(answer.status).toBe(201);
    expectContract(COLLECTION, "POST", answer);

    const policy = { whoMayShare: "admins", linkTypes: ["members", "everyone"] };
    const read = await call(h, "GET", `${COLLECTION}/${answer.body?.["id"]}`);
    expect(read.body?.["sharing"]).toEqual(policy);
    expect((await listMarkets()).body?.["items"][0].sharing).toEqual(policy);
  });

  it("stores an empty description when none is sent", async () => {
    const { description: _omitted, ...request } = validMarket(h);
    const answer = await createMarket(request);
    expect(answer.status).toBe(201);
    expect(answer.body?.["description"]).toBe("");
  });

  it("names every field the schema refuses: missing, unknown and mistyped ones", async () => {
    const answer = await createMarket({ question: 12, bogus: true, startingPrice: "high" });

    expect(answer.status).toBe(400);
    expect(answer.headers["content-type"]).toContain(PROBLEM_JSON);
    expect(answer.body).toMatchObject({ status: 400, code: "validation_failed", type: "urn:chance:problem:validation-failed" });
    expect(fieldsOf(answer)).toEqual(expect.arrayContaining(["bogus", "closeTime", "fundingAmount"]));
    expectContract(COLLECTION, "POST", answer);
  });

  it("answers 400 when the body is a JSON array", async () => {
    expect((await createMarket([])).status).toBe(400);
  });

  it("answers 400 as problem details for malformed JSON", async () => {
    const response = await h.app.inject({
      method: "POST",
      url: COLLECTION,
      headers: { ...(await h.bearer(asAdmin())), "content-type": "application/json" },
      payload: '{"question": ',
    });
    expect(response.statusCode).toBe(400);
    expect(response.headers["content-type"]).toContain(PROBLEM_JSON);
  });

  it("answers 413 as problem details when the body is over the limit", async () => {
    const answer = await createMarket(validMarket(h, { description: "x".repeat(20_000) }));
    expect(answer.status).toBe(413);
    expect(answer.body).toMatchObject({ status: 413 });
  });

  // The contract says number, integer and string: a value of another type is refused, not converted.
  const REFUSED_VALUES: Record<string, Array<[string, Record<string, unknown>]>> = {
    question: [
      ["is too short", { question: "Short?" }],
      ["is only spaces", { question: "               " }],
      ["is over 200 characters", { question: "q".repeat(201) }],
      ["has a control character", { question: "Will it\u0000 rain tomorrow?" }],
      ["is a number", { question: 1_234_567_890 }],
    ],
    description: [
      ["is over 2000 characters", { description: "d".repeat(2001) }],
      ["is null", { description: null }],
    ],
    startingPrice: [
      ["is text", { startingPrice: "0.35" }],
      ["is 0", { startingPrice: 0 }],
      ["is 1", { startingPrice: 1 }],
      ["has three decimals", { startingPrice: 0.123 }],
    ],
    fundingAmount: [
      ["is text", { fundingAmount: "500" }],
      ["is below the minimum", { fundingAmount: 99 }],
      ["is above the maximum", { fundingAmount: 100_001 }],
      ["is not a whole number", { fundingAmount: 100.5 }],
    ],
    closeTime: [
      ["is not a date", { closeTime: "next tuesday" }],
      ["has no time zone", { closeTime: "2027-01-01T10:00:00" }],
      ["is 4 minutes ahead, inside the minimum lead", { closeTime: "2026-11-01T10:04:00.000Z" }],
      ["is in the past", { closeTime: "2026-10-01T10:00:00.000Z" }],
      ["is more than 366 days ahead", { closeTime: "2028-01-01T10:00:00.000Z" }],
    ],
    sharing: [["is null", { sharing: null }]],
    "sharing.whoMayShare": [["is no group of members", { sharing: { whoMayShare: "everyone" } }]],
    "sharing.linkTypes": [
      ["is one type instead of a list", { sharing: { linkTypes: "members" } }],
      ["is too long a list", { sharing: { linkTypes: ["members", "members", "members", "members"] } }],
    ],
    "sharing.linkTypes.1": [["is no type of link", { sharing: { linkTypes: ["members", "friends"] } }]],
    "sharing.until": [["does not exist", { sharing: { until: "2027-01-01T10:00:00.000Z" } }]],
  };

  describe.each(Object.entries(REFUSED_VALUES))("when the %s", (field, cases) => {
    it.each(cases)("answers 400 for a value that %s", async (_reason, patch) => {
      const answer = await createMarket(validMarket(h, patch));

      expect(answer.status).toBe(400);
      expect(answer.body).toMatchObject({ code: "validation_failed" });
      expect(fieldsOf(answer)).toContain(field);
      expectContract(COLLECTION, "POST", answer);
      expect(storedMarkets()).toEqual([]);
    });
  });

  it("answers 400 validation_failed, not a framework error, for an empty body sent as application/json", async () => {
    const answer = await call(h, "POST", COLLECTION, { headers: { "content-type": "application/json" } });

    expect(answer.status).toBe(400);
    expect(answer.body).toMatchObject({ code: "validation_failed" });
    expectContract(COLLECTION, "POST", answer);
  });

  it("answers 429 market_limit_reached with Retry-After when the organization has made as many as a day allows", async () => {
    h.core.rules.set({ ...h.core.rules.get(), dailyLimits: { markets: 1, shareLinks: 1 } });
    expect((await createMarket(validMarket(h))).status).toBe(201);
    h.core.clock.advanceMs(3_600_000);

    const answer = await createMarket(validMarket(h), asAdmin("admin-7"));

    expect(answer.status).toBe(429);
    expect(answer.headers["retry-after"]).toBe(String(23 * 3600));
    expect(answer.body).toMatchObject({ type: "urn:chance:problem:market-limit-reached", title: "Too Many Requests", code: "market_limit_reached" });
    expectContract(COLLECTION, "POST", answer);
    expect(storedMarkets()).toHaveLength(1);
  });

  it("applies the funding bounds that are in force when the request arrives", async () => {
    h.core.rules.set({ ...h.core.rules.get(), marketRules: { fundingMin: 10, fundingMax: 50, minLeadMs: 60_000 } });

    const tooMuch = await createMarket(validMarket(h, { fundingAmount: 60 }));
    const withinBounds = await createMarket(validMarket(h, { fundingAmount: 20 }));

    expect(tooMuch.status).toBe(400);
    expect(withinBounds.status).toBe(201);
  });
});

describe("GET /v1/markets", () => {
  it("lists the newest market first and pages on with the cursor of each response", async () => {
    const created: string[] = [];
    for (let n = 0; n < 5; n += 1) created.push((await draftMarket(h))["id"] as string);
    const nextPage = (previous: Answer) => listMarkets(`limit=2&cursor=${encodeURIComponent(previous.body?.["nextCursor"])}`);

    const first = await listMarkets("limit=2");
    expect(first.status).toBe(200);
    expect(idsOf(first)).toEqual([created[4], created[3]]);
    expect(first.body?.["nextCursor"]).toEqual(expect.any(String));
    expectContract(COLLECTION, "GET", first);

    const second = await nextPage(first);
    expect(idsOf(second)).toEqual([created[2], created[1]]);

    const last = await nextPage(second);
    expect(last.body).toMatchObject({ items: [{ id: created[0] }], nextCursor: null });
    expectContract(COLLECTION, "GET", last);
  });

  it("returns 20 markets when no limit is given and reads limit from the querystring, where it arrives as text", async () => {
    for (let n = 0; n < 21; n += 1) await draftMarket(h);

    const defaultPage = await listMarkets();
    expect(defaultPage.body?.["items"]).toHaveLength(20);
    expect(defaultPage.body?.["nextCursor"]).toEqual(expect.any(String));
    expect((await listMarkets("limit=1")).body?.["items"]).toHaveLength(1);
    expect((await listMarkets("limit=abc")).status).toBe(400);
  });

  it("shows a tenant admin every market, and narrows the list by status", async () => {
    const draft = await draftMarket(h);

    expect(idsOf(await listMarkets())).toEqual([draft["id"]]);
    expect((await listMarkets("status=draft")).body?.["items"]).toHaveLength(1);
    expect((await listMarkets("status=resolved")).body?.["items"]).toEqual([]);
  });

  it("keeps drafts out of a trader's list and answers 403 when a trader filters for them", async () => {
    await draftMarket(h);
    const trader = asTrader();

    expect((await listMarkets("", trader)).body?.["items"]).toEqual([]);
    for (const status of ["draft", "opening"]) {
      const refused = await listMarkets(`status=${status}`, trader);
      expect(refused.status, status).toBe(403);
      expect(refused.body).toMatchObject({ code: "forbidden" });
      expectContract(COLLECTION, "GET", refused);
    }
    expect((await listMarkets("status=open", trader)).status).toBe(200);
  });

  it("shows each tenant only its own markets", async () => {
    const adminA = asAdmin("admin-a", TENANT_A);
    const adminB = asAdmin("admin-b", TENANT_B);
    const ofA = await draftMarket(h, adminA);
    const ofB = await draftMarket(h, adminB);

    const seenByA = await listMarkets("", adminA);
    const seenByB = await listMarkets("", adminB);

    expect(idsOf(seenByA)).toEqual([ofA["id"]]);
    expect(idsOf(seenByB)).toEqual([ofB["id"]]);
    expect(seenByB.body?.["items"][0].tenantId).toBe(TENANT_B);
  });

  it.each([
    ["limit=0", "a limit of 0"],
    ["limit=101", "a limit over 100"],
    ["limit=many", "a limit that is not a number"],
    ["status=pending", "an unknown status"],
    ["cursor=AAAA", "a cursor that is not one of ours"],
    ["sort=asc", "an unknown query parameter"],
  ])("answers 400 for ?%s (%s)", async (query) => {
    const answer = await listMarkets(query);

    expect(answer.status).toBe(400);
    expect(answer.body).toMatchObject({ code: "validation_failed" });
    expectContract(COLLECTION, "GET", answer);
  });
});

describe("GET /v1/markets/{id}", () => {
  it("returns a draft to a tenant admin", async () => {
    const draft = await draftMarket(h);
    const answer = await call(h, "GET", `${COLLECTION}/${draft["id"]}`);

    expect(answer.status).toBe(200);
    expect(answer.body).toEqual(draft);
    expectContract("/v1/markets/{id}", "GET", answer);
  });

  it("hides a draft from a trader behind 404", async () => {
    const draft = await draftMarket(h);
    const answer = await call(h, "GET", `${COLLECTION}/${draft["id"]}`, { token: asTrader() });

    expect(answer.status).toBe(404);
    expect(answer.body).toMatchObject({ code: "not_found", status: 404 });
    expectContract("/v1/markets/{id}", "GET", answer);
  });

  it("answers 404, never 403, for a market of another tenant, exactly as for one that does not exist", async () => {
    const foreign = await draftMarket(h, asAdmin("admin-b", TENANT_B));
    const caller = asAdmin("admin-a", TENANT_A);

    const ofOtherTenant = await call(h, "GET", `${COLLECTION}/${foreign["id"]}`, { token: caller });
    const missing = await call(h, "GET", `${COLLECTION}/${ABSENT_MARKET}`, { token: caller });

    expect(ofOtherTenant.status).toBe(404);
    expect({ ...ofOtherTenant.body, instance: "", detail: "" }).toEqual({ ...missing.body, instance: "", detail: "" });
  });

  it("accepts the id in upper case", async () => {
    const draft = await draftMarket(h);
    const answer = await call(h, "GET", `${COLLECTION}/${String(draft["id"]).toUpperCase()}`);
    expect(answer.status).toBe(200);
  });

  it("answers 400 for an id that is not a UUID", async () => {
    const answer = await call(h, "GET", `${COLLECTION}/not-a-uuid`);

    expect(answer.status).toBe(400);
    expect(answer.body).toMatchObject({ code: "validation_failed" });
    expectContract("/v1/markets/{id}", "GET", answer);
  });
});

describe("a tenant that is not set up yet", () => {
  const SOME_MARKET = `${COLLECTION}/018f3c1e-7a00-7000-8000-0000000000f3`;
  const tenantCreated = {
    eventId: "018f3c1e-7a00-7000-8000-0000000000e1",
    eventType: "si.chance.tenants.TenantCreated.v1",
    tenantId: UNPROVISIONED,
    correlationId: null,
    name: "Acme",
  };

  it("answers 503 tenant_not_ready with Retry-After on every endpoint, and creates nothing", async () => {
    const token = asAdmin("admin-c", UNPROVISIONED);
    const endpoints = [
      { method: "GET", url: COLLECTION, contractPath: COLLECTION },
      { method: "GET", url: SOME_MARKET, contractPath: "/v1/markets/{id}" },
      { method: "POST", url: COLLECTION, contractPath: COLLECTION, body: validMarket(h) },
      { method: "POST", url: `${SOME_MARKET}/open`, contractPath: "/v1/markets/{id}/open" },
      { method: "POST", url: `${SOME_MARKET}/close`, contractPath: "/v1/markets/{id}/close" },
      { method: "POST", url: `${SOME_MARKET}/resolve`, contractPath: "/v1/markets/{id}/resolve", body: { outcome: "NO" } },
      { method: "POST", url: `${SOME_MARKET}/share-links`, contractPath: "/v1/markets/{id}/share-links", body: { type: "members" } },
      { method: "GET", url: `${SOME_MARKET}/share-links`, contractPath: "/v1/markets/{id}/share-links" },
      { method: "DELETE", url: `${SOME_MARKET}/share-links/${ABSENT_MARKET}`, contractPath: "/v1/markets/{id}/share-links/{linkId}" },
    ] as const;

    for (const endpoint of endpoints) {
      const answer = await call(h, endpoint.method, endpoint.url, { token, body: "body" in endpoint ? endpoint.body : undefined });

      expect(answer.status, `${endpoint.method} ${endpoint.url}`).toBe(503);
      expect(answer.headers["retry-after"]).toBe("5");
      expect(answer.headers["content-type"]).toContain(PROBLEM_JSON);
      expect(answer.body).toMatchObject({ code: "tenant_not_ready", type: "urn:chance:problem:tenant-not-ready", status: 503 });
      expectContract(endpoint.contractPath, endpoint.method, answer);
    }
    expect(storedMarkets()).toEqual([]);
  });

  it("serves the tenant once its TenantCreated event has been processed", async () => {
    const token = asAdmin("admin-c", UNPROVISIONED);
    expect((await listMarkets("", token)).status).toBe(503);

    await h.core.useCases.provisionTenant.execute(tenantCreated);

    expect((await listMarkets("", token)).status).toBe(200);
  });

  it("provisions the tenant on its first request when the store runs in local mode", async () => {
    const local = await createHarness({ autoProvision: true, provision: false });
    const answer = await call(local, "POST", COLLECTION, { token: asAdmin("admin-c", UNPROVISIONED), body: validMarket(local) });

    expect(answer.status).toBe(201);
    await local.app.close();
  });
});

describe("a suspended tenant", () => {
  const suspend = (tenantId = TENANT_A) => changeTenantStatus(h.core, tenantId, "suspended", 1);

  it("answers 403 tenant_suspended to create, open, close, resolve and share, and changes nothing", async () => {
    const draft = await draftMarket(h);
    const open = await openedMarket(h);
    const closed = await closedMarket(h);
    await suspend();
    const before = h.core.store.snapshot();
    const endpoints = [
      { method: "POST", url: COLLECTION, body: validMarket(h) },
      { method: "POST", url: `${COLLECTION}/${draft["id"]}/open`, contractPath: "/v1/markets/{id}/open" },
      { method: "POST", url: `${COLLECTION}/${open["id"]}/close`, contractPath: "/v1/markets/{id}/close" },
      { method: "POST", url: `${COLLECTION}/${closed["id"]}/resolve`, contractPath: "/v1/markets/{id}/resolve", body: { outcome: "YES" } },
      { method: "POST", url: `${COLLECTION}/${open["id"]}/share-links`, contractPath: "/v1/markets/{id}/share-links", body: { type: "members" } },
    ] as const;

    for (const endpoint of endpoints) {
      const answer = await call(h, endpoint.method, endpoint.url, { body: "body" in endpoint ? endpoint.body : undefined });

      expect(answer.status, endpoint.url).toBe(403);
      expect(answer.headers["content-type"]).toContain(PROBLEM_JSON);
      expect(answer.headers["retry-after"]).toBeUndefined();
      expect(answer.body).toMatchObject({ status: 403, code: "tenant_suspended", type: "urn:chance:problem:tenant-suspended", instance: endpoint.url });
      expectContract("contractPath" in endpoint ? endpoint.contractPath : COLLECTION, endpoint.method, answer);
    }
    expect(h.core.store.snapshot()).toEqual(before);
  });

  it("still lists and reads markets, for admins and traders", async () => {
    const open = await openedMarket(h);
    await suspend();

    const list = await listMarkets("", asTrader());
    expect(list.status).toBe(200);
    expect(idsOf(list)).toEqual([open["id"]]);
    expectContract(COLLECTION, "GET", list);
    expect((await call(h, "GET", `${COLLECTION}/${open["id"]}`, { token: asAdmin() })).status).toBe(200);
  });

  it("does not touch the other tenants, and serves the tenant again after the reactivation", async () => {
    const open = await openedMarket(h);
    await suspend();
    expect((await createMarket(validMarket(h), asAdmin("admin-1", TENANT_B))).status).toBe(201);

    await changeTenantStatus(h.core, TENANT_A, "active", 2);

    expect((await call(h, "POST", `${COLLECTION}/${open["id"]}/close`)).status).toBe(200);
  });
});
