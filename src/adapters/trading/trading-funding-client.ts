import {
  BrokenCircuitError,
  ConsecutiveBreaker,
  ExponentialBackoff,
  IsolatedCircuitError,
  TaskCancelledError,
  TimeoutStrategy,
  circuitBreaker,
  handleWhen,
  retry,
  timeout,
  wrap,
} from "cockatiel";
import { FUNDING_RETRY_MAX_DELAY_MS } from "../../config.js";
import type { FundingPolicyConfig } from "../../config.js";
import type { FundingClient, FundingRequest, FundingResult, Logger } from "../../usecases/ports.js";
import { TokenUnavailable } from "./token-provider.js";
import type { AccessTokenSource } from "./token-provider.js";

export interface TradingFundingClientOptions {
  /** Base URL of trading's internal API, for example http://trading:8081. */
  baseUrl: string;
  tokens: AccessTokenSource;
  policy: FundingPolicyConfig;
  logger: Logger;
  fetch?: typeof fetch;
  /** Wait before the first repeat; the waits grow with jitter up to `retryMaxDelayMs`. Default 250. */
  retryInitialDelayMs?: number;
  /** Default FUNDING_RETRY_MAX_DELAY_MS. */
  retryMaxDelayMs?: number;
}

const ENDPOINT = "/v1/internal/market-funding";
const INSUFFICIENT_CREDITS_CODE = "insufficient_credits";
const INSUFFICIENT_CREDITS_TYPE = "urn:chance:problem:insufficient-credits";
/** A 409 while the first call with the same Idempotency-Key is still running: a wait, not a refusal. */
const IN_PROGRESS_CODE = "idempotency_in_progress";
/** Without a token nothing is sent; a caller is told to come back after this many seconds. */
const NO_TOKEN_RETRY_AFTER_SECONDS = 5;
/** How much of trading's text is kept for logs and for the detail of a refusal. */
const DETAIL_MAX_LENGTH = 200;
/** How much of an error body is read. */
const BODY_MAX_LENGTH = 8192;

/** An answer that says "not now": the same call may work a moment later. */
class RetryableStatus extends Error {
  constructor(readonly status: number) {
    super(`trading answered ${status}`);
    this.name = "RetryableStatus";
  }
}

const isTimeoutOrAbort = (error: unknown): boolean => error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError");

/** Worth another attempt: trading was not reached, was too slow, or said it cannot take the call now. */
function isRetryable(error: unknown): boolean {
  // fetch rejects with a TypeError when the network fails.
  return error instanceof RetryableStatus || error instanceof TaskCancelledError || error instanceof TypeError || isTimeoutOrAbort(error);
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
  return error instanceof Error ? `${error.name}: ${error.message}`.slice(0, 300) : String(error).slice(0, 300);
}

interface ProblemFields {
  code: string | null;
  type: string | null;
  text: string | null;
}

/** The code, type and text of an RFC 9457 body. A body that is not one gives nulls. */
async function readProblem(response: Response): Promise<ProblemFields> {
  const nothing: ProblemFields = { code: null, type: null, text: null };
  try {
    const body: unknown = JSON.parse((await response.text()).slice(0, BODY_MAX_LENGTH));
    if (typeof body !== "object" || body === null || Array.isArray(body)) return nothing;
    const field = (name: string): string | null => {
      const value = (body as Record<string, unknown>)[name];
      return typeof value === "string" && value !== "" ? value : null;
    };
    return { code: field("code"), type: field("type"), text: field("detail") ?? field("title") };
  } catch {
    return nothing;
  }
}

/** What happened during one `fund` call, as far as the next decision needs to know. */
interface CallState {
  attempts: number;
  /** Set when a request carrying the funding has left this process: from then on a failure is unknown, never "not sent". */
  sent: boolean;
  lastFailure: string;
}

/**
 * The FundingClient for trading's internal endpoint (contracts/outgoing/trading-market-funding.openapi.yaml, DM-19):
 * POST /v1/internal/market-funding with the market id as Idempotency-Key and the service token of the client `markets`.
 *
 * One policy per client (REL-04), outermost first: retries with exponential backoff and jitter, a circuit breaker, a
 * timeout per attempt. Only network errors, timeouts, 408, 429, 409 `idempotency_in_progress` and 5xx count as failures
 * and are repeated. Any other answer is a result and shows the breaker that trading is up.
 *
 * It never throws. The result is funded (200, 201); insufficient_credits (409 with that problem); rejected (another
 * 4xx: trading took nothing); not_sent (the circuit is open or there is no token, before anything left); or unknown
 * (the failures outlasted the retries, or the answer is outside the contract). A 401 or 403 to a repeat is unknown as
 * well: trading checks the token before the key, so it says nothing about the attempt before. The caller repeats an
 * unknown outcome with the same key, which is safe.
 */
export class TradingFundingClient implements FundingClient {
  private readonly url: string;
  private readonly http: typeof fetch;
  private readonly policy;

  constructor(private readonly options: TradingFundingClientOptions) {
    this.url = `${options.baseUrl.replace(/\/+$/, "")}${ENDPOINT}`;
    this.http = options.fetch ?? fetch;
    const { retries, circuitFailures, circuitHalfOpenMs, timeoutMs } = options.policy;
    this.policy = wrap(
      retry(handleWhen(isRetryable), {
        maxAttempts: retries,
        backoff: new ExponentialBackoff({ initialDelay: options.retryInitialDelayMs ?? 250, maxDelay: options.retryMaxDelayMs ?? FUNDING_RETRY_MAX_DELAY_MS }),
      }),
      circuitBreaker(handleWhen(isRetryable), { halfOpenAfter: circuitHalfOpenMs, breaker: new ConsecutiveBreaker(circuitFailures) }),
      timeout(timeoutMs, TimeoutStrategy.Aggressive),
    );
  }

  async fund(request: FundingRequest, idempotencyKey: string): Promise<FundingResult> {
    const fields = { tenantId: request.tenantId, marketId: request.marketId };
    const state: CallState = { attempts: 0, sent: false, lastFailure: "" };
    try {
      const result = await this.policy.execute(({ signal }) => this.attempt(request, idempotencyKey, signal, state));
      this.logAnswer(fields, state.attempts, result);
      return result;
    } catch (error) {
      return this.fail(error, fields, state);
    }
  }

  private async attempt(request: FundingRequest, idempotencyKey: string, signal: AbortSignal, state: CallState): Promise<FundingResult> {
    state.attempts += 1;
    try {
      const token = await this.options.tokens.token();
      const isRepeat = state.sent;
      state.sent = true;
      const response = await this.http(this.url, {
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
      return await this.interpret(response, isRepeat);
    } catch (error) {
      state.lastFailure = describeFailure(error);
      throw error;
    }
  }

  /** One answer as a result, or a RetryableStatus for the answers worth repeating. */
  private async interpret(response: Response, isRepeat: boolean): Promise<FundingResult> {
    const { status } = response;
    if (status === 200 || status === 201) {
      await response.body?.cancel();
      return { kind: "funded" };
    }
    if (status === 408 || status === 429 || status >= 500) {
      await response.body?.cancel();
      throw new RetryableStatus(status);
    }
    if (status < 400) {
      // Nothing in the contract: what trading did is not known.
      await response.body?.cancel();
      return { kind: "unknown", reason: `trading answered with the unexpected status ${status}` };
    }

    const problem = await readProblem(response);
    if (status === 409 && (problem.code === INSUFFICIENT_CREDITS_CODE || problem.type === INSUFFICIENT_CREDITS_TYPE)) {
      return { kind: "insufficient_credits" };
    }
    if (status === 409 && problem.code === IN_PROGRESS_CODE) throw new RetryableStatus(status);
    // The token may have been revoked: the next call asks for a new one.
    if (status === 401) this.options.tokens.invalidate?.();
    if (isRepeat && (status === 401 || status === 403)) {
      return { kind: "unknown", reason: `trading refused the authentication (${status}) of a repeat; an earlier attempt may have been booked` };
    }
    return { kind: "rejected", status, detail: (problem.text ?? `trading answered ${status}`).slice(0, DETAIL_MAX_LENGTH) };
  }

  /** The result for an error that ended the policy. */
  private fail(error: unknown, fields: object, state: CallState): FundingResult {
    if (error instanceof BrokenCircuitError || error instanceof IsolatedCircuitError) {
      return this.notSent(fields, state, "the circuit to trading is open", Math.ceil(this.options.policy.circuitHalfOpenMs / 1000));
    }
    if (error instanceof TokenUnavailable) {
      return this.notSent(fields, state, `no service token for trading: ${error.message}`, NO_TOKEN_RETRY_AFTER_SECONDS);
    }
    const reason = describeFailure(error);
    if (isRetryable(error)) {
      this.options.logger.warn({ ...fields, attempts: state.attempts, reason }, "The funding outcome is unknown after the retries");
    } else {
      // A defect on our side, not a failure of trading: the market stays opening and the worker repeats the call.
      this.options.logger.error({ ...fields, attempts: state.attempts, err: error }, "The funding call failed in an unexpected way");
    }
    return { kind: "unknown", reason };
  }

  /** Nothing was sent, unless an earlier attempt of this call was: then the outcome is unknown. */
  private notSent(fields: object, state: CallState, reason: string, retryAfterSeconds: number): FundingResult {
    const { logger } = this.options;
    if (state.sent) {
      const cutOff = `${reason} after an attempt was sent (last failure: ${state.lastFailure || "none"})`;
      logger.warn({ ...fields, attempts: state.attempts, reason: cutOff }, "The funding outcome is unknown: the call was cut off");
      return { kind: "unknown", reason: cutOff };
    }
    logger.warn({ ...fields, attempts: state.attempts, reason, retryAfterSeconds }, "The funding call was not sent");
    return { kind: "not_sent", reason, retryAfterSeconds };
  }

  private logAnswer(fields: object, attempts: number, result: FundingResult): void {
    const { logger } = this.options;
    switch (result.kind) {
      case "funded":
      case "insufficient_credits":
        logger.info({ ...fields, attempts, outcome: result.kind }, "Trading answered the funding call");
        break;
      case "rejected":
        logger.warn({ ...fields, attempts, status: result.status, detail: result.detail }, "Trading rejected the funding call");
        break;
      case "unknown":
        logger.warn({ ...fields, attempts, reason: result.reason }, "The funding call has no usable answer");
        break;
      // not_sent never gets here: it is logged where it arises, with the wait it asks for.
    }
  }
}
