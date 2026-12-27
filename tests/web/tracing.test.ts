import type { InjectOptions } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MemoryEventPublisher } from "../../src/adapters/memory/memory-publisher.js";
import { OutboxRelay } from "../../src/adapters/outbox/relay.js";
import { startTracing } from "../../src/adapters/tracing/tracing.js";
import type { Tracing } from "../../src/adapters/tracing/tracing.js";
import { hashShareToken } from "../../src/domain/share-link.js";
import { tenantOfRequest } from "../../src/web/auth.js";
import { RecordingLogger, TENANT_A } from "../support/fakes.js";
import { SHARED_WITH_ALL, asAdmin, asService, asTrader, call, createHarness, openedMarket, shareLink, validMarket } from "../support/harness.js";
import type { Harness } from "../support/harness.js";
import { startTraceStore } from "../support/traces.js";

// The traces of the whole application, wired the way src/main.ts wires them.

let store: Awaited<ReturnType<typeof startTraceStore>>;
let tracing: Tracing;
let h: Harness;

beforeEach(async () => {
  store = await startTraceStore();
  tracing = await startTracing({ service: "markets", version: "test", endpoint: store.url, tenantOf: tenantOfRequest, logger: new RecordingLogger() });
  h = await createHarness({ tracing });
});
afterEach(async () => {
  await h.app.close();
  await tracing.stop();
  await store.close();
});

const TRACE = "0af7651916cd43dd8448eb211c80319c";
const CALLER = "b7ad6b7169203331";
const TRACEPARENT = `00-${TRACE}-${CALLER}-01`;

const LOOKUP = "/v1/shared-markets/lookup";
const ADMISSION = "/v1/internal/share-links/admission";

/** Name, status, tenant and whether it failed, of every request's span so far. */
const requests = () =>
  store
    .spans()
    .filter(({ kind }) => kind === "server")
    .map(({ name, attributes, failed }) => [name, attributes["http.response.status_code"], attributes["tenant.id"], failed]);

describe("the traces of the application", () => {
  it("name the tenant of the checked token, and none without one", async () => {
    const market = await openedMarket(h);
    await call(h, "GET", `/v1/markets/${market["id"]}`, { token: asTrader() });
    await call(h, "GET", `/v1/markets/${market["id"]}`, { token: null, headers: { authorization: "Bearer forged" } });
    h.failKeys(new Error("the store of the keys is away"));
    await call(h, "GET", "/v1/markets");
    await tracing.stop();

    expect(requests()).toEqual([
      ["POST /v1/markets", 201, TENANT_A, false],
      ["POST /v1/markets/:id/open", 200, TENANT_A, false],
      ["GET /v1/markets/:id", 200, TENANT_A, false],
      ["GET /v1/markets/:id", 401, undefined, false],
      ["GET /v1/markets", 503, undefined, true],
    ]);
  });

  it("continue the caller's, that of the tenants service included", async () => {
    await call(h, "POST", ADMISSION, { token: asService(), body: { token: "u".repeat(43), userEmail: null, emailVerified: false }, headers: { traceparent: TRACEPARENT } });
    await tracing.stop();

    expect(store.spans()).toEqual([expect.objectContaining({ name: `POST ${ADMISSION}`, traceId: TRACE, parentSpanId: CALLER })]);
  });

  it.each([["unreadable", "00-ana@example.test-1-01"], ["repeated", [TRACEPARENT, TRACEPARENT]]])("start anew with a traceparent that is %s", async (_what, traceparent) => {
    const answer = await h.app.inject({ method: "GET", url: "/v1/markets", headers: { ...(await h.bearer(asAdmin())), traceparent } });
    await tracing.stop();

    expect(answer.statusCode).toBe(200);
    expect(store.spans()).toEqual([expect.objectContaining({ name: "GET /v1/markets", parentSpanId: null, traceId: expect.not.stringMatching(TRACE) })]);
    expect(store.raw()).not.toContain("example.test");
  });

  it("are named once in every log line of their request, the first and the last one included", async () => {
    const lines = async (request: InjectOptions) => {
      const from = h.logLines.length;
      await h.app.inject(request);
      return h.logLines.slice(from);
    };
    const refused = await lines({ method: "GET", url: "/v1/markets", headers: { authorization: "Bearer forged" } });
    const unmatched = await lines({ method: "GET", url: "/nowhere" });
    await tracing.stop();

    expect([refused, unmatched].map((of) => of.map((line) => (JSON.parse(line) as { msg: string }).msg))).toEqual([
      ["incoming request", "A token was rejected", "request completed"],
      ["incoming request", "request completed"],
    ]);
    const spans = store.spans();
    [refused, unmatched].forEach((of, index) => {
      for (const line of of) {
        expect(JSON.parse(line)).toMatchObject({ trace_id: spans[index]?.traceId, span_id: spans[index]?.spanId });
        expect(line.match(/"trace_id"/g)).toHaveLength(1);
      }
    });
  });

  it("go on in the relay, whenever it publishes the event, and in the header of the message", async () => {
    const created = await call(h, "POST", "/v1/markets", { body: validMarket(h) });
    await call(h, "POST", `/v1/markets/${String(created.body?.["id"])}/open`, { headers: { traceparent: TRACEPARENT } });
    const publisher = new MemoryEventPublisher();
    const relay = new OutboxRelay({ store: h.core.store, publisher, clock: h.core.clock, logger: new RecordingLogger(), pollMs: 10, streamMaxAgeMs: 1000 });
    publisher.failNext = 1;
    await relay.runOnce();
    await relay.runOnce();
    await tracing.stop();

    const spans = store.spans();
    const opening = spans.find(({ name }) => name === "POST /v1/markets/:id/open");
    const attempts = spans.filter(({ kind }) => kind === "producer");
    expect(attempts.map(({ name, traceId, parentSpanId, failed }) => [name, traceId, parentSpanId, failed])).toEqual([
      ["publish si.chance.markets.MarketOpened.v1", TRACE, opening?.spanId, true],
      ["publish si.chance.markets.MarketOpened.v1", TRACE, opening?.spanId, false],
    ]);
    expect(publisher.published.map(({ headers }) => headers)).toEqual([{ traceparent: `00-${TRACE}-${attempts[1]?.spanId}-01` }]);
    expect(JSON.stringify(publisher.published[0]?.event)).not.toMatch(new RegExp(`traceparent|${TRACE}`));
  });

  // Fastify runs no hook for these.
  it.each([
    ["a URL that does not decode", "/v1/markets/%zz", 400],
    ["a path parameter that is too long", `/v1/markets/${"x".repeat(5000)}`, 414],
  ])("have a finished span for %s", async (_case, url, status) => {
    const answer = await h.app.inject({ method: "GET", url, headers: { traceparent: TRACEPARENT } });
    await tracing.stop();

    expect(answer.statusCode).toBe(status);
    expect(store.spans()).toEqual([
      expect.objectContaining({ name: "GET", traceId: TRACE, parentSpanId: CALLER, attributes: { "http.request.method": "GET", "http.response.status_code": status }, failed: false }),
    ]);
  });

  it("have no span for the probes", async () => {
    for (const probe of ["live", "ready", "startup"]) expect((await h.app.inject({ method: "GET", url: `/health/${probe}` })).statusCode).toBe(200);
    await tracing.stop();

    expect(store.spans()).toEqual([]);
  });

  it("hold no token of a share link and no hash of one, whatever is done with the link", async () => {
    const market = await openedMarket(h, asAdmin(), SHARED_WITH_ALL);
    const { id, token } = await shareLink(h, market, { type: "profiles", emails: ["ana@example.test"] });
    const planted = String(token);
    const statuses = [
      await call(h, "GET", `/v1/markets/${market["id"]}/share-links`),
      await call(h, "POST", LOOKUP, { token: null, body: { token: planted } }),
      await call(h, "POST", ADMISSION, { token: asService(), body: { token: planted, userEmail: "ana@example.test", emailVerified: true } }),
      // A caller who puts it where it does not belong.
      await call(h, "POST", `${LOOKUP}?token=${planted}`, { token: null, body: { token: planted } }),
      await call(h, "GET", `/share/${planted}`),
      await call(h, "GET", `/v1/markets/${planted}`),
      await call(h, "DELETE", `/v1/markets/${market["id"]}/share-links/${id}`),
    ].map(({ status }) => status);
    await tracing.stop();

    // The link is for one profile, so a lookup without a user is refused.
    expect(statuses).toEqual([200, 403, 200, 403, 404, 400, 204]);
    expect(store.spans().map(({ name }) => name)).toEqual(expect.arrayContaining([`POST ${LOOKUP}`, `POST ${ADMISSION}`, "GET /v1/markets/:id", "DELETE /v1/markets/:id/share-links/:linkId"]));
    for (const secret of [planted, hashShareToken(planted), "example.test", String(market["id"]), String(id), "Bearer", "bridge"]) expect(store.raw()).not.toContain(secret);
  });
});
