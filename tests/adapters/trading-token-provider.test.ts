import { afterEach, describe, expect, it, vi } from "vitest";
import { ClientCredentialsTokenProvider, TokenUnavailable } from "../../src/adapters/trading/token-provider.js";
import { TestClock } from "../support/fakes.js";
import { neverAnswers, requestBody } from "../support/http.js";

// No network and no waiting: fetch is replaced and time is the test clock's or the fake timers'.

const SECRET = "s3cret-value-of-the-client";
const TOKEN_URL = "http://identity:8080/realms/chance/protocol/openid-connect/token";

const tokenAnswer = (body: object = { access_token: "token-1", token_type: "Bearer", expires_in: 300 }, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function setup(answers: Array<() => Response | Promise<Response>>, options: { timeoutMs?: number } = {}) {
  const clock = new TestClock();
  const queue = [...answers];
  const fetchMock = vi.fn((_url: string | URL | Request, _init?: RequestInit) => {
    const next = queue.shift();
    if (!next) throw new Error("unexpected token request");
    return Promise.resolve(next());
  });
  const provider = new ClientCredentialsTokenProvider({
    tokenUrl: TOKEN_URL,
    clientId: "markets",
    clientSecret: SECRET,
    clock,
    fetch: fetchMock,
    ...options,
  });
  return { provider, clock, fetchMock };
}

/** The message a refused token() carries, so a test can check what it leaks. */
async function failureOf(promise: Promise<string>): Promise<TokenUnavailable> {
  const error = await promise.then(
    () => null,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(TokenUnavailable);
  return error as TokenUnavailable;
}

afterEach(() => {
  vi.useRealTimers();
});

describe("ClientCredentialsTokenProvider", () => {
  it("asks the token endpoint for a client-credentials token and does not follow redirects", async () => {
    const { provider, fetchMock } = setup([() => tokenAnswer()]);

    expect(await provider.token()).toBe("token-1");

    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe(TOKEN_URL);
    expect(init?.method).toBe("POST");
    expect((init?.headers as Record<string, string>)["content-type"]).toBe("application/x-www-form-urlencoded");
    expect(Object.fromEntries(new URLSearchParams(requestBody(init)))).toEqual({ grant_type: "client_credentials", client_id: "markets", client_secret: SECRET });
    expect(init?.redirect).toBe("error");
  });

  it("reads the system clock unless it is given one", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-01T10:00:00.000Z"));
    const fetchMock = vi.fn(() => Promise.resolve(tokenAnswer()));
    const provider = new ClientCredentialsTokenProvider({ tokenUrl: TOKEN_URL, clientId: "markets", clientSecret: SECRET, fetch: fetchMock });

    expect(await provider.token()).toBe("token-1");
    vi.setSystemTime(new Date("2026-11-01T10:04:29.000Z"));
    expect(await provider.token()).toBe("token-1");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    vi.setSystemTime(new Date("2026-11-01T10:04:30.000Z"));
    expect(await provider.token()).toBe("token-1");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("keeps the token until 30 seconds before it expires, then asks for a new one", async () => {
    const { provider, clock, fetchMock } = setup([() => tokenAnswer(), () => tokenAnswer({ access_token: "token-2", expires_in: 300 })]);

    expect(await provider.token()).toBe("token-1");
    clock.advanceMs(269_000);
    expect(await provider.token()).toBe("token-1");
    expect(fetchMock).toHaveBeenCalledTimes(1);

    clock.advanceMs(1000);
    expect(await provider.token()).toBe("token-2");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("makes callers that arrive during a request share it", async () => {
    let release: (response: Response) => void = () => undefined;
    const { provider, fetchMock } = setup([() => new Promise<Response>((resolve) => (release = resolve))]);

    const callers = [provider.token(), provider.token(), provider.token()];
    release(tokenAnswer());

    expect(await Promise.all(callers)).toEqual(["token-1", "token-1", "token-1"]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("asks again after invalidate()", async () => {
    const { provider, fetchMock } = setup([() => tokenAnswer(), () => tokenAnswer({ access_token: "token-2", expires_in: 300 })]);
    expect(await provider.token()).toBe("token-1");
    provider.invalidate();
    expect(await provider.token()).toBe("token-2");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not store the token of a request that invalidate() overtook", async () => {
    let release: (response: Response) => void = () => undefined;
    const { provider, fetchMock } = setup([
      () => new Promise<Response>((resolve) => (release = resolve)),
      () => tokenAnswer({ access_token: "token-2", expires_in: 300 }),
    ]);

    const slow = provider.token();
    provider.invalidate();
    release(tokenAnswer());
    expect(await slow).toBe("token-1");

    // The first token went to its caller only: the next call asks again.
    expect(await provider.token()).toBe("token-2");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("uses a token that lives no longer than the margin once and does not keep it", async () => {
    const { provider, fetchMock } = setup([() => tokenAnswer({ access_token: "short", expires_in: 20 }), () => tokenAnswer({ access_token: "short-2", expires_in: 20 })]);
    expect(await provider.token()).toBe("short");
    expect(await provider.token()).toBe("short-2");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("assumes a minute for an answer without expires_in, and accepts a lower-case token_type", async () => {
    const { provider, clock, fetchMock } = setup([() => tokenAnswer({ access_token: "token-1", token_type: "bearer" }), () => tokenAnswer({ access_token: "token-2", expires_in: 300 })]);
    expect(await provider.token()).toBe("token-1");
    clock.advanceMs(29_000);
    expect(await provider.token()).toBe("token-1");
    clock.advanceMs(1000);
    expect(await provider.token()).toBe("token-2");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("fails with TokenUnavailable that names the status, never the secret, and tries again on the next call", async () => {
    const { provider, fetchMock } = setup([() => new Response("denied", { status: 401 }), () => tokenAnswer()]);

    const error = await failureOf(provider.token());
    expect(error.message).toBe("The token endpoint answered 401");
    expect(error.message).not.toContain(SECRET);

    expect(await provider.token()).toBe("token-1");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("rejects an answer that is not a usable token response, without repeating its content", async () => {
    const cases: Array<[string, () => Response, string]> = [
      ["not JSON", () => new Response("<html>secret-page</html>", { status: 200 }), "The token response is not JSON"],
      ["a JSON list", () => tokenAnswer([]), "The token response has no access_token"],
      ["JSON null", () => new Response("null", { status: 200 }), "The token response has no access_token"],
      ["a JSON text", () => new Response('"token-1"', { status: 200 }), "The token response has no access_token"],
      ["no access_token", () => tokenAnswer({ expires_in: 300 }), "The token response has no access_token"],
      ["an empty access_token", () => tokenAnswer({ access_token: "", expires_in: 300 }), "The token response has no access_token"],
      ["another token type", () => tokenAnswer({ access_token: "token-1", token_type: "mac", expires_in: 300 }), "The token response is not a bearer token"],
      ["a token type that is no text", () => tokenAnswer({ access_token: "token-1", token_type: 5, expires_in: 300 }), "The token response is not a bearer token"],
      ["a text lifetime", () => tokenAnswer({ access_token: "token-1", expires_in: "300" }), "The token response has no usable expires_in"],
      ["a lifetime of zero", () => tokenAnswer({ access_token: "token-1", expires_in: 0 }), "The token response has no usable expires_in"],
    ];
    for (const [label, answer, message] of cases) {
      const { provider } = setup([answer]);
      const error = await failureOf(provider.token());
      expect(error.message, label).toBe(message);
      expect(error.message).not.toContain("secret-page");
    }
  });

  it("reports an unreachable endpoint with the original error as its cause", async () => {
    const refused = new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } });
    const provider = new ClientCredentialsTokenProvider({ tokenUrl: TOKEN_URL, clientId: "markets", clientSecret: SECRET, fetch: () => Promise.reject(refused) });

    const error = await failureOf(provider.token());
    expect(error.message).toBe("The token endpoint cannot be reached");
    expect(error.cause).toBe(refused);
    expect(error.message).not.toContain(SECRET);
  });

  it("gives up on an endpoint that does not answer within the timeout, and stops the request", async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    const provider = new ClientCredentialsTokenProvider({
      tokenUrl: TOKEN_URL,
      clientId: "markets",
      clientSecret: SECRET,
      timeoutMs: 3000,
      fetch: (_url, init) => {
        signal = init?.signal ?? undefined;
        return neverAnswers(init?.signal);
      },
    });

    const outcome = failureOf(provider.token());
    await vi.advanceTimersByTimeAsync(2999);
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    expect((await outcome).message).toBe("The token endpoint did not answer in time");
    expect(signal?.aborted).toBe(true);
  });

  it("counts the reading of the answer in the timeout", async () => {
    vi.useFakeTimers();
    const provider = new ClientCredentialsTokenProvider({
      tokenUrl: TOKEN_URL,
      clientId: "markets",
      clientSecret: SECRET,
      timeoutMs: 1000,
      // The headers arrive and the body never does; aborting errors the body, as it does in fetch.
      fetch: (_url, init) => {
        const body = new ReadableStream({
          start(controller) {
            init?.signal?.addEventListener("abort", () => controller.error(init.signal?.reason));
          },
        });
        return Promise.resolve(new Response(body, { status: 200 }));
      },
    });

    const outcome = failureOf(provider.token());
    await vi.advanceTimersByTimeAsync(1000);

    const error = await outcome;
    expect(error.message).toBe("The token endpoint did not answer in time");
  });
});
