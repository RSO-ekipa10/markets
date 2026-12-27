import { createServer } from "node:http";
import type { IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { inSpan } from "../../src/adapters/tracing/span.js";
import { startTracing } from "../../src/adapters/tracing/tracing.js";
import type { Tracing } from "../../src/adapters/tracing/tracing.js";
import { ClientCredentialsTokenProvider } from "../../src/adapters/trading/token-provider.js";
import { TradingFundingClient } from "../../src/adapters/trading/trading-funding-client.js";
import { RecordingLogger, TENANT_A } from "../support/fakes.js";
import { startTraceStore } from "../support/traces.js";

// The two calls of an opening, over real connections: the token from the identity provider, then the funding.

const cleanups: (() => Promise<unknown>)[] = [];
let store: Awaited<ReturnType<typeof startTraceStore>>;
let tracing: Tracing;
beforeEach(async () => {
  store = await startTraceStore();
  tracing = await startTracing({ service: "markets", version: "test", endpoint: store.url, tenantOf: () => null, logger: new RecordingLogger() });
});
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  await tracing.stop();
  await store.close();
});

/** Another service, which gives these answers one after the other, and what it was asked with. */
async function neighbour(...answers: [number, object][]) {
  const traceparents: IncomingMessage["headers"][string][] = [];
  const server = createServer((request, response) => {
    traceparents.push(request.headers["traceparent"]);
    const [status, body] = answers.shift() ?? [500, {}];
    request.resume().on("end", () => response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body)));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, traceparents };
}

describe("a funding call in a trace", () => {
  it("has a span for the token and for each attempt, hands the trace on with each, and tells nothing of what was sent", async () => {
    const identity = await neighbour([200, { access_token: "secret-access", token_type: "Bearer", expires_in: 300 }]);
    const trading = await neighbour([503, {}], [201, {}]);
    const client = new TradingFundingClient({
      baseUrl: trading.url,
      tokens: new ClientCredentialsTokenProvider({ tokenUrl: `${identity.url}/realms/secret-realm/token`, clientId: "markets", clientSecret: "secret-client" }),
      policy: { timeoutMs: 2000, retries: 2, circuitFailures: 5, circuitHalfOpenMs: 1000 },
      retryInitialDelayMs: 1,
      retryMaxDelayMs: 2,
      logger: new RecordingLogger(),
    });

    const result = await inSpan("opening", {}, () => client.fund({ marketId: "secret-market", tenantId: TENANT_A, creatorId: "secret-user", amount: 98_765.25 }, "secret-key"));
    await tracing.stop();

    expect(result).toEqual({ kind: "funded" });
    const spans = store.spans();
    const opening = spans.find(({ name }) => name === "opening");
    const calls = spans.filter(({ kind }) => kind === "client");
    expect(calls.map(({ name, parentSpanId, attributes, failed }) => [name, parentSpanId, attributes["http.response.status_code"], failed])).toEqual([
      ["POST 127.0.0.1", opening?.spanId, 200, false],
      ["POST 127.0.0.1", opening?.spanId, 503, true],
      ["POST 127.0.0.1", opening?.spanId, 201, false],
    ]);
    expect([...identity.traceparents, ...trading.traceparents]).toEqual(calls.map(({ traceId, spanId }) => `00-${traceId}-${spanId}-01`));
    // The fraction, since digits alone could also stand in one of the timestamps.
    expect(store.raw()).not.toMatch(/secret|98765\.25/);
  });
});
