import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// tests/start.test.ts starts src/main.ts only without a database, so what main alone decides about the metrics is read
// from its text.

const main = readFileSync(new URL("../../src/main.ts", import.meta.url), "utf8").replace(/\s+/g, " ");

describe("the metrics in src/main.ts", () => {
  it("name the tenant of the verified token, report the store's pool and reach the application", () => {
    expect(main).toContain("createMetrics({ tenantOf: tenantOfRequest, version: config.version, pool: pool ?? undefined });");
    expect(main).toContain("buildApp({ logger, metrics, ");
  });

  it("show how long the store's oldest event has waited", () => {
    expect(main).toContain("registerOutboxAge(metrics.registry, { outbox: store.repositories.outbox, clock: systemClock });");
  });

  it("count the automatic close on the same registry", () => {
    expect(main).toContain("close: countAutoCloses(new CloseDueMarkets(deps, traceClose), metrics.registry),");
  });

  it("are served on METRICS_PORT before the API listens, and closed after it", () => {
    const listener = main.indexOf("startMetricsServer(metrics.registry, { port: config.metricsPort })");
    expect(listener).toBeGreaterThan(-1);
    expect(listener).toBeLessThan(main.indexOf("app.listen("));
    expect(main).toContain("await app.close(); await metricsServer.close();");
  });
});
