import { beforeEach, describe, expect, it } from "vitest";
import { call, createHarness } from "../support/harness.js";

const harness = { current: null as ReturnType<typeof createHarness> | null };

beforeEach(async () => {
  await harness.current?.app.close();
  harness.current = createHarness();
});

function h() {
  const current = harness.current;
  if (!current) throw new Error("harness missing");
  return current;
}

describe("health", () => {
  it("answers the three probes without a token, as the contract says", async () => {
    for (const probe of ["startup", "ready", "live"]) {
      const answer = await call(h(), "GET", `/health/${probe}`);
      expect(answer.status).toBe(200);
      expect(answer.body).toEqual({ status: "up" });
    }
  });

  it("is not ready when the database does not answer, and still alive", async () => {
    const own = createHarness();
    own.core.store.ping = () => Promise.reject(new Error("the database is down"));
    const ready = await call(own, "GET", "/health/ready");
    expect(ready.status).toBe(503);
    expect(ready.body).toMatchObject({ code: "not_ready" });
    expect((await call(own, "GET", "/health/live")).status).toBe(200);
    await own.app.close();
  });

  it("turns not ready as soon as the process drains (SIGTERM), while the other probes keep answering", async () => {
    const own = createHarness();
    own.setDraining(true);
    const ready = await call(own, "GET", "/health/ready");
    expect(ready.status).toBe(503);
    expect(ready.body).toMatchObject({ code: "shutting_down" });
    expect((await call(own, "GET", "/health/live")).status).toBe(200);
    expect((await call(own, "GET", "/health/startup")).status).toBe(200);
    await own.app.close();
  });

  it("does not ask the database while draining", async () => {
    const own = createHarness();
    let asked = 0;
    own.core.store.ping = () => {
      asked += 1;
      return Promise.resolve();
    };
    own.setDraining(true);
    await call(own, "GET", "/health/ready");
    expect(asked).toBe(0);
    await own.app.close();
  });
});

describe("Cache-Control (INF-02)", () => {
  it("is left off the health probes", async () => {
    for (const probe of ["startup", "ready", "live"]) {
      const answer = await call(h(), "GET", `/health/${probe}`);
      expect(answer.headers["cache-control"], probe).toBeUndefined();
    }
  });
});

describe("problem details", () => {
  it("answers an unknown path with a 404 problem", async () => {
    const unknown = await call(h(), "GET", "/v1/unknown");
    expect(unknown.status).toBe(404);
    expect(unknown.body).toMatchObject({ status: 404, code: "not_found", instance: "/v1/unknown" });
    expect(unknown.headers["content-type"]).toContain("application/problem+json");
    expect(unknown.headers["cache-control"]).toBe("private, no-store");
  });
});
