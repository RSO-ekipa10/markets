import { once } from "node:events";
import { createServer } from "node:http";
import { connect } from "node:net";
import type { AddressInfo } from "node:net";
import Fastify from "fastify";
import type { Registry } from "prom-client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CLIENT_CLOSED_REQUEST, createMetrics, startMetricsServer } from "../../src/adapters/metrics/metrics.js";
import type { MetricsOptions } from "../../src/adapters/metrics/metrics.js";
import { samplesOf } from "../support/metrics.js";

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const closers: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(closers.splice(0).map((close) => close()));
});

async function listening(registry: Registry): Promise<string> {
  const server = await startMetricsServer(registry, { port: 0, host: "127.0.0.1" });
  closers.push(() => server.close());
  return `http://127.0.0.1:${server.port}`;
}

/** The counted requests of an application that answers one GET, with `tenantOf` naming the tenant. */
async function countedWith(tenantOf: MetricsOptions["tenantOf"]) {
  const metrics = createMetrics({ tenantOf, version: "c0ffee" });
  const app = Fastify({ logger: false });
  closers.push(() => app.close());
  metrics.attach(app);
  app.get("/v1/things/:id", () => ({ ok: true }));
  await app.inject("/v1/things/41");
  return samplesOf(metrics.registry, "http_requests_total");
}

describe("the request metrics", () => {
  it("count a request as of no tenant when the tenant cannot be told", async () => {
    const thrown = () => {
      throw new Error("no token was read");
    };
    for (const tenantOf of [thrown, () => "", () => null, () => undefined]) {
      expect(await countedWith(tenantOf)).toEqual([{ labels: { method: "GET", route: "/v1/things/:id", status_code: "200", tenant: "none" }, value: 1 }]);
    }
  });
});

describe("a request whose client hung up", () => {
  /** The module on a real port, with a handler at /v1/work that answers when finish() is called. */
  async function working() {
    const metrics = createMetrics({ tenantOf: () => "acme", version: "c0ffee" });
    const app = Fastify({ logger: false });
    closers.push(() => app.close());
    metrics.attach(app);
    const waiting: (() => void)[] = [];
    app.post("/v1/work", () => new Promise((resolve) => waiting.push(() => resolve({ done: true }))));
    app.get("/v1/big", () => "x".repeat(50_000_000));
    await app.listen({ host: "127.0.0.1", port: 0 });
    const { port } = app.server.address() as AddressInfo;
    const send = async (head: string[], body = "") => {
      const socket = connect(port, "127.0.0.1");
      await once(socket, "connect");
      socket.write([...head, "host: x", "", body].join("\r\n"));
      return socket;
    };
    const statuses = async () => (await samplesOf(metrics.registry, "http_requests_total")).map(({ labels, value }) => [labels["status_code"], value]);
    return { metrics, waiting, send, statuses };
  }

  it("is counted once as 499 with the time it waited, though its body was read and the handler still answers", async () => {
    const { metrics, waiting, send, statuses } = await working();
    const socket = await send(["POST /v1/work HTTP/1.1", "content-type: application/json", "content-length: 7"], '{"a":1}');
    await vi.waitFor(() => expect(waiting).toHaveLength(1));
    await pause(60);
    expect(await statuses()).toEqual([]);

    socket.destroy();
    await vi.waitFor(async () => expect(await statuses()).toEqual([[String(CLIENT_CLOSED_REQUEST), 1]]));
    waiting.forEach((answer) => answer());
    await pause(50);

    expect(await samplesOf(metrics.registry, "http_requests_total")).toEqual([
      { labels: { method: "POST", route: "/v1/work", status_code: "499", tenant: "acme" }, value: 1 },
    ]);
    const durations = await samplesOf(metrics.registry, "http_request_duration_seconds");
    // Of the sum and the count, only the sum can be a fraction this small.
    expect(durations.at(-2)?.value).toBeGreaterThanOrEqual(0.055);
    expect(durations.at(-1)?.value).toBe(1);
  });

  it("keeps its status when the service had answered and only the way out was cut", async () => {
    const { send, statuses } = await working();
    const socket = await send(["GET /v1/big HTTP/1.1"]);
    await once(socket, "readable");

    socket.destroy();

    await vi.waitFor(async () => expect(await statuses()).toEqual([["200", 1]]));
  });
});

describe("a request that a hook refuses before the metrics see it", () => {
  it("is counted all the same, once", async () => {
    const metrics = createMetrics({ tenantOf: () => null, version: "c0ffee" });
    const app = Fastify({ logger: false });
    closers.push(() => app.close());
    app.addHook("onRequest", (_request, reply) => reply.code(503).send({ busy: true }));
    metrics.attach(app);
    app.get("/open", () => ({ ok: true }));

    await app.inject("/open");

    expect((await samplesOf(metrics.registry, "http_requests_total")).map(({ labels, value }) => [labels["status_code"], value])).toEqual([["503", 1]]);
  });
});

describe("the version", () => {
  it("is known before the first request", async () => {
    const { registry } = createMetrics({ tenantOf: () => null, version: "c0ffee" });
    expect(await samplesOf(registry, "service_info")).toEqual([{ labels: { version: "c0ffee" }, value: 1 }]);
  });
});

describe("the database pool gauges", () => {
  it("show the pool as it is at the moment of the scrape", async () => {
    const pool = { totalCount: 3, idleCount: 2, waitingCount: 0 };
    const { registry } = createMetrics({ tenantOf: () => null, version: "c0ffee", pool });
    pool.totalCount = 5;
    pool.idleCount = 0;
    pool.waitingCount = 4;

    expect(await samplesOf(registry, "db_pool_connections")).toEqual([
      { labels: { state: "total" }, value: 5 },
      { labels: { state: "idle" }, value: 0 },
    ]);
    expect(await samplesOf(registry, "db_pool_waiting_clients")).toEqual([{ labels: {}, value: 4 }]);
  });

  it("are left out without a database", () => {
    const { registry } = createMetrics({ tenantOf: () => null, version: "c0ffee" });

    expect(registry.getSingleMetric("db_pool_connections")).toBeUndefined();
    expect(registry.getSingleMetric("db_pool_waiting_clients")).toBeUndefined();
  });
});

describe("the metrics listener", () => {
  it("serves the registry at GET /metrics, a query string and the process metrics included", async () => {
    const { registry } = createMetrics({ tenantOf: () => null, version: "c0ffee" });
    const base = await listening(registry);

    const response = await fetch(`${base}/metrics?format=text`);

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe(registry.contentType);
    expect(await response.text()).toContain("# TYPE process_cpu_seconds_total counter");
  });

  it("answers nothing but GET on that path", async () => {
    const base = await listening(createMetrics({ tenantOf: () => null, version: "c0ffee" }).registry);

    expect((await fetch(`${base}/v1/markets`)).status).toBe(404);
    const posted = await fetch(`${base}/metrics`, { method: "POST" });
    expect(posted.status).toBe(405);
    expect(posted.headers.get("allow")).toBe("GET");
  });

  it("answers 500 without the reason when the metrics cannot be collected", async () => {
    const { registry } = createMetrics({ tenantOf: () => null, version: "c0ffee" });
    vi.spyOn(registry, "metrics").mockRejectedValue(new Error("secret reason"));
    const base = await listening(registry);

    const response = await fetch(`${base}/metrics`);

    expect(response.status).toBe(500);
    expect(await response.text()).toBe("The metrics could not be collected\n");
  });

  it("fails to start on a port that is taken", async () => {
    const taken = createServer();
    await new Promise<void>((resolve) => taken.listen(0, "127.0.0.1", resolve));
    closers.push(() => new Promise((resolve) => taken.close(resolve)));
    const { port } = taken.address() as AddressInfo;
    const { registry } = createMetrics({ tenantOf: () => null, version: "c0ffee" });

    await expect(startMetricsServer(registry, { port, host: "127.0.0.1" })).rejects.toThrow("EADDRINUSE");
  });
});
