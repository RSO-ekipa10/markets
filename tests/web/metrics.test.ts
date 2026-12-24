import { beforeEach, describe, expect, it } from "vitest";
import { asService, asTrader, call, createHarness, openedMarket } from "../support/harness.js";
import type { Harness } from "../support/harness.js";
import { samplesOf } from "../support/metrics.js";
import { TENANT_A } from "../support/fakes.js";

let h: Harness;
beforeEach(async () => {
  h = await createHarness();
});

const counted = async () => (await samplesOf(h.registry, "http_requests_total")).map(({ labels, value }) => ({ ...labels, value }));

describe("the metrics of the API", () => {
  it("count a request under the template of its route and the tenant of its verified token", async () => {
    const market = await openedMarket(h);

    await call(h, "GET", `/v1/markets/${market["id"]}?probe=1`, { token: asTrader() });

    expect(await counted()).toContainEqual({ method: "GET", route: "/v1/markets/:id", status_code: "200", tenant: TENANT_A, value: 1 });
  });

  it("take no tenant from a request without a verified user token", async () => {
    await call(h, "GET", "/v1/markets", { token: null, headers: { "x-tenant-id": TENANT_A } });
    await call(h, "GET", "/v1/markets", { token: null, headers: { authorization: "Bearer not-a-token" } });
    await call(h, "POST", "/v1/internal/share-links/admission", { token: asService(), body: {} });

    expect(await counted()).toEqual([
      { method: "GET", route: "/v1/markets", status_code: "401", tenant: "none", value: 2 },
      { method: "POST", route: "/v1/internal/share-links/admission", status_code: "400", tenant: "none", value: 1 },
    ]);
  });

  it("count every path that no route matches as one, and the API does not serve them itself", async () => {
    expect((await call(h, "GET", "/metrics", { token: null })).status).toBe(404);
    await call(h, "GET", "/v1/nothing/41", { token: null });

    expect(await counted()).toEqual([{ method: "GET", route: "unmatched", status_code: "404", tenant: "none", value: 2 }]);
  });

  it("time a request by route and status only, with no series for each tenant", async () => {
    await call(h, "GET", "/v1/markets", { token: asTrader() });

    const series = await samplesOf(h.registry, "http_request_duration_seconds");

    expect(series).toHaveLength(14);
    for (const { labels } of series) {
      expect(Object.keys(labels).filter((name) => name !== "le").sort()).toEqual(["method", "route", "status_code"]);
    }
  });
});
