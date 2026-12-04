import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { describe, expect, it } from "vitest";
import { TradingFundingClient } from "../../src/adapters/trading/trading-funding-client.js";
import { eventSubject, marketClosedEvent, marketOpenedEvent, marketResolvedEvent } from "../../src/domain/events.js";
import type { EventName } from "../../src/domain/events.js";
import type { Market } from "../../src/domain/market.js";
import { asyncapi, eventErrors, fundingErrors, openapi, tradingFunding } from "../support/contracts.js";
import { RecordingLogger, TENANT_A } from "../support/fakes.js";
import { requestBody, requestUrl } from "../support/http.js";
import { asAdmin, call, closedMarket, createHarness } from "../support/harness.js";

const METHODS = ["get", "post", "put", "patch", "delete"];

interface Operation {
  operationId?: string;
  security?: unknown[];
  responses: Record<string, any>;
}

const operations = (): Array<{ path: string; method: string; operation: Operation }> =>
  Object.entries(openapi["paths"] as Record<string, Record<string, Operation>>).flatMap(([path, item]) =>
    Object.entries(item)
      .filter(([method]) => METHODS.includes(method))
      .map(([method, operation]) => ({ path, method, operation })),
  );
const isOpen = (operation: Operation): boolean => Array.isArray(operation.security) && operation.security.length === 0;

describe("contracts/openapi.yaml", () => {
  it("lists exactly the routes the application registers", async () => {
    const harness = await createHarness();
    const registered = harness.app.registeredRoutes
      .filter((route) => !["HEAD", "OPTIONS"].includes(route.method))
      .map((route) => `${route.method} ${route.url.replace(/:(\w+)/g, "{$1}")}`)
      .sort();
    const documented = operations()
      .map(({ path, method }) => `${method.toUpperCase()} ${path}`)
      .sort();
    await harness.app.close();

    expect(registered).toHaveLength(9);
    expect(registered).toEqual(documented);
  });

  it("is OpenAPI 3.1 with a bearer scheme, unique operation ids and resolvable references", () => {
    expect(openapi["openapi"]).toMatch(/^3\.1\./);
    expect(openapi["components"].securitySchemes.bearerAuth).toMatchObject({ type: "http", scheme: "bearer", bearerFormat: "JWT" });
    expect(openapi["security"]).toEqual([{ bearerAuth: [] }]);

    const ids = operations().map(({ operation }) => operation.operationId ?? "");
    expect(ids.every(Boolean)).toBe(true);
    expect(new Set(ids).size).toBe(ids.length);

    const refs = [...JSON.stringify(openapi).matchAll(/"\$ref":"#\/([^"]+)"/g)].map((match) => match[1] ?? "");
    for (const ref of refs) {
      const target = ref.split("/").reduce<unknown>((node, key) => (node as Record<string, unknown> | undefined)?.[key], openapi);
      expect(target, `reference #/${ref}`).toBeDefined();
    }
  });

  it("leaves only the health probes without a security requirement", () => {
    const open = operations().filter(({ operation }) => isOpen(operation)).map(({ path }) => path);
    expect(open.sort()).toEqual(["/health/live", "/health/ready", "/health/startup"]);
  });

  it("documents 503 with a Retry-After header on every authenticated operation, through one shared response", () => {
    const shared = openapi["components"].responses.ServiceUnavailable;
    expect(shared.headers["Retry-After"]).toMatchObject({ schema: { type: "integer" } });
    expect(Object.keys(shared.content)).toEqual(["application/problem+json"]);

    const authenticated = operations().filter(({ operation }) => !isOpen(operation));
    for (const { path, method, operation } of authenticated) {
      expect(operation.responses["503"], `${method} ${path}`).toEqual({ $ref: "#/components/responses/ServiceUnavailable" });
    }
    expect(authenticated).toHaveLength(6);
  });

  it("documents the problem+json answer of every error status", () => {
    for (const { method, operation } of operations()) {
      for (const [status, response] of Object.entries(operation.responses)) {
        if (Number(status) < 400) continue;
        const resolved = response.$ref ? openapi["components"].responses[String(response.$ref).split("/").pop() ?? ""] : response;
        expect(Object.keys(resolved.content), `${method} ${status}`).toEqual(["application/problem+json"]);
      }
    }
  });

  it("documents Cache-Control on every success answer of the API, and the answers of opening a market", () => {
    for (const { path, method, operation } of operations().filter(({ operation }) => !isOpen(operation))) {
      for (const [status, response] of Object.entries(operation.responses)) {
        if (!status.startsWith("2")) continue;
        expect(response.headers?.["Cache-Control"], `${method} ${path} ${status}`).toEqual({ $ref: "#/components/headers/CacheControl" });
      }
    }
    const open = openapi["paths"]["/v1/markets/{id}/open"].post.responses as Record<string, unknown>;
    expect(Object.keys(open).sort()).toEqual(["200", "202", "400", "401", "403", "404", "409", "502", "503"]);
  });
});

describe("contracts/asyncapi.yaml", () => {
  const ctx = { eventId: "018f3c1e-7a00-7000-8000-000000000001", now: new Date("2026-11-01T10:00:00.000Z"), correlationId: "corr-1", causationId: "req-1" };
  const market = (status: Market["status"], extra: Partial<Market> = {}): Market => ({
    id: "018f3c1e-7a00-7000-8000-000000000011",
    tenantId: TENANT_A,
    question: "Will the new bridge open before 2027?",
    description: "",
    closeTime: new Date("2026-12-01T10:00:00.000Z"),
    startingPrice: 0.4,
    fundingAmount: 500,
    status,
    outcome: null,
    version: 3,
    createdBy: "admin-1",
    createdAt: ctx.now,
    updatedAt: ctx.now,
    openedAt: ctx.now,
    closedAt: null,
    closedBy: null,
    resolvedAt: null,
    resolvedBy: null,
    ...extra,
  });

  it("is AsyncAPI 3.0 with one channel and one send operation per published event, and the consumed TenantCreated", () => {
    expect(asyncapi["asyncapi"]).toMatch(/^3.0./);
    const names: EventName[] = ["MarketOpened", "MarketClosed", "MarketResolved"];
    const channels = Object.values(asyncapi["channels"] as Record<string, { address: string }>).map((channel) => channel.address).sort();
    expect(channels).toEqual([...names.map((name) => eventSubject(name, "{tenantId}")), "chance.tenants.TenantCreated.{tenantId}"].sort());
    const actions = Object.values(asyncapi["operations"] as Record<string, { action: string }>).map((operation) => operation.action).sort();
    expect(actions).toEqual(["receive", "send", "send", "send"]);
  });

  it("accepts what the three event builders produce", () => {
    expect(eventErrors("MarketOpenedEvent", marketOpenedEvent(market("open"), ctx))).toEqual([]);
    const closed = market("closed", { closedAt: ctx.now, closedBy: "admin-2", version: 4 });
    expect(eventErrors("MarketClosedEvent", marketClosedEvent(closed, ctx))).toEqual([]);
    const resolved = market("resolved", { closedAt: ctx.now, closedBy: "admin-2", resolvedAt: ctx.now, resolvedBy: "admin-2", outcome: "YES", version: 5 });
    expect(eventErrors("MarketResolvedEvent", marketResolvedEvent(resolved, ctx))).toEqual([]);
  });

  it("accepts the events the use cases write to the outbox, in the order they were written", async () => {
    const h = await createHarness();
    const closed = await closedMarket(h, asAdmin("creator-1"));
    await call(h, "POST", `/v1/markets/${closed["id"]}/resolve`, { token: asAdmin("creator-1"), body: { outcome: "NO" } });

    const bySchema: Record<string, string> = {
      "si.chance.markets.MarketOpened.v1": "MarketOpenedEvent",
      "si.chance.markets.MarketClosed.v1": "MarketClosedEvent",
      "si.chance.markets.MarketResolved.v1": "MarketResolvedEvent",
    };
    const rows = h.core.store.snapshot().outbox;
    expect(rows.map((row) => row.type)).toEqual(Object.keys(bySchema));
    for (const row of rows) {
      expect(eventErrors(bySchema[row.type] ?? "", row.payload), row.type).toEqual([]);
      expect(row.id).toBe(row.payload.id);
      expect(row.subject).toBe(eventSubject(row.type.split(".")[3] as EventName, TENANT_A));
    }
    await h.app.close();
  });

  it("rejects an event that breaks the contract", () => {
    const good = marketOpenedEvent(market("open"), ctx);
    const { tenantid: _removed, ...withoutTenant } = good;
    expect(eventErrors("MarketOpenedEvent", withoutTenant)).not.toEqual([]);
    expect(eventErrors("MarketOpenedEvent", { ...good, specversion: "0.3" })).not.toEqual([]);
    expect(eventErrors("MarketOpenedEvent", { ...good, type: "si.chance.markets.MarketClosed.v1" })).not.toEqual([]);
    // A field the contract does not know, such as an e-mail address, must not slip into the data (DM-14).
    expect(eventErrors("MarketOpenedEvent", { ...good, data: { ...good.data, email: "someone@example.test" } })).not.toEqual([]);
    expect(eventErrors("MarketOpenedEvent", { ...good, id: "not-a-uuid" })).not.toEqual([]);
    expect(eventErrors("MarketResolvedEvent", { ...marketResolvedEvent(market("resolved", { outcome: "YES", closedAt: ctx.now, resolvedAt: ctx.now, resolvedBy: "a", version: 5 }), ctx), data: { outcome: "MAYBE" } })).not.toEqual([]);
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

    const refs = [...JSON.stringify(tradingFunding).matchAll(/"\$ref":"#\/([^"]+)"/g)].map((match) => match[1] ?? "");
    expect(refs.length).toBeGreaterThan(0);
    for (const ref of refs) {
      const target = ref.split("/").reduce<unknown>((node, key) => (node as Record<string, unknown> | undefined)?.[key], tradingFunding);
      expect(target, `reference #/${ref}`).toBeDefined();
    }
  });

  it("names the internal address the chart renders for trading", () => {
    const values = parse(readFileSync(new URL("../../helm/values.yaml", import.meta.url), "utf8")) as { trading: { host: string; port: number } };
    expect(tradingFunding["servers"].map((server: { url: string }) => server.url)).toEqual([`http://${values.trading.host}:${values.trading.port}`]);
  });

  it("requires the Idempotency-Key and documents every answer the client reads, problems as problem+json", () => {
    expect(operation.parameters).toEqual([expect.objectContaining({ name: "Idempotency-Key", in: "header", required: true })]);
    expect(Object.keys(operation.responses).sort()).toEqual(["200", "201", "400", "401", "403", "404", "409", "422", "503"]);
    for (const [status, response] of Object.entries(operation.responses as Record<string, { content: Record<string, unknown> }>)) {
      expect(Object.keys(response.content), status).toEqual([Number(status) < 300 ? "application/json" : "application/problem+json"]);
    }
  });

  it("fixes the fields of the request and the answers", () => {
    const schemas = tradingFunding["components"].schemas;
    expect(schemas.MarketFundingRequest.required).toEqual(["marketId", "tenantId", "creatorId", "amount"]);
    expect(schemas.MarketFundingRequest.additionalProperties).toBe(false);
    expect(schemas.MarketFunding.required).toEqual(["marketId", "amount"]);
    expect(schemas.Problem.required).toEqual(["type", "title", "status"]);

    expect(fundingErrors("MarketFundingRequest", body)).toEqual([]);
    expect(fundingErrors("MarketFundingRequest", { ...body, amount: 0 })).not.toEqual([]);
    expect(fundingErrors("MarketFundingRequest", { ...body, amount: 1_000_001 })).not.toEqual([]);
    expect(fundingErrors("MarketFundingRequest", { ...body, marketId: "m-1" })).not.toEqual([]);
    expect(fundingErrors("MarketFundingRequest", { ...body, extra: true })).not.toEqual([]);
    expect(fundingErrors("MarketFunding", { marketId, amount: 500, fundedAt: "2026-11-01T10:00:00Z" })).toEqual([]);
    expect(fundingErrors("MarketFunding", { marketId })).not.toEqual([]);
    expect(fundingErrors("Problem", { type: "urn:chance:problem:insufficient-credits", title: "No credits", status: 409, code: "insufficient_credits" })).toEqual([]);
    expect(fundingErrors("Problem", { title: "No credits" })).not.toEqual([]);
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
    expect(new URL(call?.url ?? "").origin + new URL(call?.url ?? "").pathname).toBe(`${tradingFunding["servers"][0].url}${path}`);
    expect(call?.init.method).toBe("POST");
    const headers = call?.init.headers as Record<string, string>;
    expect(headers["idempotency-key"]).toBe(marketId);
    expect(headers["authorization"]).toBe("Bearer service-token");
    expect(fundingErrors("MarketFundingRequest", JSON.parse(requestBody(call?.init)))).toEqual([]);
  });
});
