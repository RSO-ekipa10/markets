import { readFileSync } from "node:fs";
import { STATUS_CODES } from "node:http";
import { parse } from "yaml";
import { describe, expect, it } from "vitest";
import { TradingFundingClient } from "../../src/adapters/trading/trading-funding-client.js";
import { eventSubject, marketClosedEvent, marketOpenedEvent, marketResolvedEvent, shareLinkCreatedEvent } from "../../src/domain/events.js";
import type { EventName } from "../../src/domain/events.js";
import { AUTO_CLOSE_ACTOR } from "../../src/domain/market.js";
import type { Market } from "../../src/domain/market.js";
import { hashShareToken, newShareLink } from "../../src/domain/share-link.js";
import { DEFAULT_SHARING } from "../../src/domain/sharing.js";
import { TENANT_CREATED_TYPE, TENANT_REACTIVATED_TYPE, TENANT_SUSPENDED_TYPE, readTenantEvent } from "../../src/domain/tenant.js";
import type { ConsumedEvent } from "../../src/domain/tenant.js";
import { asyncapi, describedBodies, eventErrors, fundingErrors, openapi, requestErrorsIn, responseErrors, responseErrorsIn, schemaErrors, tenantsAdmission, tradingFunding } from "../support/contracts.js";
import { RecordingLogger, TENANT_A } from "../support/fakes.js";
import { requestBody, requestUrl } from "../support/http.js";
import { SHARED_WITH_ALL, asAdmin, asService, call, closedMarket, createHarness, openedMarket, shareLink } from "../support/harness.js";
import type { TokenOptions } from "../support/tokens.js";

const HTTP_METHODS = new Set(["get", "post", "put", "patch", "delete"]);

interface Operation {
  operationId?: string;
  security?: unknown[];
  requestBody?: Record<string, any>;
  responses: Record<string, any>;
}

interface Documented {
  route: string;
  path: string;
  method: string;
  operation: Operation;
}

/** Every operation of contracts/openapi.yaml with its "METHOD /path" label. */
const documentedOperations = (): Documented[] => {
  const paths = openapi["paths"] as Record<string, Record<string, Operation>>;
  const found: Documented[] = [];
  for (const [path, item] of Object.entries(paths)) {
    for (const [method, operation] of Object.entries(item)) {
      if (HTTP_METHODS.has(method)) found.push({ route: `${method.toUpperCase()} ${path}`, path, method, operation });
    }
  }
  return found;
};

/** An operation without security requirements is public: the health probes. */
const isPublic = ({ operation }: Documented): boolean => Array.isArray(operation.security) && operation.security.length === 0;

/** All `$ref` targets of a spec (without the leading `#/`). */
const referencedPointers = (spec: object): string[] =>
  [...JSON.stringify(spec).matchAll(/"\$ref":"#\/([^"]+)"/g)].map((match) => match[1] ?? "");

const lookup = (spec: object, pointer: string): unknown =>
  pointer.split("/").reduce<unknown>((node, key) => (node as Record<string, unknown> | undefined)?.[key], spec);

const expectResolvable = (spec: object): void => {
  for (const pointer of referencedPointers(spec)) {
    expect(lookup(spec, pointer), `reference #/${pointer}`).toBeDefined();
  }
};

/** The response object behind a response entry, following a `components/responses` reference. */
const inlineResponse = (entry: Record<string, any>): Record<string, any> =>
  entry.$ref ? openapi["components"].responses[entry.$ref.split("/").pop() ?? ""] : entry;

describe("contracts/openapi.yaml", () => {
  describe("structure", () => {
    it("lists exactly the routes the application registers", async () => {
      const harness = await createHarness();
      const registered = harness.app.registeredRoutes
        .filter((route) => route.method !== "HEAD" && route.method !== "OPTIONS")
        .map((route) => `${route.method} ${route.url.replace(/:(\w+)/g, "{$1}")}`)
        .sort();
      await harness.app.close();

      expect(registered).toHaveLength(14);
      expect(registered).toEqual(documentedOperations().map(({ route }) => route).sort());
    });

    it("is OpenAPI 3.1 with a bearer scheme, unique operation ids and resolvable references", () => {
      expect(openapi["openapi"]).toMatch(/^3\.1\./);
      expect(openapi["components"].securitySchemes.bearerAuth).toMatchObject({ type: "http", scheme: "bearer", bearerFormat: "JWT" });
      expect(openapi["security"]).toEqual([{ bearerAuth: [] }]);

      const ids = documentedOperations().map(({ operation }) => operation.operationId ?? "");
      expect(ids.every(Boolean)).toBe(true);
      expect(new Set(ids).size).toBe(ids.length);

      expectResolvable(openapi);
    });

    it("leaves only the health probes without a security requirement, and gives two operations one of their own", () => {
      const publicPaths = documentedOperations().filter(isPublic).map(({ path }) => path);
      expect(publicPaths.sort()).toEqual(["/health/live", "/health/ready", "/health/startup"]);

      const own = documentedOperations().filter((entry) => !isPublic(entry) && entry.operation.security !== undefined);
      expect(Object.fromEntries(own.map(({ path, operation }) => [path, operation.security]))).toEqual({
        "/v1/shared-markets/lookup": [{}, { bearerAuth: [] }],
        "/v1/internal/share-links/admission": [{ serviceToken: [] }],
      });
    });

    it("shows an example of every body, each one valid", () => {
      for (const { where, schema, examples } of describedBodies()) {
        expect(examples, where).not.toHaveLength(0);
        for (const example of examples) expect(schemaErrors(schema, example), where).toEqual([]);
      }
    });

    it("shows problems the way the service writes them: type and title follow from code and status", () => {
      for (const { where, status, examples } of describedBodies()) {
        if (status === null || status < 400) continue;
        for (const example of examples as { code: string; detail: string }[]) {
          const type = `urn:chance:problem:${example.code.replaceAll("_", "-")}`;
          expect(example, where).toMatchObject({ type, title: STATUS_CODES[status], status, instance: expect.stringMatching(/^\//) });
          expect(example.detail, where).toMatch(/\S/);
        }
      }
    });
  });

  describe("responses", () => {
    const authenticated = () => documentedOperations().filter((entry) => !isPublic(entry));

    it("documents 503 with a Retry-After header on every authenticated operation, through one shared response", () => {
      const shared = openapi["components"].responses.ServiceUnavailable;
      expect(shared.headers["Retry-After"]).toMatchObject({ schema: { type: "integer" } });
      expect(Object.keys(shared.content)).toEqual(["application/problem+json"]);

      for (const { route, operation } of authenticated()) {
        expect(operation.responses["503"], route).toEqual({ $ref: "#/components/responses/ServiceUnavailable" });
      }
      expect(authenticated()).toHaveLength(11);
    });

    it("documents the problem+json answer of every error status", () => {
      for (const { route, operation } of documentedOperations()) {
        const errors = Object.entries(operation.responses).filter(([status]) => Number(status) >= 400);
        for (const [status, response] of errors) {
          expect(Object.keys(inlineResponse(response).content), `${route} ${status}`).toEqual(["application/problem+json"]);
        }
      }
    });

    it("documents Cache-Control on every success answer of the API, and the answers of opening a market", () => {
      for (const { route, operation } of authenticated()) {
        const successes = Object.entries(operation.responses).filter(([status]) => status.startsWith("2"));
        for (const [status, response] of successes) {
          expect(response.headers?.["Cache-Control"], `${route} ${status}`).toEqual({ $ref: "#/components/headers/CacheControl" });
        }
      }
      const opening = openapi["paths"]["/v1/markets/{id}/open"].post.responses as Record<string, unknown>;
      expect(Object.keys(opening).sort()).toEqual(["200", "202", "400", "401", "403", "404", "409", "413", "414", "415", "502", "503"]);
    });

    it("documents what the framework answers before a handler runs: a body or a path it does not take", async () => {
      const h = await createHarness();
      const authorization = await h.bearer(asAdmin());
      const send = async (path: string, url: string, type: string, payload: string) => {
        const answer = await h.app.inject({ method: "POST", url, headers: { ...authorization, "content-type": type }, payload });
        expect(responseErrors(path, "POST", answer.statusCode, answer.json()), url).toEqual([]);
        return answer.statusCode;
      };

      expect(await send("/v1/markets", "/v1/markets", "application/json", JSON.stringify("x".repeat(16 * 1024)))).toBe(413);
      expect(await send("/v1/markets", "/v1/markets", "application/xml", "<market/>")).toBe(415);
      expect(await send("/v1/markets/{id}/close", `/v1/markets/${"a".repeat(513)}/close`, "application/json", "")).toBe(414);
      await h.app.close();
    });
  });
});

describe("contracts/asyncapi.yaml", () => {
  const ctx = {
    eventId: "018f3c1e-7a00-7000-8000-000000000001",
    now: new Date("2026-11-01T10:00:00.000Z"),
    correlationId: "corr-1",
    causationId: "req-1",
  };

  const market = (status: Market["status"], extra: Partial<Market> = {}): Market => ({
    status,
    outcome: null,
    version: 3,
    id: "018f3c1e-7a00-7000-8000-000000000011",
    tenantId: TENANT_A,
    question: "Will the new bridge open before 2027?",
    description: "",
    startingPrice: 0.4,
    fundingAmount: 500,
    closeTime: new Date("2026-12-01T10:00:00.000Z"),
    createdBy: "admin-1",
    createdAt: ctx.now,
    updatedAt: ctx.now,
    openedAt: ctx.now,
    closedAt: null,
    closedBy: null,
    resolvedAt: null,
    resolvedBy: null,
    sharing: DEFAULT_SHARING,
    ...extra,
  });

  const closedState = { closedAt: ctx.now, closedBy: "admin-2" };
  const closedByService = { closedAt: ctx.now, closedBy: AUTO_CLOSE_ACTOR };

  it("is AsyncAPI 3.0 with one channel and one send operation per published event, and the three consumed tenant events", () => {
    expect(asyncapi["asyncapi"]).toMatch(/^3.0./);

    const published: EventName[] = ["MarketOpened", "MarketClosed", "MarketResolved", "ShareLinkCreated", "ShareLinkRevoked"];
    const addresses = Object.values(asyncapi["channels"] as Record<string, { address: string }>).map(({ address }) => address);
    const consumed = ["TenantCreated", "TenantSuspended", "TenantReactivated"].map((name) => `chance.tenants.${name}.{tenantId}`);
    const expectedAddresses = [...published.map((name) => eventSubject(name, "{tenantId}")), ...consumed];
    expect(addresses.sort()).toEqual(expectedAddresses.sort());

    const actions = Object.values(asyncapi["operations"] as Record<string, { action: string }>).map(({ action }) => action);
    expect(actions.sort()).toEqual(["receive", "receive", "receive", "send", "send", "send", "send", "send"]);
  });

  it("accepts what the event builders of a market produce", () => {
    const resolvedState = { ...closedState, resolvedAt: ctx.now, resolvedBy: "admin-2", outcome: "YES" as const, version: 5 };
    const accepted: Array<[string, unknown]> = [
      ["MarketOpenedEvent", marketOpenedEvent(market("open"), ctx)],
      ["MarketClosedEvent", marketClosedEvent(market("closed", { ...closedState, version: 4 }), ctx)],
      ["MarketClosedEvent", marketClosedEvent(market("closed", { ...closedByService, version: 4 }), ctx)],
      ["MarketResolvedEvent", marketResolvedEvent(market("resolved", resolvedState), ctx)],
      ["MarketResolvedEvent", marketResolvedEvent(market("resolved", { ...resolvedState, outcome: "INVALID" }), ctx)],
    ];
    for (const [schema, event] of accepted) {
      expect(eventErrors(schema, event), schema).toEqual([]);
    }
  });

  it("accepts the events the use cases write to the outbox, in the order they were written", async () => {
    const h = await createHarness();
    const closed = await closedMarket(h, asAdmin("creator-1"));
    await call(h, "POST", `/v1/markets/${closed["id"]}/resolve`, { token: asAdmin("creator-1"), body: { outcome: "NO" } });
    const link = await shareLink(h, closed, { type: "members" });
    await call(h, "DELETE", `/v1/markets/${closed["id"]}/share-links/${link["id"]}`);

    const schemaByType: Record<string, string> = {
      "si.chance.markets.MarketOpened.v1": "MarketOpenedEvent",
      "si.chance.markets.MarketClosed.v1": "MarketClosedEvent",
      "si.chance.markets.MarketResolved.v1": "MarketResolvedEvent",
      "si.chance.markets.ShareLinkCreated.v1": "ShareLinkCreatedEvent",
      "si.chance.markets.ShareLinkRevoked.v1": "ShareLinkRevokedEvent",
    };
    const outbox = h.core.store.snapshot().outbox;
    expect(outbox.map((row) => row.type)).toEqual(Object.keys(schemaByType));
    for (const row of outbox) {
      expect(eventErrors(schemaByType[row.type] ?? "", row.payload), row.type).toEqual([]);
      expect(row.id).toBe(row.payload.id);
      expect(row.subject).toBe(eventSubject(row.type.split(".")[3] as EventName, TENANT_A));
    }
    await h.app.close();
  });

  describe("the tenant events it consumes", () => {
    const envelope = { specversion: "1.0", id: "018f3c1e-7a00-7000-8000-000000000e02", tenantid: TENANT_A, correlationid: "corr-1" };
    const created = { ...envelope, type: TENANT_CREATED_TYPE, data: { tenantId: TENANT_A, name: "Acme", slug: "acme", createdAt: "2026-11-01T10:00:00Z" } };
    const suspended = {
      ...envelope,
      type: TENANT_SUSPENDED_TYPE,
      data: { tenantId: TENANT_A, reason: "spam", statusVersion: 1, suspendedAt: "2026-11-01T10:00:00Z" },
    };
    const reactivated = { ...envelope, type: TENANT_REACTIVATED_TYPE, data: { tenantId: TENANT_A, statusVersion: 2, reactivatedAt: "2026-11-02T10:00:00Z" } };

    it("accepts the events as the tenants service publishes them, and the readers take the same events", () => {
      const samples: Array<[string, Record<string, unknown>, ConsumedEvent["kind"]]> = [
        ["TenantCreatedEvent", created, "tenant_created"],
        ["TenantSuspendedEvent", suspended, "tenant_status"],
        ["TenantReactivatedEvent", reactivated, "tenant_status"],
      ];
      for (const [schema, event, kind] of samples) {
        expect(eventErrors(schema, event), schema).toEqual([]);
        expect(readTenantEvent(event).kind, schema).toBe(kind);
      }
    });

    it("rejects a status event without a status version, which the readers skip as well", () => {
      for (const [schema, event] of [["TenantSuspendedEvent", suspended], ["TenantReactivatedEvent", reactivated]] as const) {
        const broken = { ...event, data: { tenantId: TENANT_A } };
        expect(eventErrors(schema, broken), schema).not.toEqual([]);
        expect(readTenantEvent(broken).kind, schema).toBe("ignored");
      }
    });
  });

  describe("rejects an event that breaks the contract", () => {
    const opened = () => marketOpenedEvent(market("open"), ctx);
    const resolved = () =>
      marketResolvedEvent(market("resolved", { ...closedState, outcome: "YES", resolvedAt: ctx.now, resolvedBy: "a", version: 5 }), ctx);

    const broken: Array<[string, string, () => unknown]> = [
      ["without the tenant id", "MarketOpenedEvent", () => {
        const { tenantid: _removed, ...rest } = opened();
        return rest;
      }],
      ["with another specversion", "MarketOpenedEvent", () => ({ ...opened(), specversion: "0.3" })],
      ["with the type of another event", "MarketOpenedEvent", () => ({ ...opened(), type: "si.chance.markets.MarketClosed.v1" })],
      // A field the contract does not know, such as an e-mail address, must not slip into the data.
      ["with an unknown data field", "MarketOpenedEvent", () => ({ ...opened(), data: { ...opened().data, email: "someone@example.test" } })],
      ["with an id that is not a UUID", "MarketOpenedEvent", () => ({ ...opened(), id: "not-a-uuid" })],
      ["with an outcome the contract does not have", "MarketResolvedEvent", () => ({ ...resolved(), data: { outcome: "MAYBE" } })],
      ["with the addresses of a share link", "ShareLinkCreatedEvent", () => ({ ...linkCreated(), data: { ...linkCreated().data, emails: ["ana@example.test"] } })],
      ["with the token of a share link", "ShareLinkCreatedEvent", () => ({ ...linkCreated(), data: { ...linkCreated().data, token: TOKEN } })],
    ];

    it.each(broken)("%s", (_label, schema, build) => {
      expect(eventErrors(schema, build())).not.toEqual([]);
    });
  });

  it("names the closedBy of the automatic close as its example, and in the description of the API's field", () => {
    expect(asyncapi["components"]["schemas"]["MarketClosedData"]["properties"]["closedBy"]["examples"]).toContain(AUTO_CLOSE_ACTOR);
    expect(openapi["components"]["schemas"]["Market"]["properties"]["closedBy"]["description"]).toContain(AUTO_CLOSE_ACTOR);
  });

  it("accepts a share link with addresses and an expiry, and finds neither them nor the token in the event", () => {
    const event = linkCreated();
    expect(eventErrors("ShareLinkCreatedEvent", event)).toEqual([]);
    expect(event.data).toMatchObject({ linkType: "profiles", expiresAt: "2026-11-02T10:00:00.000Z" });
    expect(JSON.stringify(event)).not.toMatch(new RegExp(`${TOKEN}|${hashShareToken(TOKEN)}|example\\.test`));
  });

  const TOKEN = "T".repeat(43);
  const linkCreated = () =>
    shareLinkCreatedEvent(
      newShareLink({
        id: "018f3c1e-7a00-7000-8000-000000000021", tenantId: TENANT_A, marketId: "018f3c1e-7a00-7000-8000-000000000011", createdBy: "trader-1",
        type: "profiles", emails: ["ana@example.test"], tokenHash: hashShareToken(TOKEN), now: ctx.now, expiresAt: "2026-11-02T10:00:00Z",
      }),
      ctx,
    );
});

describe("contracts/external/tenants-markets-admission.openapi.yaml", () => {
  const path = "/v1/internal/share-links/admission";
  const agreed = tenantsAdmission["paths"][path].post;
  const offered = openapi["paths"][path].post;

  /** A schema with its references filled in and its prose left out, so that two files can be compared. */
  function plain(spec: object, node: unknown): unknown {
    if (Array.isArray(node)) return node.map((item) => plain(spec, item));
    if (typeof node !== "object" || node === null) return node;
    if ("$ref" in node) return plain(spec, lookup(spec, String(node.$ref).replace("#/", "")));
    return Object.fromEntries(Object.entries(node).filter(([key]) => key !== "description").map(([key, value]) => [key, plain(spec, value)]));
  }
  const jsonSchema = (spec: object, body: Record<string, any>): unknown => plain(spec, body["content"]["application/json"].schema);

  it("agrees with contracts/openapi.yaml on the request, the answer and every status that tenants knows", () => {
    expect(jsonSchema(openapi, offered.requestBody)).toEqual(jsonSchema(tenantsAdmission, agreed.requestBody));
    expect(jsonSchema(openapi, offered.responses["200"])).toEqual(jsonSchema(tenantsAdmission, agreed.responses["200"]));
    expect(offered.security).toEqual(tenantsAdmission["security"]);
    expect(Object.keys(offered.responses)).toEqual(expect.arrayContaining(Object.keys(agreed.responses)));
  });

  it("is answered as tenants reads it, whatever the answer", async () => {
    const h = await createHarness();
    const market = await openedMarket(h, asAdmin(), SHARED_WITH_ALL);
    const ask = (token: unknown, email: string | null = null, service: TokenOptions | null = asService()) =>
      call(h, "POST", path, { token: service, body: { token, userEmail: email, emailVerified: email !== null } });
    const everyone = await shareLink(h, market);
    const members = await shareLink(h, market, { type: "members" });
    const profiles = await shareLink(h, market, { type: "profiles", emails: ["ana@example.test"] });

    const answers: Array<[number, string | undefined, Awaited<ReturnType<typeof ask>>]> = [
      [200, "join", await ask(everyone["token"])],
      [200, "members_only", await ask(members["token"])],
      [200, "join", await ask(profiles["token"], "ana@example.test")],
      [200, "denied", await ask(profiles["token"], "eva@example.test")],
      [400, undefined, await ask("too-short")],
      [401, undefined, await ask(everyone["token"], null, null)],
      [403, undefined, await ask(everyone["token"], null, asService("payments"))],
      [404, undefined, await ask("x".repeat(43))],
    ];

    for (const [status, decision, answer] of answers) {
      expect(answer.status).toBe(status);
      expect(answer.body?.["decision"]).toBe(decision);
      expect(responseErrorsIn(tenantsAdmission, path, "POST", status, answer.body), `${status}`).toEqual([]);
    }
    await h.app.close();
  });

  it("allows the bodies the endpoint takes and forbids the ones it refuses", async () => {
    const h = await createHarness();
    const token = "x".repeat(43);
    const valid = { token, userEmail: "ana@example.test", emailVerified: true };
    const bodies: unknown[] = [
      valid,
      { ...valid, userEmail: null, emailVerified: false },
      { ...valid, userEmail: "" },
      { ...valid, userEmail: "a".repeat(320) },
      { ...valid, userEmail: "a".repeat(321) },
      { ...valid, token: `${token}x` },
      { ...valid, token: `${"x".repeat(42)}+` },
      { ...valid, token: null },
      { ...valid, emailVerified: "true" },
      { ...valid, emailVerified: null },
      { ...valid, tenantId: TENANT_A },
      { token, userEmail: null },
      { token, emailVerified: false },
      { userEmail: null, emailVerified: false },
    ];

    for (const body of bodies) {
      const allowed = requestErrorsIn(tenantsAdmission, path, "POST", body).length === 0;
      const answer = await call(h, "POST", path, { token: asService(), body });
      // No link has this token, so a body that passes ends in 404.
      expect(answer.status, JSON.stringify(body)).toBe(allowed ? 404 : 400);
    }
    await h.app.close();
  });
});

describe("contracts/outgoing/trading-market-funding.openapi.yaml", () => {
  const path = "/v1/internal/market-funding";
  const operation = tradingFunding["paths"][path].post;
  const marketId = "018f3c1e-7a00-7000-8000-000000000011";
  const body = { marketId, tenantId: TENANT_A, creatorId: "admin-1", amount: 500 };

  it("is OpenAPI 3.1 with one POST operation, a bearer scheme and resolvable references", () => {
    expect(tradingFunding["openapi"]).toMatch(/^3\.1\./);
    expect(Object.keys(tradingFunding["paths"])).toEqual([path]);
    expect(Object.keys(tradingFunding["paths"][path])).toEqual(["post"]);
    expect(operation.operationId).toBe("fundMarket");
    expect(tradingFunding["components"].securitySchemes.serviceToken).toMatchObject({ type: "http", scheme: "bearer" });
    expect(tradingFunding["security"]).toEqual([{ serviceToken: [] }]);

    expect(referencedPointers(tradingFunding).length).toBeGreaterThan(0);
    expectResolvable(tradingFunding);
  });

  it("names the internal address the chart renders for trading", () => {
    const values = parse(readFileSync(new URL("../../helm/values.yaml", import.meta.url), "utf8")) as { trading: { host: string; port: number } };
    const urls = tradingFunding["servers"].map((server: { url: string }) => server.url);
    expect(urls).toEqual([`http://${values.trading.host}:${values.trading.port}`]);
  });

  it("requires the Idempotency-Key and documents every answer the client reads, problems as problem+json", () => {
    expect(operation.parameters).toEqual([expect.objectContaining({ name: "Idempotency-Key", in: "header", required: true })]);
    expect(Object.keys(operation.responses).sort()).toEqual(["200", "201", "400", "401", "403", "404", "409", "422", "503"]);
    for (const [status, response] of Object.entries(operation.responses as Record<string, { content: Record<string, unknown> }>)) {
      const mediaType = Number(status) < 300 ? "application/json" : "application/problem+json";
      expect(Object.keys(response.content), status).toEqual([mediaType]);
    }
  });

  describe("fixes the fields of the request and the answers", () => {
    it("declares the required fields", () => {
      const schemas = tradingFunding["components"].schemas;
      expect(schemas.MarketFundingRequest.required).toEqual(["marketId", "tenantId", "creatorId", "amount"]);
      expect(schemas.MarketFundingRequest.additionalProperties).toBe(false);
      expect(schemas.MarketFunding.required).toEqual(["marketId", "amount"]);
      expect(schemas.Problem.required).toEqual(["type", "title", "status"]);
    });

    const problem = { type: "urn:chance:problem:insufficient-credits", title: "No credits", status: 409, code: "insufficient_credits" };
    const valid: Array<[string, string, unknown]> = [
      ["a request", "MarketFundingRequest", body],
      ["a funding answer", "MarketFunding", { marketId, amount: 500, fundedAt: "2026-11-01T10:00:00Z" }],
      ["a problem", "Problem", problem],
    ];
    const invalid: Array<[string, string, unknown]> = [
      ["a request with amount 0", "MarketFundingRequest", { ...body, amount: 0 }],
      ["a request above the maximum amount", "MarketFundingRequest", { ...body, amount: 1_000_001 }],
      ["a request with a market id that is not a UUID", "MarketFundingRequest", { ...body, marketId: "m-1" }],
      ["a request with an extra field", "MarketFundingRequest", { ...body, extra: true }],
      ["a funding answer without an amount", "MarketFunding", { marketId }],
      ["a problem without type and status", "Problem", { title: "No credits" }],
    ];

    it.each(valid)("accepts %s", (_label, schema, value) => {
      expect(fundingErrors(schema, value)).toEqual([]);
    });

    it.each(invalid)("rejects %s", (_label, schema, value) => {
      expect(fundingErrors(schema, value)).not.toEqual([]);
    });
  });

  it("is what TradingFundingClient sends", async () => {
    const sent: Array<{ url: string; init: RequestInit }> = [];
    const client = new TradingFundingClient({
      baseUrl: "http://trading:8081",
      tokens: { token: () => Promise.resolve("service-token") },
      policy: { timeoutMs: 1000, retries: 0, circuitFailures: 5, circuitHalfOpenMs: 10_000 },
      logger: new RecordingLogger(),
      fetch: (url, init) => {
        sent.push({ url: requestUrl(url), init: init ?? {} });
        return Promise.resolve(new Response(JSON.stringify({ marketId, amount: 500 }), { status: 201 }));
      },
    });

    expect(await client.fund(body, marketId)).toEqual({ kind: "funded" });

    expect(sent).toHaveLength(1);
    const [call] = sent;
    const target = new URL(call?.url ?? "");
    expect(target.origin + target.pathname).toBe(`${tradingFunding["servers"][0].url}${path}`);
    expect(call?.init.method).toBe("POST");
    const headers = call?.init.headers as Record<string, string>;
    expect(headers["idempotency-key"]).toBe(marketId);
    expect(headers["authorization"]).toBe("Bearer service-token");
    expect(fundingErrors("MarketFundingRequest", JSON.parse(requestBody(call?.init)))).toEqual([]);
  });
});
