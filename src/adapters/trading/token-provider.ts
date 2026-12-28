import { TOKEN_REQUEST_TIMEOUT_MS } from "../../config.js";
import type { Clock } from "../../usecases/ports.js";

/** No token could be had: the identity provider is down, slow or refused the client. The message never holds the secret. */
export class TokenUnavailable extends Error {
  override readonly name = "TokenUnavailable";
}

/** Where the funding client gets the bearer token for trading's internal API. */
export interface AccessTokenSource {
  token(): Promise<string>;
  /** The other side refused the token: drop it, so that the next call asks for a new one. */
  invalidate?(): void;
}

export interface ClientCredentialsOptions {
  clientId: string;
  clientSecret: string;
  /** The realm's token endpoint, see `keycloakTokenUrl`. */
  tokenUrl: string;
  clock?: Clock;
  fetch?: typeof fetch;
  /** For the request and the reading of its answer. Default TOKEN_REQUEST_TIMEOUT_MS. */
  timeoutMs?: number;
  /** A cached token is replaced this long before it expires. Default 30000. */
  refreshBeforeExpiryMs?: number;
}

const REFRESH_MARGIN_MS = 30_000;
/** Used only when the answer has no expires_in. */
const FALLBACK_LIFETIME_SECONDS = 60;

interface IssuedToken {
  accessToken: string;
  lifetimeMs: number;
}

interface StoredToken {
  token: string;
  expiresAtMs: number;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

/** The token and its lifetime from the body of a token answer; anything else is a TokenUnavailable. */
function parseIssuedToken(body: unknown): IssuedToken {
  const fields = isObject(body) ? body : {};
  const accessToken = fields["access_token"];
  if (typeof accessToken !== "string" || accessToken === "") throw new TokenUnavailable("The token response has no access_token");

  const tokenType = fields["token_type"];
  if (tokenType !== undefined && !(typeof tokenType === "string" && tokenType.toLowerCase() === "bearer")) {
    throw new TokenUnavailable("The token response is not a bearer token");
  }

  const expiresIn = fields["expires_in"] ?? FALLBACK_LIFETIME_SECONDS;
  if (typeof expiresIn !== "number" || !Number.isFinite(expiresIn) || expiresIn <= 0) {
    throw new TokenUnavailable("The token response has no usable expires_in");
  }
  return { accessToken, lifetimeMs: expiresIn * 1000 };
}

/** Whatever went wrong while asking for a token, as the one error this module raises. */
function toUnavailable(error: unknown, timedOut: boolean): TokenUnavailable {
  // A body cut off by the timeout also reads as broken JSON, so the timeout wins.
  if (timedOut) return new TokenUnavailable("The token endpoint did not answer in time", { cause: error });
  if (error instanceof TokenUnavailable) return error;
  return new TokenUnavailable("The token endpoint cannot be reached", { cause: error });
}

/**
 * The OAuth 2.0 client-credentials grant of the client `markets`. A token is kept until shortly before it
 * expires, and callers that arrive while a request is running share it, so a burst of openings costs one request.
 * Every failure is a TokenUnavailable and is never cached. Its message names the status or the kind of failure, never
 * the secret or the token.
 */
export class ClientCredentialsTokenProvider implements AccessTokenSource {
  private readonly http: typeof fetch;
  private readonly clock: Clock;
  private readonly timeoutMs: number;
  private readonly refreshMarginMs: number;
  private stored: StoredToken | null = null;
  private inflight: Promise<string> | null = null;
  /** Counts invalidate() calls, so that a request already running does not store the token it brings. */
  private invalidations = 0;

  constructor(private readonly options: ClientCredentialsOptions) {
    this.http = options.fetch ?? fetch;
    this.clock = options.clock ?? { now: () => new Date() };
    this.timeoutMs = options.timeoutMs ?? TOKEN_REQUEST_TIMEOUT_MS;
    this.refreshMarginMs = options.refreshBeforeExpiryMs ?? REFRESH_MARGIN_MS;
  }

  token(): Promise<string> {
    const { stored } = this;
    if (stored && this.clock.now().getTime() < stored.expiresAtMs) return Promise.resolve(stored.token);
    this.inflight ??= this.issue().finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  invalidate(): void {
    this.stored = null;
    this.invalidations += 1;
  }

  private async issue(): Promise<string> {
    const seenInvalidations = this.invalidations;
    const { accessToken, lifetimeMs } = await this.requestWithTimeout();
    // A token that lives no longer than the margin is used once and not kept.
    const keptMs = lifetimeMs - this.refreshMarginMs;
    if (seenInvalidations === this.invalidations && keptMs > 0) {
      this.stored = { token: accessToken, expiresAtMs: this.clock.now().getTime() + keptMs };
    }
    return accessToken;
  }

  private async requestWithTimeout(): Promise<IssuedToken> {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);
    try {
      const response = await this.post(controller.signal);
      return parseIssuedToken(await readJson(response));
    } catch (error) {
      throw toUnavailable(error, timedOut);
    } finally {
      clearTimeout(timer);
    }
  }

  private async post(signal: AbortSignal): Promise<Response> {
    const { tokenUrl, clientId, clientSecret } = this.options;
    const form = new URLSearchParams({ grant_type: "client_credentials", client_id: clientId, client_secret: clientSecret });
    const response = await this.http(tokenUrl, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: form.toString(),
      // A redirect would hand the secret to another address.
      redirect: "error",
      signal,
    });
    if (response.ok) return response;
    await response.body?.cancel();
    throw new TokenUnavailable(`The token endpoint answered ${response.status}`);
  }
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch (error) {
    throw new TokenUnavailable("The token response is not JSON", { cause: error });
  }
}
