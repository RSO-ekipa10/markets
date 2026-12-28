import type { FundingClient, FundingRequest, FundingResult, Logger } from "../../usecases/ports.js";
import { TokenUnavailable } from "./token-provider.js";
import type { AccessTokenSource } from "./token-provider.js";
import { FUNDING_RETRY_MAX_DELAY_MS } from "../../config.js";
import type { FundingPolicyConfig } from "../../config.js";
import {
  retry,
  wrap,
  timeout,
  TimeoutStrategy,
  circuitBreaker,
  ConsecutiveBreaker,
  BrokenCircuitError,
  IsolatedCircuitError,
  TaskCancelledError,
  ExponentialBackoff,
  handleWhen,
} from "cockatiel";

export interface TradingFundingClientOptions {
  tokens: AccessTokenSource;
  logger: Logger;
  policy: FundingPolicyConfig;
  /** Base URL of trading's internal API, for example http://trading:8081. */
  baseUrl: string;
  fetch?: typeof fetch;
  /** Default FUNDING_RETRY_MAX_DELAY_MS. */
  retryMaxDelayMs?: number;
  /** Wait before the first repeat; the waits grow with jitter up to `retryMaxDelayMs`. Default 250. */
  retryInitialDelayMs?: number;
}

const FUNDING_PATH = "/v1/internal/market-funding";
const CREDITS_PROBLEM_CODE = "insufficient_credits";
const CREDITS_PROBLEM_TYPE = "urn:chance:problem:insufficient-credits";
/** A 409 while the first call with the same Idempotency-Key is still running: a wait, not a refusal. */
const STILL_RUNNING_CODE = "idempotency_in_progress";
/** Without a token nothing is sent; a caller is told to come back after this many seconds. */
const NO_TOKEN_RETRY_AFTER_SECONDS = 5;
/** How much of trading's text is kept for logs and for the detail of a refusal. */
const DETAIL_MAX_LENGTH = 200;
/** How much of an error body is read. */
const BODY_MAX_LENGTH = 8192;

/** An answer that says "not now": the same call may work a moment later. */
class RetryableStatus extends Error {
  override readonly name = "RetryableStatus";

  constructor(readonly status: number) {
    super(`trading answered ${status}`);
  }
}

const isTimeoutOrAbort = (error: unknown): boolean => error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError");

/** Worth another attempt: trading was not reached, was too slow, or said it cannot take the call now. */
function isRetryable(error: unknown): boolean {
  // fetch rejects with a TypeError when the network fails.
  return [RetryableStatus, TaskCancelledError, TypeError].some((type) => error instanceof type) || isTimeoutOrAbort(error);
}

/** A short text for the log and for the reason of an unknown outcome. It never holds a token. */
function describeFailure(error: unknown): string {
  if (error instanceof RetryableStatus || error instanceof TokenUnavailable) return error.message;
  if (error instanceof TaskCancelledError || isTimeoutOrAbort(error)) return "trading did not answer in time";
  if (error instanceof TypeError) {
    const cause: unknown = error.cause;
    const code = typeof cause === "object" && cause !== null && "code" in cause ? String(cause.code) : error.message;
    return `trading cannot be reached (${code})`;
  }
  const text = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  return text.slice(0, 300);
}

interface Problem {
  code: string | null;
  type: string | null;
  text: string | null;
}

const NO_PROBLEM: Problem = { code: null, type: null, text: null };

/** The code, type and text of an RFC 9457 body. A body that is not one gives nulls. */
async function readProblem(response: Response): Promise<Problem> {
  let body: unknown;
  try {
    body = JSON.parse((await response.text()).slice(0, BODY_MAX_LENGTH));
  } catch {
    return NO_PROBLEM;
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) return NO_PROBLEM;
  const members = body as Record<string, unknown>;
  const text = (name: string): string | null => {
    const value = members[name];
    return typeof value === "string" && value !== "" ? value : null;
  };
  return { code: text("code"), type: text("type"), text: text("detail") ?? text("title") };
}

/** How a status that is not a refusal is handled: `funded` and `unexpected` end the call, `retry` repeats it. */
function classifyStatus(status: number): "funded" | "retry" | "unexpected" | "refused" {
  if (status === 200 || status === 201) return "funded";
  if (status === 408 || status === 429 || status >= 500) return "retry";
  return status < 400 ? "unexpected" : "refused";
}

interface CallOptions {
  token: string;
  idempotencyKey: string;
  signal: AbortSignal;
}

/** What is known about one `fund` call while it runs, and the fields every log line of it carries. */
class CallTrace {
  attempts = 0;
  /** Set when a request carrying the funding has left this process: from then on a failure is unknown, never "not sent". */
  sent = false;
  lastFailure = "";
  readonly ids: { tenantId: string; marketId: string };

  constructor(request: FundingRequest) {
    this.ids = { tenantId: request.tenantId, marketId: request.marketId };
  }
}

/**
 * The FundingClient for trading's internal endpoint (contracts/outgoing/trading-market-funding.openapi.yaml):
 * POST /v1/internal/market-funding with the market id as Idempotency-Key and the service token of the client `markets`.
 *
 * One policy per client, outermost first: retries with exponential backoff and jitter, a circuit breaker, a
 * timeout per attempt. The token is had before the breaker and the timeout, so a slow or failing identity provider ends
 * as not_sent and never opens the circuit to trading. Only network errors, timeouts, 408, 429, 409 `idempotency_in_progress` and 5xx count as failures
 * and are repeated. Any other answer is a result and shows the breaker that trading is up.
 *
 * It never throws. The result is funded (200, 201); insufficient_credits (409 with that problem); rejected (another
 * 4xx: trading took nothing); not_sent (the circuit is open or there is no token, before anything left); or unknown
 * (the failures outlasted the retries, or the answer is outside the contract). A 401 or 403 to a repeat is unknown as
 * well: trading checks the token before the key, so it says nothing about the attempt before. The caller repeats an
 * unknown outcome with the same key, which is safe.
 */
export class TradingFundingClient implements FundingClient {
  private readonly endpoint: string;
  private readonly send: typeof fetch;
  private readonly repeat;
  private readonly trading;

  constructor(private readonly options: TradingFundingClientOptions) {
    this.endpoint = options.baseUrl.replace(/\/+$/, "") + FUNDING_PATH;
    this.send = options.fetch ?? fetch;
    const { retries, circuitFailures, circuitHalfOpenMs, timeoutMs } = options.policy;
    const backoff = new ExponentialBackoff({
      initialDelay: options.retryInitialDelayMs ?? 250,
      maxDelay: options.retryMaxDelayMs ?? FUNDING_RETRY_MAX_DELAY_MS,
    });
    const failures = handleWhen(isRetryable);
    this.repeat = retry(failures, { maxAttempts: retries, backoff });
    this.trading = wrap(
      circuitBreaker(failures, { halfOpenAfter: circuitHalfOpenMs, breaker: new ConsecutiveBreaker(circuitFailures) }),
      timeout(timeoutMs, TimeoutStrategy.Aggressive),
    );
  }

  async fund(request: FundingRequest, idempotencyKey: string): Promise<FundingResult> {
    const trace = new CallTrace(request);
    let result: FundingResult;
    try {
      result = await this.repeat.execute(() => this.attempt(request, idempotencyKey, trace));
    } catch (error) {
      return this.resultOfFailure(error, trace);
    }
    this.logAnswer(result, trace);
    return result;
  }

  private async attempt(request: FundingRequest, idempotencyKey: string, trace: CallTrace): Promise<FundingResult> {
    const token = await this.options.tokens.token();
    return this.trading.execute(({ signal }) => this.call(request, { token, idempotencyKey, signal }, trace));
  }

  private async call(request: FundingRequest, { token, idempotencyKey, signal }: CallOptions, trace: CallTrace): Promise<FundingResult> {
    trace.attempts += 1;
    const afterEarlierAttempt = trace.sent;
    trace.sent = true;
    try {
      const response = await this.send(this.endpoint, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "idempotency-key": idempotencyKey,
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify({ marketId: request.marketId, tenantId: request.tenantId, creatorId: request.creatorId, amount: request.amount }),
        // A redirect would carry the token to another address; it is an answer to read, not to follow.
        redirect: "manual",
        signal,
      });
      return await this.interpret(response, afterEarlierAttempt);
    } catch (error) {
      trace.lastFailure = describeFailure(error);
      throw error;
    }
  }

  /** One answer as a result, or a RetryableStatus for the answers worth repeating. */
  private async interpret(response: Response, afterEarlierAttempt: boolean): Promise<FundingResult> {
    const { status } = response;
    const disposition = classifyStatus(status);
    if (disposition === "refused") return this.interpretRefusal(response, afterEarlierAttempt);

    await response.body?.cancel();
    if (disposition === "funded") return { kind: "funded" };
    if (disposition === "retry") throw new RetryableStatus(status);
    // Nothing in the contract: what trading did is not known.
    return { kind: "unknown", reason: `trading answered with the unexpected status ${status}` };
  }

  private async interpretRefusal(response: Response, afterEarlierAttempt: boolean): Promise<FundingResult> {
    const { status } = response;
    const problem = await readProblem(response);
    if (status === 409) {
      if (problem.code === CREDITS_PROBLEM_CODE || problem.type === CREDITS_PROBLEM_TYPE) return { kind: "insufficient_credits" };
      if (problem.code === STILL_RUNNING_CODE) throw new RetryableStatus(status);
    }
    const authFailure = status === 401 || status === 403;
    // The token may have been revoked: the next call asks for a new one.
    if (status === 401) this.options.tokens.invalidate?.();
    if (authFailure && afterEarlierAttempt) {
      return { kind: "unknown", reason: `trading refused the authentication (${status}) of a repeat; an earlier attempt may have been booked` };
    }
    return { kind: "rejected", status, detail: (problem.text ?? `trading answered ${status}`).slice(0, DETAIL_MAX_LENGTH) };
  }

  /** The result for an error that ended the policy. */
  private resultOfFailure(error: unknown, trace: CallTrace): FundingResult {
    if (error instanceof BrokenCircuitError || error instanceof IsolatedCircuitError) {
      const waitSeconds = Math.ceil(this.options.policy.circuitHalfOpenMs / 1000);
      return this.notSent(trace, "the circuit to trading is open", waitSeconds);
    }
    if (error instanceof TokenUnavailable) {
      return this.notSent(trace, `no service token for trading: ${error.message}`, NO_TOKEN_RETRY_AFTER_SECONDS);
    }
    const { logger } = this.options;
    const logged = { ...trace.ids, attempts: trace.attempts };
    const reason = describeFailure(error);
    if (isRetryable(error)) {
      logger.warn({ ...logged, reason }, "The funding outcome is unknown after the retries");
    } else {
      // A defect on our side, not a failure of trading: the market stays opening and the worker repeats the call.
      logger.error({ ...logged, err: error }, "The funding call failed in an unexpected way");
    }
    return { kind: "unknown", reason };
  }

  /** Nothing was sent, unless an earlier attempt of this call was: then the outcome is unknown. */
  private notSent(trace: CallTrace, reason: string, retryAfterSeconds: number): FundingResult {
    const { logger } = this.options;
    const logged = { ...trace.ids, attempts: trace.attempts };
    if (!trace.sent) {
      logger.warn({ ...logged, reason, retryAfterSeconds }, "The funding call was not sent");
      return { kind: "not_sent", reason, retryAfterSeconds };
    }
    const cutOff = `${reason} after an attempt was sent (last failure: ${trace.lastFailure || "none"})`;
    logger.warn({ ...logged, reason: cutOff }, "The funding outcome is unknown: the call was cut off");
    return { kind: "unknown", reason: cutOff };
  }

  /** One line per answer; a not_sent is logged where it arises, with the wait it asks for. */
  private logAnswer(result: FundingResult, trace: CallTrace): void {
    const { logger } = this.options;
    const logged = { ...trace.ids, attempts: trace.attempts };
    if (result.kind === "funded" || result.kind === "insufficient_credits") {
      logger.info({ ...logged, outcome: result.kind }, "Trading answered the funding call");
    } else if (result.kind === "rejected") {
      logger.warn({ ...logged, status: result.status, detail: result.detail }, "Trading rejected the funding call");
    } else if (result.kind === "unknown") {
      logger.warn({ ...logged, reason: result.reason }, "The funding call has no usable answer");
    }
  }
}
