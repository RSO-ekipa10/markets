import { DEFAULT_STREAM_MAX_AGE_DAYS, MAX_STREAM_MAX_AGE_DAYS, MIN_STREAM_MAX_AGE_DAYS } from "./adapters/retention.js";
import type { MarketRules } from "./domain/market.js";
import { SecretFilesError, withSecretFiles } from "./secret-files.js";
import type { DailyLimits } from "./usecases/ports.js";
import { OPENING_LEASE_MS } from "./usecases/support.js";

// The environment is read once, at startup, with the files of SECRETS_DIR, the secrets, over it. A bad value stops the
// process with one message that lists every problem; the value itself is never part of it, because it may be a password.
//
// The keys in RUNTIME_KEYS can also change later (ADR-037): defaults, then the watched runtime file, then the
// environment, which always wins. A bad value in the file stops nothing; the one in force stays.

export const LOG_LEVELS = ["fatal", "error", "warn", "info", "debug", "trace", "silent"] as const;
/** What the runtime file may set. */
export const RUNTIME_KEYS = [
  "LOG_LEVEL",
  "MARKET_FUNDING_MIN",
  "MARKET_FUNDING_MAX",
  "MARKET_MIN_LEAD_MS",
  "MARKETS_PER_DAY_MAX",
  "SHARE_LINKS_PER_DAY_MAX",
  "AUTO_CLOSE_ENABLED",
  "AUTO_CLOSE_INTERVAL_MS",
] as const;
type RuntimeKey = (typeof RUNTIME_KEYS)[number];

export const FAKE_FUNDING_MODES = ["funded", "insufficient", "unknown"] as const;
export type FakeFundingMode = (typeof FAKE_FUNDING_MODES)[number];

/** Closing may take ten seconds; with this delay before it, the pod still ends inside the chart's 30 second grace period. */
export const MAX_SHUTDOWN_DELAY_MS = 15_000;
/** The most credits a single market can be funded with. */
export const FUNDING_AMOUNT_LIMIT = 1_000_000;
/** The upper bound of MARKET_MIN_LEAD_MS: one week. */
export const MAX_MIN_LEAD_MS = 7 * 24 * 3_600_000;
/** The upper bound of the two daily limits, enough for a load test. */
export const DAILY_LIMIT_MAX = 1_000_000;
/** The bounds of AUTO_CLOSE_INTERVAL_MS: a second, since every run visits every tenant, to an hour. */
export const AUTO_CLOSE_INTERVAL_MIN_MS = 1000;
export const AUTO_CLOSE_INTERVAL_MAX_MS = 3_600_000;
/** The funding client's backoff never waits longer than this between two attempts. */
export const FUNDING_RETRY_MAX_DELAY_MS = 2000;
/** How long the service waits for a token of its own, which each attempt may have to ask for before it calls trading. */
export const TOKEN_REQUEST_TIMEOUT_MS = 3000;
/** Room that the lease of a pending opening keeps beyond the longest funding call: claiming, settling, clock drift. */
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
  /** The audience of the tokens that other services call the internal endpoints with. */
  internalAudience: string;
  /** The claim that names the calling client in such a token. */
  internalClientClaim: string;
  /** The client of the tenants service, the only one that may ask what a share link allows. */
  tenantsClientId: string;
}

/** Trading's internal API. */
export interface TradingConfig {
  /** Without a trailing slash, for example http://trading:8081. */
  baseUrl: string;
}

/** The identity provider's client `markets`, a service account that fetches the token trading expects. */
export interface KeycloakConfig {
  /** Without a trailing slash. */
  url: string;
  realm: string;
  clientId: string;
  /** Never logged and never part of a message. */
  clientSecret: string;
}

/** How a funding call to trading is guarded. */
export interface FundingPolicyConfig {
  /** For one attempt; the token request before it has a limit of its own, TOKEN_REQUEST_TIMEOUT_MS. */
  timeoutMs: number;
  /** Attempts after the first one. */
  retries: number;
  /** Consecutive failures that open the circuit. */
  circuitFailures: number;
  /** How long the circuit stays open before it lets a single call through. */
  circuitHalfOpenMs: number;
}

/** The closing of markets at their close time. */
export interface AutoCloseSettings {
  /** AUTO_CLOSE_ENABLED, the kill switch. */
  enabled: boolean;
  /** AUTO_CLOSE_INTERVAL_MS, the pause between two runs. */
  intervalMs: number;
}

/** What an operator may change on a running service. */
export interface RuntimeSettings {
  logLevel: string;
  marketRules: MarketRules;
  dailyLimits: DailyLimits;
  autoClose: AutoCloseSettings;
}

export interface Config {
  /** "local" allows in-memory fallbacks; any other value (default "production") needs every setting. */
  appEnv: string;
  isLocal: boolean;
  port: number;
  /** Where GET /metrics listens; never the API port. */
  metricsPort: number;
  /** SERVICE_VERSION, the commit of the image; it names the version in the traces. */
  version: string;
  /** Where the traces go (OTLP over HTTP); null sends none. */
  tracesEndpoint: string | null;
  logLevel: string;
  marketRules: MarketRules;
  dailyLimits: DailyLimits;
  autoClose: AutoCloseSettings;
  /** The mounted file with the runtime keys. Null when there is none to watch. */
  runtimeConfigFile: string | null;
  runtimeConfigPollMs: number;
  /**
   * After SIGTERM the readiness probe answers 503 and the service keeps serving for this long, so that the load
   * balancer stops sending requests before the server closes.
   */
  shutdownDelayMs: number;
  auth: AuthConfig;
  /** Null only in a local run without TRADING_URL, where a fake funding client answers. */
  trading: TradingConfig | null;
  /** Set exactly when `trading` is; the token settings are only read for the trading call. */
  keycloak: KeycloakConfig | null;
  funding: FundingPolicyConfig;
  /** The answers of the fake funding client; only APP_ENV=local may set it. */
  fakeFundingMode: FakeFundingMode;
  /** PostgreSQL connection string with its login, never logged. Null only in a local run, which keeps data in memory. */
  databaseUrl: string | null;
  databasePoolMax: number;
  /** Null only in a local run, which logs its events instead of publishing them. */
  natsUrl: string | null;
  /** How often the outbox relay looks for unpublished events. */
  outboxPollMs: number;
  /** How long the broker keeps events, in days; main.ts turns it into one number that everything shares. */
  streamMaxAgeDays: number;
  /** How often the worker looks for pending openings that are due. */
  openingRetryIntervalMs: number;
}

// Token settings of a local run: Keycloak on port 8081. Tokens are verified in every mode.
const LOCAL_ISSUER = "http://localhost:8081/realms/chance";
export const LOCAL_AUTH = {
  jwksUrl: `${LOCAL_ISSUER}/protocol/openid-connect/certs`,
  issuer: LOCAL_ISSUER,
  audience: "chance",
};

export const DEFAULT_RUNTIME_SETTINGS: RuntimeSettings = {
  logLevel: "info",
  marketRules: { fundingMin: 100, fundingMax: 100_000, minLeadMs: 5 * 60_000 },
  dailyLimits: { markets: 50, shareLinks: 50 },
  autoClose: { enabled: true, intervalMs: 15_000 },
};

/** Every attempt waits for a token and runs into its timeout, and every wait is the longest one: the most a funding call can take. */
export function worstFundingCallMs({ timeoutMs, retries }: Pick<FundingPolicyConfig, "timeoutMs" | "retries">): number {
  const attempts = retries + 1;
  return attempts * (TOKEN_REQUEST_TIMEOUT_MS + timeoutMs) + retries * FUNDING_RETRY_MAX_DELAY_MS;
}

/** The token endpoint of the client's realm. */
export function keycloakTokenUrl({ url, realm }: Pick<KeycloakConfig, "url" | "realm">): string {
  return [url, "realms", encodeURIComponent(realm), "protocol/openid-connect/token"].join("/");
}

/** The runtime part of a configuration, copied so that changing one does not change the other. */
export function runtimeSettingsOf(config: Config): RuntimeSettings {
  return { logLevel: config.logLevel, marketRules: { ...config.marketRules }, dailyLimits: { ...config.dailyLimits }, autoClose: { ...config.autoClose } };
}

interface IntegerRange {
  fallback: number;
  min: number;
  max: number;
  /** Taken instead of a bad value. */
  whenBad: number;
}

const between = (fallback: number, min: number, max: number, whenBad = fallback): IntegerRange => ({ fallback, min, max, whenBad });
const stripSlashes = (address: string): string => address.replace(/\/+$/, "");

/** Typed access to settings. A bad value is noted in `problems` and replaced, so all of them are reported. */
class Env {
  readonly problems: string[] = [];

  constructor(private readonly vars: Readonly<Record<string, string | undefined>>) {}

  /** The trimmed value; an empty one counts as unset, as the production chart leaves some settings empty. */
  text(name: string): string | undefined {
    const value = this.vars[name]?.trim();
    return value === "" ? undefined : value;
  }

  integer(name: string, { fallback, min, max, whenBad }: IntegerRange): number {
    const raw = this.text(name);
    if (raw === undefined) return fallback;
    const parsed = Number(raw);
    if (Number.isInteger(parsed) && parsed >= min && parsed <= max) return parsed;
    this.problems.push(`${name} must be an integer from ${min} to ${max}`);
    return whenBad;
  }

  choice<T extends string>(name: string, allowed: readonly T[], fallback: T, whenBad = fallback): T {
    const raw = this.text(name);
    if (raw === undefined) return fallback;
    const match = allowed.find((option) => option === raw);
    if (match !== undefined) return match;
    this.problems.push(`${name} must be one of: ${allowed.join(", ")}`);
    return whenBad;
  }

  /**
   * A switch that fails closed: a value that is neither "true" nor "false", an empty one included, is a problem and
   * means false, whatever `fallback` says, so that a typo never leaves the feature running.
   */
  killSwitch(name: string, fallback: boolean): boolean {
    const raw = this.vars[name]?.trim();
    if (raw === undefined) return fallback;
    if (raw === "true" || raw === "false") return raw === "true";
    this.problems.push(`${name} must be true or false; anything else switches it off`);
    return false;
  }

  /** `raw` when it is a URL of one of the protocols, else null. Only a connection string may carry a login. */
  address(name: string, protocols: readonly string[], raw: string | undefined, allowLogin = false): string | null {
    if (raw === undefined) return null;
    const parsed = URL.parse(raw);
    const hasLogin = parsed !== null && (parsed.username !== "" || parsed.password !== "");
    if (parsed !== null && protocols.includes(parsed.protocol) && (allowLogin || !hasLogin)) return raw;
    const schemes = protocols.map((protocol) => `${protocol}//`).join(" or ");
    this.problems.push(`${name} must be a URL starting with ${schemes}${allowLogin ? "" : ", without a user name or password"}`);
    return null;
  }

  /**
   * The runtime keys on top of `base`. A bad value gives the one of `inForce`, and so do both funding bounds when the
   * minimum is above the maximum.
   */
  runtime(base: RuntimeSettings, inForce: RuntimeSettings = base): RuntimeSettings {
    const { marketRules: rules } = base;
    const { marketRules: kept } = inForce;
    const logLevel = this.choice("LOG_LEVEL", LOG_LEVELS, base.logLevel, inForce.logLevel);
    let fundingMin = this.integer("MARKET_FUNDING_MIN", between(rules.fundingMin, 1, FUNDING_AMOUNT_LIMIT, kept.fundingMin));
    let fundingMax = this.integer("MARKET_FUNDING_MAX", between(rules.fundingMax, 1, FUNDING_AMOUNT_LIMIT, kept.fundingMax));
    const minLeadMs = this.integer("MARKET_MIN_LEAD_MS", between(rules.minLeadMs, 0, MAX_MIN_LEAD_MS, kept.minLeadMs));
    if (fundingMin > fundingMax) {
      this.problems.push("MARKET_FUNDING_MIN must not be greater than MARKET_FUNDING_MAX");
      ({ fundingMin, fundingMax } = kept);
    }
    const perDay = (name: string, ofBase: number, ofInForce: number): number => this.integer(name, between(ofBase, 1, DAILY_LIMIT_MAX, ofInForce));
    const dailyLimits: DailyLimits = {
      markets: perDay("MARKETS_PER_DAY_MAX", base.dailyLimits.markets, inForce.dailyLimits.markets),
      shareLinks: perDay("SHARE_LINKS_PER_DAY_MAX", base.dailyLimits.shareLinks, inForce.dailyLimits.shareLinks),
    };
    const autoClose: AutoCloseSettings = {
      enabled: this.killSwitch("AUTO_CLOSE_ENABLED", base.autoClose.enabled),
      intervalMs: this.integer(
        "AUTO_CLOSE_INTERVAL_MS",
        between(base.autoClose.intervalMs, AUTO_CLOSE_INTERVAL_MIN_MS, AUTO_CLOSE_INTERVAL_MAX_MS, inForce.autoClose.intervalMs),
      ),
    };
    return { logLevel, marketRules: { fundingMin, fundingMax, minLeadMs }, dailyLimits, autoClose };
  }
}

/** A setting that only a local run may leave out, unless `mandatory` demands it in this run as well. */
function demand(env: Env, isLocal: boolean, name: string, hint: string, mandatory = !isLocal): string | undefined {
  const value = env.text(name);
  if (value === undefined && mandatory) {
    const note = isLocal ? "" : "; only APP_ENV=local may leave it out";
    env.problems.push(`${name} is required (${hint})${note}`);
  }
  return value;
}

function readAuth(env: Env, isLocal: boolean): AuthConfig {
  const need = (name: string, hint: string, local: string): string => demand(env, isLocal, name, hint) ?? local;
  const jwks = need("AUTH_JWKS_URL", "the JWKS URL of the identity provider", LOCAL_AUTH.jwksUrl);
  const issuer = need("AUTH_ISSUER", "the issuer (iss) of the tokens", LOCAL_AUTH.issuer);
  const audience = need("AUTH_AUDIENCE", "the audience (aud) of the tokens", LOCAL_AUTH.audience);
  return {
    jwksUrl: env.address("AUTH_JWKS_URL", ["http:", "https:"], jwks) ?? LOCAL_AUTH.jwksUrl,
    issuer,
    audience,
    rolesClaim: env.text("AUTH_ROLES_CLAIM") ?? "realm_access.roles",
    tenantClaim: env.text("AUTH_TENANT_CLAIM") ?? "organization",
    internalAudience: env.text("INTERNAL_AUTH_AUDIENCE") ?? audience,
    internalClientClaim: env.text("INTERNAL_AUTH_CLIENT_CLAIM") ?? "azp",
    tenantsClientId: env.text("INTERNAL_AUTH_TENANTS_CLIENT_ID") ?? "tenants-markets",
  };
}

/** Trading and the identity provider that signs the token for it. A deployed service always calls trading; a local one only with TRADING_URL. */
function readTrading(env: Env, isLocal: boolean): Pick<Config, "trading" | "keycloak"> {
  const web = ["http:", "https:"];
  const callsTrading = !isLocal || env.text("TRADING_URL") !== undefined;
  const tradingUrl = env.address("TRADING_URL", web, demand(env, isLocal, "TRADING_URL", "the base URL of trading's internal API"));
  const keycloakUrl = env.address("KEYCLOAK_URL", web, demand(env, isLocal, "KEYCLOAK_URL", "the base URL of the identity provider", callsTrading));
  const realm = demand(env, isLocal, "KEYCLOAK_REALM", "the realm of the identity provider", callsTrading);
  const clientSecret = demand(env, isLocal, "MARKETS_CLIENT_SECRET", "the secret of the client that asks for trading's token", callsTrading);
  const clientId = env.text("MARKETS_CLIENT_ID") ?? "markets";

  if (tradingUrl === null) return { trading: null, keycloak: null };
  const trading = { baseUrl: stripSlashes(tradingUrl) };
  if (keycloakUrl === null || realm === undefined || clientSecret === undefined) return { trading, keycloak: null };
  return { trading, keycloak: { url: stripSlashes(keycloakUrl), realm, clientId, clientSecret } };
}

function readFunding(env: Env): FundingPolicyConfig {
  const policy: FundingPolicyConfig = {
    timeoutMs: env.integer("FUNDING_TIMEOUT_MS", between(3000, 100, 60_000)),
    retries: env.integer("FUNDING_RETRIES", between(2, 0, 10)),
    circuitFailures: env.integer("FUNDING_CIRCUIT_FAILURES", between(5, 1, 100)),
    circuitHalfOpenMs: env.integer("FUNDING_CIRCUIT_HALF_OPEN_MS", between(10_000, 1000, 600_000)),
  };
  // Another instance may claim an opening once its lease has run out, so a funding call must end well inside the lease.
  const worstCase = worstFundingCallMs(policy);
  if (worstCase + FUNDING_LEASE_MARGIN_MS > OPENING_LEASE_MS) {
    env.problems.push(
      `FUNDING_TIMEOUT_MS and FUNDING_RETRIES allow a funding call of ${worstCase} ms, which with a margin of ${FUNDING_LEASE_MARGIN_MS} ms does not fit in the ${OPENING_LEASE_MS} ms lease of an opening`,
    );
  }
  return policy;
}

/** The environment with the files of SECRETS_DIR over it. A directory that cannot be read is one problem beside the others. */
function readSettings(vars: NodeJS.ProcessEnv): Env {
  try {
    return new Env(withSecretFiles(vars));
  } catch (error) {
    if (!(error instanceof SecretFilesError)) throw error;
    const env = new Env(vars);
    env.problems.push(error.message);
    return env;
  }
}

export function loadConfig(vars: NodeJS.ProcessEnv = process.env): Config {
  const env = readSettings(vars);

  const appEnv = env.text("APP_ENV") ?? "production";
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(appEnv)) env.problems.push("APP_ENV must be lowercase letters, digits and dashes");
  const isLocal = appEnv === "local";

  const { logLevel, marketRules, dailyLimits, autoClose } = env.runtime(DEFAULT_RUNTIME_SETTINGS);
  const auth = readAuth(env, isLocal);
  const { trading, keycloak } = readTrading(env, isLocal);
  const funding = readFunding(env);

  const databaseUrl = env.address("DATABASE_URL", ["postgres:", "postgresql:"], demand(env, isLocal, "DATABASE_URL", "the connection string of the PostgreSQL database"), true);
  // With a database no tenant is ever registered without the broker's TenantCreated events, and every request answers 503.
  const natsHint = isLocal ? "the address of the NATS server; with DATABASE_URL set, tenants are registered by TenantCreated events only" : "the address of the NATS server";
  const natsUrl = env.address("NATS_URL", ["nats:", "tls:"], demand(env, isLocal, "NATS_URL", natsHint, !isLocal || env.text("DATABASE_URL") !== undefined));
  const fakeFundingMode = env.choice("FAKE_FUNDING_MODE", FAKE_FUNDING_MODES, "funded");
  if (!isLocal && env.text("FAKE_FUNDING_MODE") !== undefined) env.problems.push("FAKE_FUNDING_MODE is only allowed with APP_ENV=local");

  const port = env.integer("PORT", between(8080, 1, 65535));
  const metricsPort = env.integer("METRICS_PORT", between(9464, 1, 65535));
  // Two listeners cannot share a port, and the gateway routes to the API port.
  if (metricsPort === port) env.problems.push("METRICS_PORT must differ from PORT");

  const config: Config = {
    appEnv,
    isLocal,
    port,
    metricsPort,
    version: env.text("SERVICE_VERSION") ?? "unknown",
    tracesEndpoint: env.address("OTEL_EXPORTER_OTLP_ENDPOINT", ["http:", "https:"], env.text("OTEL_EXPORTER_OTLP_ENDPOINT")),
    logLevel,
    marketRules,
    dailyLimits,
    autoClose,
    runtimeConfigFile: env.text("RUNTIME_CONFIG_FILE") ?? null,
    runtimeConfigPollMs: env.integer("RUNTIME_CONFIG_POLL_MS", between(10_000, 1000, 3_600_000)),
    auth,
    trading,
    keycloak,
    funding,
    fakeFundingMode,
    databaseUrl,
    databasePoolMax: env.integer("DATABASE_POOL_MAX", between(5, 1, 50)),
    natsUrl,
    outboxPollMs: env.integer("OUTBOX_POLL_MS", between(300, 50, 60_000)),
    streamMaxAgeDays: env.integer("STREAM_MAX_AGE_DAYS", between(DEFAULT_STREAM_MAX_AGE_DAYS, MIN_STREAM_MAX_AGE_DAYS, MAX_STREAM_MAX_AGE_DAYS)),
    openingRetryIntervalMs: env.integer("OPENING_RETRY_INTERVAL_MS", between(5000, 100, 600_000)),
    // Nobody sends traffic to a local run, so it has nothing to wait for.
    shutdownDelayMs: env.integer("SHUTDOWN_DELAY_MS", between(isLocal ? 0 : 5000, 0, MAX_SHUTDOWN_DELAY_MS)),
  };
  if (env.problems.length > 0) throw new ConfigError(env.problems);
  return config;
}

/** The runtime keys that the environment sets. */
export function runtimeKeysInEnv(vars: NodeJS.ProcessEnv): RuntimeKey[] {
  const env = new Env(vars);
  return RUNTIME_KEYS.filter((key) => env.text(key) !== undefined);
}

export interface RuntimeFileResult {
  settings: RuntimeSettings;
  /** What was ignored and why, for the log. Never contains a value. */
  problems: string[];
  /** A value that is no "true" or "false" switched the automatic close off, which nobody may have meant. */
  autoCloseFailedClosed: boolean;
}

const isRuntimeKey = (name: string): name is RuntimeKey => (RUNTIME_KEYS as readonly string[]).includes(name);

/** KEY=value lines; blank ones and comments are skipped, and the last line of a repeated key counts. */
function readRuntimeLines(content: string, problems: string[]): Map<RuntimeKey, string> {
  const values = new Map<RuntimeKey, string>();
  for (const [index, raw] of content.split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const [, name = "", value = ""] = /^([^=]*)=(.*)$/.exec(line) ?? [];
    const key = name.trim();
    if (isRuntimeKey(key)) values.set(key, value.trim());
    else problems.push(`Line ${index + 1} does not set a runtime key (${RUNTIME_KEYS.join(", ")})`);
  }
  return values;
}

/**
 * The settings that the content of the runtime file gives. A key that is missing has its `startup` value, so deleting
 * a line undoes it. A bad or empty value keeps the one of `inForce`, and a key in `envKeys` keeps the environment's.
 * Never throws.
 */
export function parseRuntimeFile(content: string, startup: RuntimeSettings, envKeys: readonly string[], inForce: RuntimeSettings): RuntimeFileResult {
  const problems: string[] = [];
  const values = readRuntimeLines(content, problems);
  const empty = new Set<RuntimeKey>();
  for (const [key, value] of values) {
    if (envKeys.includes(key)) {
      problems.push(`${key} is set in the environment, which wins over the file`);
      values.delete(key);
    } else if (value === "" && key !== "AUTO_CLOSE_ENABLED") {
      problems.push(`${key} is empty; delete the line to go back to the startup value`);
      empty.add(key);
    }
  }

  const source = (key: RuntimeKey): RuntimeSettings => (empty.has(key) ? inForce : startup);
  const base: RuntimeSettings = {
    logLevel: source("LOG_LEVEL").logLevel,
    marketRules: {
      fundingMin: source("MARKET_FUNDING_MIN").marketRules.fundingMin,
      fundingMax: source("MARKET_FUNDING_MAX").marketRules.fundingMax,
      minLeadMs: source("MARKET_MIN_LEAD_MS").marketRules.minLeadMs,
    },
    dailyLimits: {
      markets: source("MARKETS_PER_DAY_MAX").dailyLimits.markets,
      shareLinks: source("SHARE_LINKS_PER_DAY_MAX").dailyLimits.shareLinks,
    },
    autoClose: { enabled: startup.autoClose.enabled, intervalMs: source("AUTO_CLOSE_INTERVAL_MS").autoClose.intervalMs },
  };
  const env = new Env(Object.fromEntries(values));
  const settings = env.runtime(base, inForce);
  const written = values.get("AUTO_CLOSE_ENABLED");
  const autoCloseFailedClosed = written !== undefined && written !== "true" && written !== "false";
  return { settings, problems: [...problems, ...env.problems], autoCloseFailedClosed };
}
