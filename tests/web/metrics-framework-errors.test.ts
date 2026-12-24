import { beforeEach, describe, expect, it } from "vitest";
import { call, createHarness } from "../support/harness.js";
import type { Harness } from "../support/harness.js";
import { samplesOf } from "../support/metrics.js";

let h: Harness;
beforeEach(async () => {
  h = await createHarness();
});

describe("an answer given before any route matches", () => {
  it.each([
    [400, "a broken percent-encoding", "/v1/markets/%zz"],
    [414, "a path parameter that is too long", `/v1/markets/${"a".repeat(513)}`],
  ])("is counted and timed as unmatched and of no tenant: %i for %s", async (status, _what, url) => {
    // The token names a tenant, but nothing has checked it when the answer is given.
    expect((await call(h, "GET", url)).status).toBe(status);

    const labels = { method: "GET", route: "unmatched", status_code: String(status) };
    expect(await samplesOf(h.registry, "http_requests_total")).toEqual([{ labels: { ...labels, tenant: "none" }, value: 1 }]);
    const series = await samplesOf(h.registry, "http_request_duration_seconds");
    expect(series).toContainEqual(expect.objectContaining({ labels: { ...labels, le: "+Inf" }, value: 1 }));
  });
});
