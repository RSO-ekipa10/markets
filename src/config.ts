import { DEFAULT_STREAM_MAX_AGE_DAYS, MAX_STREAM_MAX_AGE_DAYS, MIN_STREAM_MAX_AGE_DAYS } from "./adapters/retention.js";
import type { MarketRules } from "./domain/market.js";
import { OPENING_LEASE_MS } from "./usecases/support.js";

// Settings are read once at startup. A bad value stops the process and names every problem; the value itself is never printed.

export const LOG_LEVELS = ["fatal", "error", "warn", "info", "debug", "trace", "silent"] as const;

/** With the ten seconds a close may take, this still fits the chart's 30 second grace period. */
export const MAX_SHUTDOWN_DELAY_MS = 15_000;
/** A market can never be funded with more credits than this. */
export const FUNDING_AMOUNT_LIMIT = 1_000_000;
/** The longest MARKET_MIN_LEAD_MS: one week. */
export const MAX_MIN_LEAD_MS = 7 * 24 * 3_600_000;

/** How the fake funding client answers (local runs only). */
export const FAKE_FUNDING_MODES = ["funded", "insufficient", "unknown"] as const;
export type FakeFundingMode = (typeof FAKE_FUNDING_MODES)[number];

/** The longest wait between two attempts of one funding call: the client's backoff never grows past it. */
export const FUNDING_RETRY_MAX_DELAY_MS = 2000;
/** What the lease of a pending opening keeps free beyond the longest funding call: claiming, settling, clock drift. */
export const FUNDING_LEASE_MARGIN_MS = 5000;

export class ConfigError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(`Invalid configuration:\n- ${problems.join("\n- ")}`);
    this.name = "ConfigError";
  }
}

export interface AuthConfig {
  jwksUrl: string;
  issuer: string;
  audience: string;
  rolesClaim: string;
  tenantClaim: string;
}

/** The identity provider's client `markets`: a service account that asks for the token trading expects. */
export interface KeycloakConfig {
  /** Base URL without a trailing slash. */
  url: string;
  realm: string;
  clientId: string;
  /** Never logged or put into a message. */
  clientSecret: string;
}

/** Trading's internal API. */
export interface TradingConfig {
  /** Base URL without a trailing slash, for example http://trading:8081. */
  baseUrl: string;
}

/** How one funding call to trading is guarded. */
export interface FundingPolicyConfig {
  /** Per attempt, token request included. */
  timeoutMs: number;
  /** Repeats after the first attempt. */
  retries: number;
  /** Failed calls in a row that open the circuit. */
  circuitFailures: number;
  /** How long the circuit stays open before it lets one call through. */
  circuitHalfOpenMs: number;
}

/** The longest one funding call can take: every attempt runs into its timeout and every wait is the longest. */
export function worstFundingCallMs(policy: Pick<FundingPolicyConfig, "timeoutMs" | "retries">): number {
  return (policy.retries + 1) * policy.timeoutMs + policy.retries * FUNDING_RETRY_MAX_DELAY_MS;
}

/** The token endpoint of the client's realm. */
export function keycloakTokenUrl(keycloak: Pick<KeycloakConfig, "url" | "realm">): string {
  return `${keycloak.url}/realms/${encodeURIComponent(keycloak.realm)}/protocol/openid-connect/token`;
}

/** The settings of a running service that its operator may want to change. */
export interface RuntimeSettings {
  logLevel: string;
  marketRules: MarketRules;
}

export interface Config {
  /** "local" allows in-memory fallbacks; any other value (default "production") requires every setting. */
  appEnv: string;
  isLocal: boolean;
  port: number;
  logLevel: string;
  marketRules: MarketRules;
  auth: AuthConfig;
  /** Null only in a local run that has no TRADING_URL: a fake funding client answers instead. */
  trading: TradingConfig | null;
  /** Set exactly when `trading` is: the token settings are read only for the trading call. */
  keycloak: KeycloakConfig | null;
  funding: FundingPolicyConfig;
  /** How the fake funding client answers; only APP_ENV=local may set it. */
  fakeFundingMode: FakeFundingMode;
  /** The PostgreSQL connection string, login included; never logged. Null only in a local run, which then keeps its data in memory. */
  databaseUrl: string | null;
  /** The most connections the service opens to the database. */
  databasePoolMax: number;
  /** The NATS server. Null only in a local run, which then logs its events instead of publishing them. */
  natsUrl: string | null;
  /** How often the outbox relay polls for unpublished events. */
  outboxPollMs: number;
  /**
   * How long the broker keeps published events (STREAM_MAX_AGE_DAYS, 1 to 365 days, default 30). main.ts turns it into
   * one number for everything that needs it, so they agree.
   */
  streamMaxAgeDays: number;
  /** How often the opening-retry worker looks for due pending openings. */
  openingRetryIntervalMs: number;
  /**
   * After SIGTERM the service first answers 503 on the readiness probe and keeps serving for this long, so that the
   * load balancer stops sending requests; only then does it close the server.
   */
  shutdownDelayMs: number;
}

// Defaults of the token settings in local mode: a Keycloak on port 8081. Tokens are always verified.
export const LOCAL_AUTH = {
  jwksUrl: "http://localhost:8081/realms/chance/protocol/openid-connect/certs",
  issuer: "http://localhost:8081/realms/chance",
  audience: "chance",
};

export const DEFAULT_RUNTIME_SETTINGS: RuntimeSettings = {
  logLevel: "info",
  marketRules: { fundingMin: 100, fundingMax: 100_000, minLeadMs: 5 * 60_000 },
};

type Source = Readonly<Record<string, string | undefined>>;

/** Readers of one source of settings. Each records its problems instead of throwing, so all of them are reported. */
function readerOf(source: Source, problems: string[]) {
  const text = (name: string): string | undefined => {
    const value = source[name]?.trim();
    return value ? value : undefined;
  };
  const integer = (name: string, fallback: number, min: number, max: number): number => {
    const raw = text(name);
    if (raw === undefined) return fallback;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < min || value > max) {
      problems.push(`${name} must be an integer from ${min} to ${max}`);
      return fallback;
    }
    return value;
  };
  const choice = <T extends string>(name: string, allowed: readonly T[], fallback: T): T => {
    const raw = text(name);
    if (raw === undefined) return fallback;
    if ((allowed as readonly string[]).includes(raw)) return raw as T;
    problems.push(`${name} must be one of: ${allowed.join(", ")}`);
    return fallback;
  };
  /**
   * The value as it is when it is a URL of one of the protocols; otherwise null. A login in the URL is refused unless
   * the setting is a connection string, which carries one.
   */
  const url = (name: string, protocols: readonly string[], value: string | undefined, carriesLogin = false): string | null => {
    if (value === undefined) return null;
    try {
      const parsed = new URL(value);
      const loginAllowed = carriesLogin || (parsed.username === "" && parsed.password === "");
      if (protocols.includes(parsed.protocol) && loginAllowed) return value;
    } catch {
      // Reported below.
    }
    const starts = protocols.map((protocol) => `${protocol}//`).join(" or ");
    problems.push(`${name} must be a URL starting with ${starts}${carriesLogin ? "" : ", without a user name or password"}`);
    return null;
  };
  /** The settings that may change while the service runs, read on top of `base`; the minimum must not exceed the maximum. */
  const runtime = (base: RuntimeSettings): RuntimeSettings => {
    const logLevel = choice("LOG_LEVEL", LOG_LEVELS, base.logLevel);
    let fundingMin = integer("MARKET_FUNDING_MIN", base.marketRules.fundingMin, 1, FUNDING_AMOUNT_LIMIT);
    let fundingMax = integer("MARKET_FUNDING_MAX", base.marketRules.fundingMax, 1, FUNDING_AMOUNT_LIMIT);
    const minLeadMs = integer("MARKET_MIN_LEAD_MS", base.marketRules.minLeadMs, 0, MAX_MIN_LEAD_MS);
    if (fundingMin > fundingMax) {
      problems.push("MARKET_FUNDING_MIN must not be greater than MARKET_FUNDING_MAX");
      fundingMin = base.marketRules.fundingMin;
      fundingMax = base.marketRules.fundingMax;
    }
    return { logLevel, marketRules: { fundingMin, fundingMax, minLeadMs } };
  };
  return { text, integer, choice, url, runtime };
}

const stripTrailingSlashes = (value: string): string => value.replace(/\/+$/, "");

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const problems: string[] = [];
  const read = readerOf(env, problems);
  const { text, integer, url, choice } = read;

  const appEnv = text("APP_ENV") ?? "production";
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(appEnv)) problems.push("APP_ENV must be lowercase letters, digits and dashes");
  const isLocal = appEnv === "local";

  /** A setting that only APP_ENV=local may leave out, unless `mandatory` says it is needed in this run too. */
  const needed = (name: string, hint: string, mandatory = !isLocal): string | undefined => {
    const value = text(name);
    if (value === undefined && mandatory) {
      problems.push(`${name} is required (${hint})${isLocal ? "" : "; only APP_ENV=local may leave it out"}`);
    }
    return value;
  };
  /** Like `needed`, with the value a local run falls back to. */
  const required = (name: string, hint: string, local: string): string => needed(name, hint) ?? local;

  const runtime = read.runtime(DEFAULT_RUNTIME_SETTINGS);
  const auth: AuthConfig = {
    jwksUrl: url("AUTH_JWKS_URL", ["http:", "https:"], required("AUTH_JWKS_URL", "the JWKS URL of the identity provider", LOCAL_AUTH.jwksUrl)) ?? LOCAL_AUTH.jwksUrl,
    issuer: required("AUTH_ISSUER", "the issuer (iss) of the tokens", LOCAL_AUTH.issuer),
    audience: required("AUTH_AUDIENCE", "the audience (aud) of the tokens", LOCAL_AUTH.audience),
    rolesClaim: text("AUTH_ROLES_CLAIM") ?? "realm_access.roles",
    tenantClaim: text("AUTH_TENANT_CLAIM") ?? "organization",
  };

  // A deployed service always calls trading. A local one does so only when TRADING_URL is set; otherwise it uses the fake.
  const callsTrading = !isLocal || text("TRADING_URL") !== undefined;
  const tradingUrl = url("TRADING_URL", ["http:", "https:"], needed("TRADING_URL", "the base URL of trading's internal API"));
  const keycloakUrl = url("KEYCLOAK_URL", ["http:", "https:"], needed("KEYCLOAK_URL", "the base URL of the identity provider", callsTrading));
  const realm = needed("KEYCLOAK_REALM", "the realm of the identity provider", callsTrading);
  const clientSecret = needed("MARKETS_CLIENT_SECRET", "the secret of the client that asks for trading's token", callsTrading);
  const clientId = text("MARKETS_CLIENT_ID") ?? "markets";
  const trading: TradingConfig | null = tradingUrl !== null ? { baseUrl: stripTrailingSlashes(tradingUrl) } : null;
  const keycloak: KeycloakConfig | null =
    trading !== null && keycloakUrl !== null && realm !== undefined && clientSecret !== undefined
      ? { url: stripTrailingSlashes(keycloakUrl), realm, clientId, clientSecret }
      : null;

  const funding: FundingPolicyConfig = {
    timeoutMs: integer("FUNDING_TIMEOUT_MS", 3000, 100, 60_000),
    retries: integer("FUNDING_RETRIES", 2, 0, 10),
    circuitFailures: integer("FUNDING_CIRCUIT_FAILURES", 5, 1, 100),
    circuitHalfOpenMs: integer("FUNDING_CIRCUIT_HALF_OPEN_MS", 10_000, 1000, 600_000),
  };
  // Another instance may claim an opening whose lease has run out, so a call has to end well inside the lease.
  const worstCallMs = worstFundingCallMs(funding);
  if (worstCallMs + FUNDING_LEASE_MARGIN_MS > OPENING_LEASE_MS) {
    problems.push(
      `FUNDING_TIMEOUT_MS and FUNDING_RETRIES allow a funding call of ${worstCallMs} ms, which with a margin of ${FUNDING_LEASE_MARGIN_MS} ms does not fit in the ${OPENING_LEASE_MS} ms lease of an opening`,
    );
  }

  const databaseUrl = url("DATABASE_URL", ["postgres:", "postgresql:"], needed("DATABASE_URL", "the connection string of the PostgreSQL database"), true);

  const natsUrl = url("NATS_URL", ["nats:", "tls:"], needed("NATS_URL", "the address of the NATS server"));

  const fakeFundingMode = choice("FAKE_FUNDING_MODE", FAKE_FUNDING_MODES, "funded");
  if (!isLocal && text("FAKE_FUNDING_MODE") !== undefined) problems.push("FAKE_FUNDING_MODE is only allowed with APP_ENV=local");

  const config: Config = {
    appEnv,
    isLocal,
    port: integer("PORT", 8080, 1, 65535),
    logLevel: runtime.logLevel,
    marketRules: runtime.marketRules,
    auth,
    trading,
    keycloak,
    funding,
    fakeFundingMode,
    databaseUrl,
    databasePoolMax: integer("DATABASE_POOL_MAX", 5, 1, 50),
    natsUrl,
    outboxPollMs: integer("OUTBOX_POLL_MS", 300, 50, 60_000),
    streamMaxAgeDays: integer("STREAM_MAX_AGE_DAYS", DEFAULT_STREAM_MAX_AGE_DAYS, MIN_STREAM_MAX_AGE_DAYS, MAX_STREAM_MAX_AGE_DAYS),
    openingRetryIntervalMs: integer("OPENING_RETRY_INTERVAL_MS", 5000, 100, 600_000),
    // Nobody routes traffic to a local run, so it does not wait.
    shutdownDelayMs: integer("SHUTDOWN_DELAY_MS", isLocal ? 0 : 5000, 0, MAX_SHUTDOWN_DELAY_MS),
  };
  if (problems.length > 0) throw new ConfigError(problems);
  return config;
}

/** The startup values of the runtime settings. */
export function runtimeSettingsOf(config: Config): RuntimeSettings {
  return { logLevel: config.logLevel, marketRules: { ...config.marketRules } };
}
