import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TENANT_A } from "../support/fakes.js";
import { asAdmin, asTrader, call, createHarness, expectContract, openedMarket } from "../support/harness.js";
import type { Harness } from "../support/harness.js";

let h: Harness;
beforeAll(async () => {
  h = await createHarness();
});
afterAll(async () => {
  await h.app.close();
});

const PROBES = ["startup", "ready", "live"] as const;

/** Runs the body against a harness of its own, for tests that break something in the core, and closes it after. */
async function withOwnHarness(body: (own: Harness) => Promise<void>): Promise<void> {
  const own = await createHarness();
  try {
    await body(own);
  } finally {
    await own.app.close();
  }
}

/** The log lines the application wrote so far, parsed. */
const loggedRecords = (harness: Harness): Array<Record<string, unknown>> =>
  harness.logLines
    .join("")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);

describe("caching", () => {
  const NO_STORE = "private, no-store";

  it("forbids it for the answer Fastify gives before a route matches, a path parameter far over the limit", async () => {
    const answer = await call(h, "GET", `/v1/markets/${"a".repeat(600)}`);
    expect(answer.status).toBe(414);
    expect(answer.headers["content-type"]).toContain("application/problem+json");
    expect(answer.headers["cache-control"]).toBe(NO_STORE);
    // Fastify's own message would repeat the whole URL, so the detail is fixed text.
    expect(answer.body).toMatchObject({ code: "uri_too_long", detail: "A path parameter is too long" });
  });

  it("forbids it for open, close and resolve, refusals included", async () => {
    const { id } = await openedMarket(h);
    const answers = [
      await call(h, "POST", `/v1/markets/${id}/open`),
      await call(h, "POST", `/v1/markets/${id}/close`),
      await call(h, "POST", `/v1/markets/${id}/resolve`, { body: { outcome: "YES" } }),
      await call(h, "POST", `/v1/markets/${id}/close`),
    ];
    expect(answers.map(({ status }) => status)).toEqual([409, 200, 200, 409]);
    expect(answers.map(({ headers }) => headers["cache-control"])).toEqual(Array(4).fill(NO_STORE));
  });

  it.each(PROBES)("leaves the %s probe alone, which carries no tenant data", async (probe) => {
    const answer = await h.app.inject({ method: "GET", url: `/health/${probe}` });
    expect(answer.headers["cache-control"]).toBeUndefined();
  });
});

describe("problem details", () => {
  it("answers an unknown path and an unsupported method with a 404 problem", async () => {
    const unknownPath = await call(h, "GET", "/v1/unknown");
    expect(unknownPath.status).toBe(404);
    expect(unknownPath.body).toMatchObject({ status: 404, code: "not_found", instance: "/v1/unknown" });
    expect(unknownPath.headers["cache-control"]).toBe("private, no-store");

    const unsupportedMethod = await h.app.inject({ method: "PUT", url: "/v1/markets", headers: await h.bearer(asAdmin()) });
    expect(unsupportedMethod.statusCode).toBe(404);
    expect(unsupportedMethod.headers["content-type"]).toContain("application/problem+json");
  });

  it("drops the query from the instance and derives the type from the code", async () => {
    const { body } = await call(h, "GET", "/v1/markets?limit=0");
    expect(body).toMatchObject({ instance: "/v1/markets", type: "urn:chance:problem:validation-failed", title: "Bad Request" });
  });

  it("names each field of a validation failure, the missing and the unexpected ones too", async () => {
    const answer = await call(h, "POST", "/v1/markets", { body: { question: "Will it rain?", unexpected: 1 } });
    expect(answer.status).toBe(400);
    const fields = (answer.body?.["errors"] as Array<{ field: string }>).map(({ field }) => field);
    expect(fields).toEqual(expect.arrayContaining(["unexpected", "closeTime", "startingPrice", "fundingAmount"]));
    expect(answer.body?.["detail"]).toMatch(/^The request is invalid: /);
  });

  it("answers a URL that cannot be decoded with a 400 problem of fixed wording, out of every cache", async () => {
    const answer = await call(h, "GET", "/v1/markets/%zz");
    expect(answer.status).toBe(400);
    expect(answer.headers["cache-control"]).toBe("private, no-store");
    expect(answer.body).toMatchObject({ code: "bad_request", detail: "The request URL is invalid" });
  });

  it("answers malformed JSON with a 400 problem, and an empty body as a missing one", async () => {
    const headers = { ...(await h.bearer(asAdmin())), "content-type": "application/json" };
    const malformed = await h.app.inject({ method: "POST", url: "/v1/markets", headers, payload: "{not json" });
    expect(malformed.statusCode).toBe(400);
    expect(malformed.json()).toMatchObject({ status: 400, code: "bad_request" });
    const empty = await h.app.inject({ method: "POST", url: "/v1/markets", headers, payload: "" });
    expect(empty.statusCode).toBe(400);
    expect(empty.json()).toMatchObject({ code: "validation_failed" });
  });

  it("hides an unexpected failure behind a fixed text and logs it", async () => {
    await withOwnHarness(async (own) => {
      own.core.useCases.listMarkets.execute = () => Promise.reject(new Error("store password is hunter2"));
      const answer = await call(own, "GET", "/v1/markets");
      expect(answer.status).toBe(500);
      expect(answer.body).toMatchObject({ status: 500, code: "internal_error", detail: "The service failed to handle the request" });
      expect(JSON.stringify(answer.body)).not.toContain("hunter2");
      expect(own.logLines.join("")).toContain("Unhandled error");
    });
  });

  it("logs a database error without the row that PostgreSQL repeats in it", async () => {
    await withOwnHarness(async (own) => {
      const refused = Object.assign(new Error("new row violates check constraint"), { code: "23514", detail: "Failing row contains (ana@example.test)." });
      own.core.useCases.listMarkets.execute = () => Promise.reject(refused);
      await call(own, "GET", "/v1/markets");
      const [record] = loggedRecords(own).filter((line) => line["msg"] === "Unhandled error");
      expect(record?.["err"]).toMatchObject({ code: "23514", detail: "[redacted]" });
      expect(own.logLines.join("")).not.toContain("ana@example.test");
    });
  });

  it("treats a failure whose statusCode is not a number as unexpected", async () => {
    await withOwnHarness(async (own) => {
      own.core.useCases.listMarkets.execute = () => Promise.reject(Object.assign(new Error("odd library error"), { statusCode: "404" }));
      const answer = await call(own, "GET", "/v1/markets");
      expect(answer.status).toBe(500);
      expect(answer.body).toMatchObject({ status: 500, code: "internal_error", detail: "The service failed to handle the request" });
    });
  });
});

describe("correlation id", () => {
  const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/;

  it("is made up when the caller sends none", async () => {
    const answer = await call(h, "GET", "/v1/markets");
    expect(answer.headers["x-correlation-id"]).toMatch(UUID_V7);
  });

  it("is made up when the caller's value is not acceptable", async () => {
    const answer = await call(h, "GET", "/v1/markets", { headers: { "x-correlation-id": "bad value with spaces\u0000" } });
    expect(answer.headers["x-correlation-id"]).toMatch(UUID_V7);
  });

  it("is the caller's when acceptable, also on an error answer", async () => {
    const ok = await call(h, "GET", "/v1/markets", { headers: { "x-correlation-id": "trace-abc.123" } });
    expect(ok.headers["x-correlation-id"]).toBe("trace-abc.123");
    const refused = await call(h, "GET", "/v1/markets", { token: null, headers: { "x-correlation-id": "on-a-401" } });
    expect(refused.status).toBe(401);
    expect(refused.headers["x-correlation-id"]).toBe("on-a-401");
  });

  it("is logged with the user and the tenant of the request", async () => {
    await call(h, "GET", "/v1/markets", { token: asTrader("log-user"), headers: { "x-correlation-id": "log-corr-1" } });
    const bound = loggedRecords(h).filter((record) => record["correlationId"] === "log-corr-1");
    expect(bound.some((record) => record["userId"] === "log-user" && record["tenantId"] === TENANT_A)).toBe(true);
  });
});

describe("probes", () => {
  it.each(PROBES)("answer /health/%s without a token, as the contract says", async (probe) => {
    const answer = await call(h, "GET", `/health/${probe}`, { token: null });
    expect(answer.status).toBe(200);
    expect(answer.body).toEqual({ status: "up" });
    expectContract(`/health/${probe}`, "GET", answer);
  });

  it("report 503 on the startup and readiness probes, and nowhere else, until the migrations are done", async () => {
    await withOwnHarness(async (own) => {
      own.setStarted(false);
      for (const url of ["/health/startup", "/health/ready"]) {
        const answer = await call(own, "GET", url, { token: null });
        expect(answer.status, url).toBe(503);
        expect(answer.body, url).toMatchObject({ status: 503, code: "starting" });
        expectContract(url, "GET", answer);
      }
      expect((await call(own, "GET", "/health/live", { token: null })).status).toBe(200);

      own.setStarted(true);
      for (const url of ["/health/startup", "/health/ready"]) {
        expect((await call(own, "GET", url, { token: null })).status, url).toBe(200);
      }
    });
  });

  it("do not ask the store while the migrations run", async () => {
    await withOwnHarness(async (own) => {
      let pings = 0;
      own.core.store.ping = () => {
        pings += 1;
        return Promise.resolve();
      };
      own.setStarted(false);
      await call(own, "GET", "/health/ready", { token: null });
      expect(pings).toBe(0);
    });
  });

  it("report not ready, but alive, when the store does not answer", async () => {
    await withOwnHarness(async (own) => {
      own.core.store.ping = () => Promise.reject(new Error("the store is down"));
      const ready = await call(own, "GET", "/health/ready", { token: null });
      expect(ready.status).toBe(503);
      expect(ready.body).toMatchObject({ code: "not_ready" });
      expectContract("/health/ready", "GET", ready);
      expect((await call(own, "GET", "/health/live", { token: null })).status).toBe(200);
    });
  });

  it("report not ready until the consumers were tried, because nobody knows yet whether the broker refuses them", async () => {
    const early = await createHarness({ consumersTried: false });
    try {
      const ready = await call(early, "GET", "/health/ready", { token: null });
      expect(ready.status).toBe(503);
      expect(ready.body).toMatchObject({ code: "starting", detail: "The service has not tried to read the tenant events yet" });
      expectContract("/health/ready", "GET", ready);
      for (const url of ["/health/startup", "/health/live"]) expect((await call(early, "GET", url, { token: null })).status, url).toBe(200);
    } finally {
      await early.app.close();
    }
  });

  it("report not ready, but alive, while the broker refuses a consumer, and name it", async () => {
    const deaf = await createHarness({ refusedConsumers: ["markets"] });
    try {
      const ready = await call(deaf, "GET", "/health/ready", { token: null });
      expect(ready.status).toBe(503);
      expect(ready.body).toMatchObject({ code: "not_ready", detail: "The broker refuses the consumers markets" });
      expectContract("/health/ready", "GET", ready);
      for (const url of ["/health/startup", "/health/live"]) expect((await call(deaf, "GET", url, { token: null })).status, url).toBe(200);
    } finally {
      await deaf.app.close();
    }
  });

  it("report not ready, not a 500, when the store check throws before it returns a promise", async () => {
    await withOwnHarness(async (own) => {
      own.core.store.ping = () => {
        throw new Error("the pool is closed");
      };
      const ready = await call(own, "GET", "/health/ready", { token: null });
      expect(ready.status).toBe(503);
      expect(ready.body).toMatchObject({ status: 503, code: "not_ready" });
    });
  });

  it("report not ready as soon as the process drains, while the rest keeps answering", async () => {
    await withOwnHarness(async (own) => {
      own.setDraining(true);
      const ready = await call(own, "GET", "/health/ready", { token: null });
      expect(ready.status).toBe(503);
      expect(ready.body).toMatchObject({ code: "shutting_down" });
      expectContract("/health/ready", "GET", ready);
      for (const url of ["/health/live", "/health/startup", "/v1/markets"]) {
        const answer = await call(own, "GET", url, { token: url.startsWith("/v1") ? undefined : null });
        expect(answer.status, url).toBe(200);
      }
    });
  });

  it("do not ask the store while draining", async () => {
    await withOwnHarness(async (own) => {
      let pings = 0;
      own.core.store.ping = () => {
        pings += 1;
        return Promise.resolve();
      };
      own.setDraining(true);
      await call(own, "GET", "/health/ready", { token: null });
      expect(pings).toBe(0);
    });
  });
});
