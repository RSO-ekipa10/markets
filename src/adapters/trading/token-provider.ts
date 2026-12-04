import type { Clock } from "../../usecases/ports.js";

/** Where the funding client gets the bearer token for trading's internal API. */
export interface AccessTokenSource {
  token(): Promise<string>;
  /** The other side refused the token: drop it, so that the next call asks for a new one. */
  invalidate?(): void;
}

/** No token could be had: the identity provider is down, slow or refused the client. The message never holds the secret. */
export class TokenUnavailable extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "TokenUnavailable";
  }
}

export interface ClientCredentialsOptions {
  /** The realm's token endpoint, see `keycloakTokenUrl`. */
  tokenUrl: string;
  clientId: string;
  clientSecret: string;
  /** For the request and the reading of its answer. Default 3000. */
  timeoutMs?: number;
  /** A cached token is replaced this long before it expires. Default 30000. */
  refreshBeforeExpiryMs?: number;
  clock?: Clock;
  fetch?: typeof fetch;
}

const DEFAULT_TIMEOUT_MS = 3000;
const DEFAULT_REFRESH_BEFORE_EXPIRY_MS = 30_000;
/** Used only when the answer has no expires_in. */
const FALLBACK_LIFETIME_SECONDS = 60;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The OAuth 2.0 client-credentials grant of the client `markets` (DM-19). A token is kept until shortly before it
 * expires, and callers that arrive while a request is running share it, so a burst of openings costs one request.
 * Every failure is a TokenUnavailable and is never cached. Its message names the status or the kind of failure, never
 * the secret or the token.
 */
export class ClientCredentialsTokenProvider implements AccessTokenSource {
  private readonly http: typeof fetch;
  private readonly clock: Clock;
  private readonly timeoutMs: number;
  private readonly refreshBeforeExpiryMs: number;
  private current: { value: string; usableUntilMs: number } | null = null;
  private pending: Promise<string> | null = null;
  /** invalidate() moves it on, so that a request already running does not store the token it brings. */
  private epoch = 0;

  constructor(private readonly options: ClientCredentialsOptions) {
    this.http = options.fetch ?? fetch;
    this.clock = options.clock ?? { now: () => new Date() };
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.refreshBeforeExpiryMs = options.refreshBeforeExpiryMs ?? DEFAULT_REFRESH_BEFORE_EXPIRY_MS;
  }

  token(): Promise<string> {
    if (this.current && this.clock.now().getTime() < this.current.usableUntilMs) return Promise.resolve(this.current.value);
    this.pending ??= this.fetchToken().finally(() => {
      this.pending = null;
    });
    return this.pending;
  }

  invalidate(): void {
    this.current = null;
    this.epoch += 1;
  }

  private async fetchToken(): Promise<string> {
    const epoch = this.epoch;
    const { access, lifetimeSeconds } = await this.requestToken();
    // A token that lives no longer than the margin is used once and not kept.
    const keptMs = lifetimeSeconds * 1000 - this.refreshBeforeExpiryMs;
    if (epoch === this.epoch && keptMs > 0) this.current = { value: access, usableUntilMs: this.clock.now().getTime() + keptMs };
    return access;
  }

  private async requestToken(): Promise<{ access: string; lifetimeSeconds: number }> {
    const { tokenUrl, clientId, clientSecret } = this.options;
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);
    try {
      const response = await this.send(tokenUrl, clientId, clientSecret, controller.signal);
      return await readToken(response);
    } catch (error) {
      // A body cut off by the timeout also reads as broken JSON, so the timeout is checked first.
      if (timedOut) throw new TokenUnavailable("The token endpoint did not answer in time", { cause: error });
      if (error instanceof TokenUnavailable) throw error;
      throw new TokenUnavailable("The token endpoint cannot be reached", { cause: error });
    } finally {
      clearTimeout(timer);
    }
  }

  private async send(tokenUrl: string, clientId: string, clientSecret: string, signal: AbortSignal): Promise<Response> {
    const response = await this.http(tokenUrl, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams({ grant_type: "client_credentials", client_id: clientId, client_secret: clientSecret }).toString(),
      // A redirect would hand the secret to another address.
      redirect: "error",
      signal,
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new TokenUnavailable(`The token endpoint answered ${response.status}`);
    }
    return response;
  }
}

/** The access token and its lifetime from the answer of the token endpoint. */
async function readToken(response: Response): Promise<{ access: string; lifetimeSeconds: number }> {
  let body: unknown;
  try {
    body = await response.json();
  } catch (error) {
    throw new TokenUnavailable("The token response is not JSON", { cause: error });
  }
  if (!isRecord(body) || typeof body["access_token"] !== "string" || body["access_token"] === "") {
    throw new TokenUnavailable("The token response has no access_token");
  }
  const type = body["token_type"];
  if (type !== undefined && (typeof type !== "string" || type.toLowerCase() !== "bearer")) {
    throw new TokenUnavailable("The token response is not a bearer token");
  }
  const lifetimeSeconds = body["expires_in"] ?? FALLBACK_LIFETIME_SECONDS;
  if (typeof lifetimeSeconds !== "number" || !Number.isFinite(lifetimeSeconds) || lifetimeSeconds <= 0) {
    throw new TokenUnavailable("The token response has no usable expires_in");
  }
  return { access: body["access_token"], lifetimeSeconds };
}
