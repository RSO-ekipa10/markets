import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Mock } from "vitest";
import { TokenUnavailable } from "../../src/adapters/trading/token-provider.js";
import type { AccessTokenSource } from "../../src/adapters/trading/token-provider.js";
import { TradingFundingClient } from "../../src/adapters/trading/trading-funding-client.js";
import type { FundingPolicyConfig } from "../../src/config.js";
import type { FundingRequest } from "../../src/usecases/ports.js";
import { RecordingLogger, TENANT_A } from "../support/fakes.js";
import { neverAnswers, requestBody, requestUrl } from "../support/http.js";

// Offline: fetch is a script of answers and the waits of the policy run on fake timers.

const KEY = "018f3c1e-7a00-7000-8000-000000000011";
const REQUEST: FundingRequest = { marketId: KEY, tenantId: TENANT_A, creatorId: "admin-1", amount: 500 };
const TOKEN = "service-token-9f2c";
const POLICY: FundingPolicyConfig = { timeoutMs: 3000, retries: 2, circuitFailures: 5, circuitHalfOpenMs: 10_000 };

type Scripted = Response | Error | ((init: RequestInit) => Promise<Response>);

const problem = (status: number, body: object = {}): Response =>
  new Response(JSON.stringify({ type: "about:blank", title: "Problem", status, ...body }), { status, headers: { "content-type": "application/problem+json" } });
const funded = (status = 201): Response => new Response(JSON.stringify({ marketId: KEY, amount: 500 }), { status, headers: { "content-type": "application/json" } });
const networkError = (code = "ECONNREFUSED"): TypeError => new TypeError("fetch failed", { cause: { code } });
/** Never answers; ends with the abort reason when the policy gives up on the attempt. */
const hang: Scripted = (init) => neverAnswers(init.signal);

function setup(scripts: Scripted[], options: { policy?: Partial<FundingPolicyConfig>; tokens?: AccessTokenSource; baseUrl?: string } = {}) {
  const queue = [...scripts];
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const logger = new RecordingLogger();
  const invalidate: Mock<() => void> = vi.fn();
  const tokens: AccessTokenSource = options.tokens ?? { token: () => Promise.resolve(TOKEN), invalidate };
  const client = new TradingFundingClient({
    baseUrl: options.baseUrl ?? "http://trading:8081",
    tokens,
    policy: { ...POLICY, ...options.policy },
    logger,
    fetch: ((url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: requestUrl(url), init: init ?? {} });
      const scripted = queue.shift();
      if (scripted === undefined) return Promise.reject(new Error("unexpected request"));
      if (scripted instanceof Error) return Promise.reject(scripted);
      return typeof scripted === "function" ? scripted(init ?? {}) : Promise.resolve(scripted);
    }),
  });
  /** One funding call, with every wait and timeout of the policy played out. */
  const fund = async (request: FundingRequest = REQUEST) => {
    const result = client.fund(request, KEY);
    await vi.runAllTimersAsync();
    return result;
  };
  return { client, fund, calls, logger, invalidate };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("TradingFundingClient: the request", () => {
  it("posts the funding with the key and the service token to the internal endpoint, without following redirects", async () => {
    const { fund, calls } = setup([funded()], { baseUrl: "http://trading:8081/" });

    expect(await fund()).toEqual({ kind: "funded" });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("http://trading:8081/v1/internal/market-funding");
    expect(calls[0]?.init.method).toBe("POST");
    expect(calls[0]?.init.headers).toMatchObject({ authorization: `Bearer ${TOKEN}`, "idempotency-key": KEY, "content-type": "application/json" });
    expect(JSON.parse(requestBody(calls[0]?.init))).toEqual({ marketId: KEY, tenantId: TENANT_A, creatorId: "admin-1", amount: 500 });
    expect(calls[0]?.init.redirect).toBe("manual");
  });

  it("sends the same key and body on every repeat", async () => {
    const { fund, calls } = setup([problem(503), funded(200)]);

    expect(await fund()).toEqual({ kind: "funded" });

    expect(calls).toHaveLength(2);
    expect(calls[1]?.init.body).toBe(calls[0]?.init.body);
    expect((calls[1]?.init.headers as Record<string, string>)["idempotency-key"]).toBe(KEY);
  });
});

describe("TradingFundingClient: answers that settle the call", () => {
  it("funds on 201 and on 200, the answer to a repeat of a funded key", async () => {
    expect(await setup([funded(201)]).fund()).toEqual({ kind: "funded" });
    expect(await setup([funded(200)]).fund()).toEqual({ kind: "funded" });
  });

  it("answers insufficient credits on a 409 with that code, or with that problem type", async () => {
    expect(await setup([problem(409, { code: "insufficient_credits" })]).fund()).toEqual({ kind: "insufficient_credits" });
    expect(await setup([problem(409, { type: "urn:chance:problem:insufficient-credits" })]).fund()).toEqual({ kind: "insufficient_credits" });
  });

  it("treats every other 4xx as rejected, with the status and trading's own words", async () => {
    const cases: Array<[Response, number, string]> = [
      [problem(400, { detail: "amount must be positive" }), 400, "amount must be positive"],
      [problem(404, { title: "No such account" }), 404, "No such account"],
      [problem(422, { code: "idempotency_key_reused" }), 422, "Problem"],
      [problem(409, { code: "something_else", detail: "Not this one" }), 409, "Not this one"],
      [new Response("<html>nope</html>", { status: 409, headers: { "content-type": "text/html" } }), 409, "trading answered 409"],
      [new Response("[1]", { status: 400 }), 400, "trading answered 400"],
    ];
    for (const [answer, status, detail] of cases) {
      const { fund, calls } = setup([answer]);
      expect(await fund(), `${status} ${detail}`).toEqual({ kind: "rejected", status, detail });
      expect(calls).toHaveLength(1);
    }
  });

  it("keeps at most 200 characters of trading's text", async () => {
    const result = await setup([problem(400, { detail: "x".repeat(500) })]).fund();
    expect(result).toMatchObject({ kind: "rejected", status: 400 });
    expect(result.kind === "rejected" && result.detail).toHaveLength(200);
  });

  it("forgets the token after a 401, and keeps it after a 403", async () => {
    const unauthorized = setup([problem(401)]);
    expect(await unauthorized.fund()).toMatchObject({ kind: "rejected", status: 401 });
    expect(unauthorized.invalidate).toHaveBeenCalledTimes(1);

    const forbidden = setup([problem(403)]);
    expect(await forbidden.fund()).toMatchObject({ kind: "rejected", status: 403 });
    expect(forbidden.invalidate).not.toHaveBeenCalled();
  });

  it("works with a token source that cannot be invalidated", async () => {
    const { fund } = setup([problem(401)], { tokens: { token: () => Promise.resolve(TOKEN) } });
    expect(await fund()).toMatchObject({ kind: "rejected", status: 401 });
  });

  it("does not know what trading did when it answers outside the contract, and reads no further", async () => {
    for (const answer of [new Response(null, { status: 204 }), new Response(null, { status: 302, headers: { location: "http://elsewhere.test/" } })]) {
      const { fund, calls } = setup([answer]);
      const result = await fund();
      expect(result).toEqual({ kind: "unknown", reason: `trading answered with the unexpected status ${answer.status}` });
      expect(calls).toHaveLength(1);
    }
  });
});

describe("TradingFundingClient: retries", () => {
  it("repeats a 5xx, 408, 429 and a 409 that says the first call is still running, until trading answers", async () => {
    for (const first of [problem(503), problem(500), problem(408), problem(429), problem(409, { code: "idempotency_in_progress" })]) {
      const { fund, calls } = setup([first, funded(200)]);
      expect(await fund(), String(first.status)).toEqual({ kind: "funded" });
      expect(calls).toHaveLength(2);
    }
  });

  it("repeats a network error and an attempt that took too long", async () => {
    const { fund, calls } = setup([networkError(), hang, funded()]);

    expect(await fund()).toEqual({ kind: "funded" });

    expect(calls).toHaveLength(3);
  });

  it("makes 1 + FUNDING_RETRIES attempts and then leaves the outcome unknown, naming the last failure", async () => {
    const { fund, calls, logger } = setup([problem(503), problem(503), problem(502), problem(503)]);

    expect(await fund()).toEqual({ kind: "unknown", reason: "trading answered 502" });

    expect(calls).toHaveLength(3);
    expect(logger.messages("warn")).toContain("The funding outcome is unknown after the retries");
  });

  it("does not repeat at all with FUNDING_RETRIES=0", async () => {
    const { fund, calls } = setup([problem(503), funded()], { policy: { retries: 0 } });
    expect(await fund()).toEqual({ kind: "unknown", reason: "trading answered 503" });
    expect(calls).toHaveLength(1);
  });

  it("waits between attempts, never longer than the longest wait", async () => {
    const { client, calls } = setup([problem(503), problem(503), problem(503)]);
    const started = Date.now();

    const pending = client.fund(REQUEST, KEY);
    await vi.runAllTimersAsync();
    await pending;

    const elapsed = Date.now() - started;
    expect(calls).toHaveLength(3);
    expect(elapsed).toBeGreaterThan(0);
    expect(elapsed).toBeLessThanOrEqual(2 * 2000);
  });

  it("describes a refused connection by its code, and a failure without one by its message", async () => {
    expect(await setup([networkError("ECONNREFUSED")], { policy: { retries: 0 } }).fund()).toEqual({ kind: "unknown", reason: "trading cannot be reached (ECONNREFUSED)" });
    expect(await setup([new TypeError("fetch failed")], { policy: { retries: 0 } }).fund()).toEqual({ kind: "unknown", reason: "trading cannot be reached (fetch failed)" });
  });

  it("stops an attempt that does not answer within the timeout, and says so", async () => {
    const signals: Array<AbortSignal | null | undefined> = [];
    const { fund } = setup(
      [
        (init) => {
          signals.push(init.signal);
          return hang(init);
        },
      ],
      { policy: { retries: 0, timeoutMs: 1000 } },
    );

    expect(await fund()).toEqual({ kind: "unknown", reason: "trading did not answer in time" });

    expect(signals[0]?.aborted).toBe(true);
  });
});

describe("TradingFundingClient: 401 and 403 to a repeat", () => {
  it("leaves the outcome unknown, because the answer says nothing about the attempt before", async () => {
    for (const status of [401, 403]) {
      const { fund, calls, logger } = setup([problem(503), problem(status)]);
      const result = await fund();
      expect(result.kind, String(status)).toBe("unknown");
      expect(result.kind === "unknown" && result.reason).toContain(`(${status})`);
      expect(calls).toHaveLength(2);
      expect(logger.messages("warn")).toContain("The funding call has no usable answer");
    }
  });

  it("still forgets the token after a 401 to a repeat", async () => {
    const { fund, invalidate } = setup([problem(503), problem(401)]);
    await fund();
    expect(invalidate).toHaveBeenCalledTimes(1);
  });
});

describe("TradingFundingClient: nothing sent", () => {
  it("does not call trading without a token, and tells the caller when to come back", async () => {
    const { fund, calls, logger } = setup([funded()], { tokens: { token: () => Promise.reject(new TokenUnavailable("The token endpoint answered 503")) } });

    expect(await fund()).toEqual({ kind: "not_sent", reason: "no service token for trading: The token endpoint answered 503", retryAfterSeconds: 5 });

    expect(calls).toHaveLength(0);
    expect(logger.messages("warn")).toEqual(["The funding call was not sent"]);
  });

  it("says not sent when the token takes longer than an attempt may, and calls trading with a slow one that comes", async () => {
    const after = (ms: number, end: (resolve: (token: string) => void, reject: (error: Error) => void) => void) => ({
      token: () => new Promise<string>((resolve, reject) => setTimeout(() => end(resolve, reject), ms)),
    });
    const late = setup([funded()], { tokens: after(POLICY.timeoutMs, (_resolve, reject) => reject(new TokenUnavailable("The token endpoint did not answer in time"))) });
    expect(await late.fund()).toEqual({ kind: "not_sent", reason: "no service token for trading: The token endpoint did not answer in time", retryAfterSeconds: 5 });
    expect(late.calls).toHaveLength(0);

    const slow = setup([funded()], { tokens: after(POLICY.timeoutMs + 500, (resolve) => resolve(TOKEN)) });
    expect(await slow.fund()).toEqual({ kind: "funded" });
  });

  it("does not open the circuit to trading for tokens that fail", async () => {
    let broken = true;
    const tokens = { token: () => (broken ? Promise.reject(new TokenUnavailable("The token endpoint answered 503")) : Promise.resolve(TOKEN)) };
    const { fund, calls } = setup([problem(503), funded()], { tokens, policy: { retries: 0, circuitFailures: 2 } });
    for (let call = 0; call < 3; call += 1) expect((await fund()).kind).toBe("not_sent");

    broken = false;
    expect((await fund()).kind).toBe("unknown");
    expect(await fund()).toEqual({ kind: "funded" });
    expect(calls).toHaveLength(2);
  });

  it("is unknown, not unsent, when the token fails after an earlier attempt was sent", async () => {
    let asked = 0;
    const tokens = { token: () => (++asked === 1 ? Promise.resolve(TOKEN) : Promise.reject(new TokenUnavailable("The token endpoint cannot be reached"))) };
    const { fund, calls } = setup([problem(503)], { tokens });

    const result = await fund();

    expect(calls).toHaveLength(1);
    expect(result.kind).toBe("unknown");
    expect(result.kind === "unknown" && result.reason).toBe(
      "no service token for trading: The token endpoint cannot be reached after an attempt was sent (last failure: trading answered 503)",
    );
  });

  it("opens the circuit after FUNDING_CIRCUIT_FAILURES failures in a row, sends nothing while it is open, and lets one call through after the wait", async () => {
    const { fund, calls } = setup([problem(503), problem(503), funded(), problem(503), funded()], { policy: { retries: 0, circuitFailures: 2, circuitHalfOpenMs: 10_000 } });

    expect((await fund()).kind).toBe("unknown");
    expect((await fund()).kind).toBe("unknown");
    expect(calls).toHaveLength(2);

    expect(await fund()).toEqual({ kind: "not_sent", reason: "the circuit to trading is open", retryAfterSeconds: 10 });
    expect(calls).toHaveLength(2);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(await fund()).toEqual({ kind: "funded" });
    expect(calls).toHaveLength(3);
    // The probe worked: the circuit is closed, and one failure is not enough to open it again.
    expect((await fund()).kind).toBe("unknown");
    expect(await fund()).toEqual({ kind: "funded" });
    expect(calls).toHaveLength(5);
  });

  it("is unknown when the circuit opens during the retries of a call that was already sent", async () => {
    const { fund, calls } = setup([problem(503), problem(503), funded()], { policy: { retries: 2, circuitFailures: 2 } });

    const result = await fund();

    expect(calls).toHaveLength(2);
    expect(result.kind).toBe("unknown");
    expect(result.kind === "unknown" && result.reason).toContain("the circuit to trading is open after an attempt was sent");
  });

  it("does not count answers that are results towards the circuit", async () => {
    const { fund, calls } = setup([problem(400), problem(409, { code: "insufficient_credits" }), problem(404), funded()], { policy: { retries: 0, circuitFailures: 2 } });

    expect((await fund()).kind).toBe("rejected");
    expect((await fund()).kind).toBe("insufficient_credits");
    expect((await fund()).kind).toBe("rejected");
    expect((await fund()).kind).toBe("funded");
    expect(calls).toHaveLength(4);
  });
});

describe("TradingFundingClient: its own defects and its logs", () => {
  it("leaves the outcome unknown and logs an error when something unexpected is thrown", async () => {
    const { fund, logger } = setup([funded()], { tokens: { token: () => Promise.reject(new Error("boom")) } });

    expect(await fund()).toEqual({ kind: "unknown", reason: "Error: boom" });

    expect(logger.messages("error")).toEqual(["The funding call failed in an unexpected way"]);
  });

  it("describes a thing that is no Error by its text", async () => {
    // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
    const { fund } = setup([funded()], { tokens: { token: () => Promise.reject("plain text") } });
    expect(await fund()).toEqual({ kind: "unknown", reason: "plain text" });
  });

  it("logs the market and the tenant with every answer, and never the token", async () => {
    const answers: Scripted[][] = [[funded()], [problem(409, { code: "insufficient_credits" })], [problem(400)], [problem(503)]];
    for (const scripts of answers) {
      const { fund, logger } = setup(scripts, { policy: { retries: 0 } });
      await fund();
      expect(logger.lines.length).toBeGreaterThan(0);
      for (const line of logger.lines) expect(line.fields).toMatchObject({ marketId: KEY, tenantId: TENANT_A });
      expect(JSON.stringify(logger.lines)).not.toContain(TOKEN);
    }
  });
});
