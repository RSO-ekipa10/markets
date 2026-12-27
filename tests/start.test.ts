import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startTraceStore } from "./support/traces.js";

// src/main.ts itself, on local ports, with nobody listening where its database and its broker should be.

async function freePorts(count: number): Promise<number[]> {
  const servers = await Promise.all(
    Array.from({ length: count }, async () => {
      const server = createServer();
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      return server;
    }),
  );
  const ports = servers.map((server) => (server.address() as AddressInfo).port);
  await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
  return ports;
}

/** Starts the service, waits until it listens, and returns its address and the mock that stands in for the end of the process. */
async function startService(more: Record<string, string> = {}) {
  const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
  const [port, metricsPort, nobody] = await freePorts(3);
  const settings = {
    APP_ENV: "local",
    LOG_LEVEL: "silent",
    PORT: String(port),
    METRICS_PORT: String(metricsPort),
    DATABASE_URL: `postgres://markets@127.0.0.1:${nobody}/markets`,
    NATS_URL: `nats://127.0.0.1:${nobody}`,
    ...more,
  };
  for (const [name, value] of Object.entries(settings)) vi.stubEnv(name, value);
  const url = `http://127.0.0.1:${port}`;

  vi.resetModules();
  await import("../src/main.js");
  await vi.waitFor(async () => expect((await fetch(`${url}/health/live`)).status).toBe(200), 10_000);
  return { url, exit };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("the service without its database", () => {
  it("answers the lookup of a share link with 503 and Retry-After, not with 500", async () => {
    const { url } = await startService();

    const answer = await fetch(`${url}/v1/shared-markets/lookup`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: "A".repeat(43) }),
    });

    expect(answer.status).toBe(503);
    expect(answer.headers.get("retry-after")).toBe("5");
    expect(await answer.json()).toMatchObject({ code: "database_unavailable" });
  });

  it("sends the traces of its requests to OTEL_EXPORTER_OTLP_ENDPOINT, and says which version it is", async () => {
    const store = await startTraceStore();
    const { url } = await startService({ OTEL_EXPORTER_OTLP_ENDPOINT: store.url, SERVICE_VERSION: "c0ffee" });

    await fetch(`${url}/v1/shared-markets/lookup`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: "A".repeat(43) }) });

    await vi.waitFor(() => expect(store.spans().find(({ kind }) => kind === "server")).toMatchObject({ name: "POST /v1/shared-markets/lookup", failed: true }), 10_000);
    expect(store.resources()).toContainEqual(expect.objectContaining({ "service.name": "markets", "service.version": "c0ffee" }));
    await store.close();
  });

  it("ends at once on a SIGTERM while it still waits for the database", async () => {
    const before = process.listeners("SIGTERM");
    const { exit } = await startService();
    const added = process.listeners("SIGTERM").filter((listener) => !before.includes(listener));

    // Only the service's own: the test runner may listen too.
    for (const listener of added) listener("SIGTERM");

    expect(exit.mock.calls).toEqual([[0]]);
  });
});
