import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ConfigError,
  DEFAULT_RUNTIME_SETTINGS,
  FUNDING_LEASE_MARGIN_MS,
  FUNDING_RETRY_MAX_DELAY_MS,
  MAX_SHUTDOWN_DELAY_MS,
  keycloakTokenUrl,
  loadConfig,
  parseRuntimeFile,
  runtimeKeysInEnv,
  runtimeSettingsOf,
  TOKEN_REQUEST_TIMEOUT_MS,
  worstFundingCallMs,
} from "../src/config.js";
import type { RuntimeSettings } from "../src/config.js";
import { OPENING_LEASE_MS } from "../src/usecases/support.js";

const CLIENT_SECRET = "client-secret-7d41";
const DB_LOGIN_PART = "db-part-93bd";
const DATABASE_URL = "postgres://markets:" + DB_LOGIN_PART + "@postgres:5432/markets";
const production = {
  AUTH_JWKS_URL: "http://keycloak:8080/realms/chance/protocol/openid-connect/certs",
  AUTH_ISSUER: "http://keycloak:8080/realms/chance",
  AUTH_AUDIENCE: "chance",
  TRADING_URL: "http://trading:8081",
  KEYCLOAK_URL: "http://keycloak:8080",
  KEYCLOAK_REALM: "chance",
  MARKETS_CLIENT_SECRET: CLIENT_SECRET,
  DATABASE_URL,
  NATS_URL: "nats://nats:4222",
};

function problemsOf(env: NodeJS.ProcessEnv): string[] {
  try {
    loadConfig(env);
    return [];
  } catch (error) {
    if (error instanceof ConfigError) return [...error.problems];
    throw error;
  }
}

describe("loadConfig", () => {
  it("reads a complete production configuration and applies the defaults", () => {
    expect(loadConfig(production)).toEqual({
      appEnv: "production",
      isLocal: false,
      port: 8080,
      metricsPort: 9464,
      version: "unknown",
      tracesEndpoint: null,
      logLevel: "info",
      marketRules: { fundingMin: 100, fundingMax: 100_000, minLeadMs: 300_000 },
      dailyLimits: { markets: 50, shareLinks: 50 },
      autoClose: { enabled: true, intervalMs: 15_000 },
      runtimeConfigFile: null,
      runtimeConfigPollMs: 10_000,
      auth: {
        jwksUrl: production.AUTH_JWKS_URL,
        issuer: production.AUTH_ISSUER,
        audience: "chance",
        rolesClaim: "realm_access.roles",
        tenantClaim: "organization",
        internalAudience: "chance",
        internalClientClaim: "azp",
        tenantsClientId: "tenants-markets",
      },
      trading: { baseUrl: "http://trading:8081" },
      keycloak: { url: "http://keycloak:8080", realm: "chance", clientId: "markets", clientSecret: CLIENT_SECRET },
      funding: { timeoutMs: 3000, retries: 2, circuitFailures: 5, circuitHalfOpenMs: 10_000 },
      fakeFundingMode: "funded",
      databaseUrl: DATABASE_URL,
      databasePoolMax: 5,
      natsUrl: "nats://nats:4222",
      outboxPollMs: 300,
      streamMaxAgeDays: 30,
      openingRetryIntervalMs: 5000,
      shutdownDelayMs: 5000,
    });
  });

  it("reads every parameter from the environment", () => {
    expect(
      loadConfig({
        ...production,
        PORT: "9090",
        METRICS_PORT: "9100",
        LOG_LEVEL: "debug",
        MARKET_FUNDING_MIN: "10",
        MARKET_FUNDING_MAX: "500",
        MARKET_MIN_LEAD_MS: "0",
        MARKETS_PER_DAY_MAX: "1000000",
        SHARE_LINKS_PER_DAY_MAX: "7",
        AUTO_CLOSE_ENABLED: "false",
        AUTO_CLOSE_INTERVAL_MS: "1000",
        RUNTIME_CONFIG_FILE: "/etc/markets/runtime/runtime.env",
        RUNTIME_CONFIG_POLL_MS: "2000",
        SHUTDOWN_DELAY_MS: "0",
        DATABASE_POOL_MAX: "12",
        AUTH_ROLES_CLAIM: "roles",
        AUTH_TENANT_CLAIM: "tenant",
        INTERNAL_AUTH_AUDIENCE: "chance-internal",
        INTERNAL_AUTH_CLIENT_CLAIM: "client_id",
        INTERNAL_AUTH_TENANTS_CLIENT_ID: "tenants-test",
        OUTBOX_POLL_MS: "1000",
        STREAM_MAX_AGE_DAYS: "7",
        OPENING_RETRY_INTERVAL_MS: "250",
        MARKETS_CLIENT_ID: "markets-test",
        FUNDING_TIMEOUT_MS: "1500",
        FUNDING_RETRIES: "4",
        FUNDING_CIRCUIT_FAILURES: "3",
        FUNDING_CIRCUIT_HALF_OPEN_MS: "2000",
      }),
    ).toMatchObject({
      port: 9090,
      metricsPort: 9100,
      logLevel: "debug",
      marketRules: { fundingMin: 10, fundingMax: 500, minLeadMs: 0 },
      dailyLimits: { markets: 1_000_000, shareLinks: 7 },
      autoClose: { enabled: false, intervalMs: 1000 },
      runtimeConfigFile: "/etc/markets/runtime/runtime.env",
      runtimeConfigPollMs: 2000,
      shutdownDelayMs: 0,
      databasePoolMax: 12,
      auth: { rolesClaim: "roles", tenantClaim: "tenant", internalAudience: "chance-internal", internalClientClaim: "client_id", tenantsClientId: "tenants-test" },
      outboxPollMs: 1000,
      streamMaxAgeDays: 7,
      openingRetryIntervalMs: 250,
      keycloak: { clientId: "markets-test" },
      funding: { timeoutMs: 1500, retries: 4, circuitFailures: 3, circuitHalfOpenMs: 2000 },
    });
  });

  it("keeps the metrics port apart from the API port, whichever of the two was moved", () => {
    const clash = ["METRICS_PORT must differ from PORT"];
    expect(problemsOf({ ...production, METRICS_PORT: "8080" })).toEqual(clash);
    expect(problemsOf({ ...production, PORT: "9464" })).toEqual(clash);
    expect(problemsOf({ ...production, METRICS_PORT: "0" })).toEqual(["METRICS_PORT must be an integer from 1 to 65535"]);
    expect(loadConfig({ ...production, PORT: "9464", METRICS_PORT: "8080" })).toMatchObject({ port: 9464, metricsPort: 8080 });
  });

  it("sends traces nowhere unless it is told where, takes an http or https URL without a login only, and knows its version", () => {
    expect(loadConfig({ ...production, OTEL_EXPORTER_OTLP_ENDPOINT: "" }).tracesEndpoint).toBeNull();
    expect(loadConfig({ ...production, OTEL_EXPORTER_OTLP_ENDPOINT: "http://tempo:4318", SERVICE_VERSION: "c0ffee" })).toMatchObject({ tracesEndpoint: "http://tempo:4318", version: "c0ffee" });
    for (const bad of ["tempo:4318", "grpc://tempo:4317", "http://user:password@tempo:4318"]) {
      expect(problemsOf({ ...production, OTEL_EXPORTER_OTLP_ENDPOINT: bad }), bad).toEqual([
        "OTEL_EXPORTER_OTLP_ENDPOINT must be a URL starting with http:// or https://, without a user name or password",
      ]);
    }
  });

  it("takes the addresses of trading and the identity provider without a trailing slash, and builds the token endpoint of the realm", () => {
    const config = loadConfig({ ...production, TRADING_URL: "http://trading:8081//", KEYCLOAK_URL: "https://id.example.test/auth/", KEYCLOAK_REALM: "my realm" });
    expect(config.trading).toEqual({ baseUrl: "http://trading:8081" });
    expect(config.keycloak?.url).toBe("https://id.example.test/auth");
    expect(keycloakTokenUrl(config.keycloak!)).toBe("https://id.example.test/auth/realms/my%20realm/protocol/openid-connect/token");
  });

  it("requires every external system outside local mode and names each missing setting", () => {
    const problems = problemsOf({});
    expect(problems).toHaveLength(9);
    for (const name of ["AUTH_JWKS_URL", "AUTH_ISSUER", "AUTH_AUDIENCE", "TRADING_URL", "KEYCLOAK_URL", "KEYCLOAK_REALM", "MARKETS_CLIENT_SECRET", "DATABASE_URL", "NATS_URL"]) {
      expect(problems.some((problem) => problem.startsWith(`${name} is required`)), name).toBe(true);
    }
  });

  it("refuses DATABASE_URL without NATS_URL in a local run", () => {
    expect(problemsOf({ APP_ENV: "local", DATABASE_URL })).toEqual([expect.stringMatching(/^NATS_URL is required \(.*DATABASE_URL/)]);
    expect(problemsOf({ APP_ENV: "local", DATABASE_URL, NATS_URL: "" })).toHaveLength(1);
    expect(loadConfig({ APP_ENV: "local", DATABASE_URL, NATS_URL: "nats://localhost:4222" }).natsUrl).toBe("nats://localhost:4222");
    expect(loadConfig({ APP_ENV: "local", NATS_URL: "nats://localhost:4222" }).databaseUrl).toBeNull();
    expect(loadConfig({ APP_ENV: "local" }).natsUrl).toBeNull();
  });

  it("treats an empty value as missing, as the production chart leaves AUTH_ISSUER", () => {
    expect(problemsOf({ ...production, AUTH_ISSUER: "" })).toEqual([expect.stringContaining("AUTH_ISSUER is required")]);
  });

  it("lets APP_ENV=local run with the local token settings, the fake funding client, no database and no drain delay", () => {
    expect(loadConfig({ APP_ENV: "local", FAKE_FUNDING_MODE: "insufficient" })).toMatchObject({
      isLocal: true,
      shutdownDelayMs: 0,
      trading: null,
      keycloak: null,
      databaseUrl: null,
      natsUrl: null,
      fakeFundingMode: "insufficient",
      auth: {
        jwksUrl: "http://localhost:8081/realms/chance/protocol/openid-connect/certs",
        issuer: "http://localhost:8081/realms/chance",
        audience: "chance",
      },
    });
  });

  it("needs the token settings whenever trading is called, also in local mode", () => {
    const problems = problemsOf({ APP_ENV: "local", TRADING_URL: "http://localhost:8082" });
    expect(problems).toHaveLength(3);
    for (const name of ["KEYCLOAK_URL", "KEYCLOAK_REALM", "MARKETS_CLIENT_SECRET"]) {
      expect(problems.some((problem) => problem.startsWith(`${name} is required`)), name).toBe(true);
    }
    expect(problems.join("\n")).not.toContain("only APP_ENV=local may leave it out");

    const config = loadConfig({ APP_ENV: "local", TRADING_URL: "http://localhost:8082", KEYCLOAK_URL: "http://localhost:8081", KEYCLOAK_REALM: "chance", MARKETS_CLIENT_SECRET: CLIENT_SECRET });
    expect(config.trading).toEqual({ baseUrl: "http://localhost:8082" });
    expect(config.keycloak).toEqual({ url: "http://localhost:8081", realm: "chance", clientId: "markets", clientSecret: CLIENT_SECRET });
  });

  it("counts the longest funding call: every attempt waits for its token and times out, and every wait is the longest", () => {
    expect(worstFundingCallMs({ timeoutMs: 3000, retries: 2 })).toBe(3 * (TOKEN_REQUEST_TIMEOUT_MS + 3000) + 2 * FUNDING_RETRY_MAX_DELAY_MS);
    expect(worstFundingCallMs({ timeoutMs: 3000, retries: 0 })).toBe(TOKEN_REQUEST_TIMEOUT_MS + 3000);
  });

  it("refuses a funding policy whose longest call does not fit in the lease of an opening, with a margin", () => {
    // 3 attempts of 14000 ms, each after a token request of 3000 ms, and 2 waits of 2000 ms leave exactly the margin of the lease.
    expect(worstFundingCallMs({ timeoutMs: 14_000, retries: 2 }) + FUNDING_LEASE_MARGIN_MS).toBe(OPENING_LEASE_MS);
    expect(loadConfig({ ...production, FUNDING_TIMEOUT_MS: "14000" }).funding.timeoutMs).toBe(14_000);

    const tooLong = problemsOf({ ...production, FUNDING_TIMEOUT_MS: "14001" });
    expect(tooLong).toEqual([expect.stringContaining("does not fit in the 60000 ms lease")]);
    expect(problemsOf({ ...production, FUNDING_RETRIES: "10", FUNDING_TIMEOUT_MS: "5000" })).toEqual([expect.stringContaining("FUNDING_TIMEOUT_MS and FUNDING_RETRIES")]);
  });

  it("accepts a JWKS URL over http or https only, without a login in it", () => {
    expect(loadConfig({ ...production, AUTH_JWKS_URL: "https://id.example.test/certs" }).auth.jwksUrl).toBe("https://id.example.test/certs");
    const withLogin = "https://user:" + "secret" + "@id.example.test/certs";
    for (const bad of ["ftp://id.example.test/certs", "not a url", withLogin]) {
      const problems = problemsOf({ ...production, AUTH_JWKS_URL: bad });
      expect(problems, bad).toEqual([expect.stringContaining("AUTH_JWKS_URL must be a URL")]);
      expect(problems.join("\n")).not.toContain("secret");
    }
  });

  it("refuses bad values, and never repeats them", () => {
    const problems = problemsOf({
      ...production,
      APP_ENV: "Prod!",
      PORT: "0",
      LOG_LEVEL: "loud",
      MARKET_FUNDING_MIN: "0",
      MARKET_MIN_LEAD_MS: "604800001",
      MARKETS_PER_DAY_MAX: "0",
      SHARE_LINKS_PER_DAY_MAX: "1000001",
      SHUTDOWN_DELAY_MS: String(MAX_SHUTDOWN_DELAY_MS + 1),
      FAKE_FUNDING_MODE: "sometimes",
      TRADING_URL: "ftp://trading.example.test",
      FUNDING_RETRIES: "11",
      FUNDING_TIMEOUT_MS: "50",
      DATABASE_URL: "mysql://db",
      NATS_URL: "http://nats:4222",
    });
    expect(problems).toHaveLength(15);
    expect(problems.join("\n")).not.toMatch(/Prod!|mysql/);
  });

  it("takes a database URL with its login, and refuses one that is not PostgreSQL's without repeating it", () => {
    expect(loadConfig({ ...production, DATABASE_URL: "postgresql://u:" + DB_LOGIN_PART + "@db/markets?sslmode=require" }).databaseUrl).toContain("sslmode=require");
    for (const bad of ["not a url", "http://db:5432/markets", "mysql://u:" + DB_LOGIN_PART + "@db/markets"]) {
      const problems = problemsOf({ ...production, DATABASE_URL: bad });
      expect(problems, bad).toEqual([expect.stringContaining("DATABASE_URL must be a URL starting with postgres:// or postgresql://")]);
      expect(problems.join(", ")).not.toContain(DB_LOGIN_PART);
    }
  });

  it("takes a NATS address over nats or tls, without a login, and names the setting when it is anything else", () => {
    expect(loadConfig({ ...production, NATS_URL: "tls://nats.example.test:4222" }).natsUrl).toBe("tls://nats.example.test:4222");
    for (const bad of ["not a url", "http://nats:4222", "nats://user:" + DB_LOGIN_PART + "@nats:4222"]) {
      const problems = problemsOf({ ...production, NATS_URL: bad });
      expect(problems, bad).toEqual(["NATS_URL must be a URL starting with nats:// or tls://, without a user name or password"]);
    }
  });

  it("limits the pool to 1 to 50 connections", () => {
    expect(loadConfig({ ...production, DATABASE_POOL_MAX: "50" }).databasePoolMax).toBe(50);
    for (const bad of ["0", "51", "many"]) {
      expect(problemsOf({ ...production, DATABASE_POOL_MAX: bad }), bad).toEqual(["DATABASE_POOL_MAX must be an integer from 1 to 50"]);
    }
  });

  it("never prints a secret, whether it is set, missing or next to bad values", () => {
    const withLogin = "http://user:" + CLIENT_SECRET + "@trading:8081";
    const attempts: NodeJS.ProcessEnv[] = [
      { ...production, PORT: "0", LOG_LEVEL: "loud", KEYCLOAK_URL: "not a url", FUNDING_RETRIES: "-1" },
      { ...production, TRADING_URL: withLogin, KEYCLOAK_URL: `https://client:${CLIENT_SECRET}@id.example.test` },
      { ...production, AUTH_ISSUER: "", KEYCLOAK_REALM: "", FUNDING_TIMEOUT_MS: "60001" },
      { ...production, DATABASE_URL: "mysql://markets:" + DB_LOGIN_PART + "@postgres/markets" },
    ];
    for (const env of attempts) {
      let error: unknown;
      try {
        loadConfig(env);
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(ConfigError);
      const printed = [(error as ConfigError).message, ...(error as ConfigError).problems, JSON.stringify(error)].join("\n");
      expect(printed).not.toContain(CLIENT_SECRET);
      expect(printed).not.toContain(DB_LOGIN_PART);
      expect(printed).not.toContain("MARKETS_CLIENT_SECRET=");
    }
  });

  it("reads STREAM_MAX_AGE_DAYS as 1 to 365 days and refuses the rest", () => {
    expect(loadConfig({ ...production, STREAM_MAX_AGE_DAYS: "1" }).streamMaxAgeDays).toBe(1);
    expect(loadConfig({ ...production, STREAM_MAX_AGE_DAYS: "365" }).streamMaxAgeDays).toBe(365);
    for (const bad of ["0", "366", "1.5", "week"]) {
      expect(problemsOf({ ...production, STREAM_MAX_AGE_DAYS: bad }), bad).toEqual(["STREAM_MAX_AGE_DAYS must be an integer from 1 to 365"]);
    }
  });

  it("allows FAKE_FUNDING_MODE only with APP_ENV=local, and names it without repeating the value", () => {
    expect(loadConfig({ APP_ENV: "local", FAKE_FUNDING_MODE: "unknown" }).fakeFundingMode).toBe("unknown");
    const problems = problemsOf({ ...production, FAKE_FUNDING_MODE: "unknown" });
    expect(problems).toEqual(["FAKE_FUNDING_MODE is only allowed with APP_ENV=local"]);
  });

  it("refuses to start with a kill switch that is neither true nor false, an empty one too, or an interval out of bounds", () => {
    for (const value of ["flase", "", "1"]) {
      expect(problemsOf({ ...production, AUTO_CLOSE_ENABLED: value }), value).toEqual(["AUTO_CLOSE_ENABLED must be true or false; anything else switches it off"]);
    }
    for (const value of ["999", "3600001"]) {
      expect(problemsOf({ ...production, AUTO_CLOSE_INTERVAL_MS: value }), value).toEqual(["AUTO_CLOSE_INTERVAL_MS must be an integer from 1000 to 3600000"]);
    }
  });

  it("refuses a minimum funding above the maximum", () => {
    expect(problemsOf({ ...production, MARKET_FUNDING_MIN: "5000", MARKET_FUNDING_MAX: "1000" })).toEqual([
      "MARKET_FUNDING_MIN must not be greater than MARKET_FUNDING_MAX",
    ]);
  });
});

describe("SECRETS_DIR", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "markets-secrets-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("gives the secrets of its files; the other settings come from the environment", () => {
    const { DATABASE_URL: url, MARKETS_CLIENT_SECRET: secret, ...others } = production;
    writeFileSync(join(dir, "DATABASE_URL"), `${url}\n`);
    writeFileSync(join(dir, "MARKETS_CLIENT_SECRET"), secret);

    expect(loadConfig({ ...others, SECRETS_DIR: dir })).toEqual(loadConfig(production));
  });

  it("a file in SECRETS_DIR wins over the environment", () => {
    writeFileSync(join(dir, "MARKETS_CLIENT_SECRET"), "rotated");

    expect(loadConfig({ ...production, SECRETS_DIR: dir }).keycloak?.clientSecret).toBe("rotated");
  });

  it("without SECRETS_DIR the environment is read as before", () => {
    writeFileSync(join(dir, "MARKETS_CLIENT_SECRET"), "rotated");

    expect(loadConfig(production).keycloak?.clientSecret).toBe(CLIENT_SECRET);
  });

  it("is one more problem when it is not there, beside all the others", () => {
    const missing = join(dir, "missing");
    expect(problemsOf({ ...production, SECRETS_DIR: missing, PORT: "0" })).toEqual([
      `SECRETS_DIR: the directory ${missing} cannot be read (ENOENT)`,
      "PORT must be an integer from 1 to 65535",
    ]);
  });

  it("does not show the value of a file that is no valid setting", () => {
    writeFileSync(join(dir, "DATABASE_URL"), `mysql://markets:${DB_LOGIN_PART}@db/markets`);

    const problems = problemsOf({ ...production, SECRETS_DIR: dir });
    expect(problems).toEqual([expect.stringContaining("DATABASE_URL must be a URL")]);
    expect(problems.join()).not.toContain(DB_LOGIN_PART);
  });

  it("names what is missing when the directory is empty", () => {
    const { DATABASE_URL: _url, ...withoutDatabase } = production;
    expect(problemsOf({ ...withoutDatabase, SECRETS_DIR: dir })).toEqual([expect.stringContaining("DATABASE_URL is required")]);
  });
});

describe("runtimeSettingsOf", () => {
  it("takes the startup values as a copy of the configuration's", () => {
    const config = loadConfig({ ...production, LOG_LEVEL: "warn", MARKET_FUNDING_MAX: "50000" });
    const settings = runtimeSettingsOf(config);

    expect(settings).toEqual({ ...DEFAULT_RUNTIME_SETTINGS, logLevel: "warn", marketRules: { ...DEFAULT_RUNTIME_SETTINGS.marketRules, fundingMax: 50_000 } });
    settings.marketRules.fundingMax = 1;
    settings.dailyLimits.markets = 1;
    settings.autoClose.enabled = false;
    expect(config.dailyLimits.markets).toBe(50);
    expect(config.autoClose.enabled).toBe(true);
    expect(config.marketRules.fundingMax).toBe(50_000);
  });
});

describe("runtimeKeysInEnv", () => {
  it("names the runtime keys that have a value, and no other setting", () => {
    expect(runtimeKeysInEnv({ PORT: "9090", LOG_LEVEL: "warn", MARKET_FUNDING_MIN: " ", MARKET_MIN_LEAD_MS: "0" })).toEqual(["LOG_LEVEL", "MARKET_MIN_LEAD_MS"]);
  });
});

describe("parseRuntimeFile", () => {
  const startup = DEFAULT_RUNTIME_SETTINGS;
  const autoClose = { enabled: true, intervalMs: 60_000 };
  const running: RuntimeSettings = { logLevel: "debug", marketRules: { fundingMin: 500, fundingMax: 2000, minLeadMs: 60_000 }, dailyLimits: { markets: 70, shareLinks: 80 }, autoClose };
  const parse = (lines: string[], envKeys: string[] = []) => parseRuntimeFile(lines.join("\n"), startup, envKeys, running);

  it("takes the keys from KEY=value lines and skips blank lines and comments", () => {
    const content = "# limits\r\n\r\nLOG_LEVEL = warn\r\nMARKET_FUNDING_MIN=5\r\nMARKET_FUNDING_MAX=50\r\n  MARKET_MIN_LEAD_MS=0  \r\n";
    expect(parseRuntimeFile(content, startup, [], running)).toEqual({
      settings: { logLevel: "warn", marketRules: { fundingMin: 5, fundingMax: 50, minLeadMs: 0 }, dailyLimits: startup.dailyLimits, autoClose: startup.autoClose },
      problems: [],
      autoCloseFailedClosed: false,
    });
  });

  it("gives a key that is not in the file its startup value, whatever is in force", () => {
    expect(parse(["LOG_LEVEL=error"]).settings).toEqual({ ...startup, logLevel: "error" });
    expect(parse([]).settings).toEqual(startup);
  });

  it("keeps the value in force for a bad one, applies the others and does not repeat the value", () => {
    const { settings, problems } = parse(["LOG_LEVEL=loud", "MARKET_FUNDING_MIN=0", "MARKET_FUNDING_MAX=9000", "MARKET_MIN_LEAD_MS=soon"]);
    expect(settings).toEqual({ logLevel: "debug", marketRules: { fundingMin: 500, fundingMax: 9000, minLeadMs: 60_000 }, dailyLimits: startup.dailyLimits, autoClose: startup.autoClose });
    expect(problems).toHaveLength(3);
    expect(problems.join("\n")).not.toMatch(/loud|soon/);
  });

  it("keeps the value in force for an empty one", () => {
    const { settings, problems } = parse(["MARKET_FUNDING_MAX=", "LOG_LEVEL="]);
    expect(settings).toEqual({ logLevel: "debug", marketRules: { ...startup.marketRules, fundingMax: 2000 }, dailyLimits: startup.dailyLimits, autoClose: startup.autoClose });
    expect(problems).toEqual([expect.stringMatching(/^MARKET_FUNDING_MAX is empty/), expect.stringMatching(/^LOG_LEVEL is empty/)]);
  });

  it("takes the daily limits, and keeps the one in force for a bad or an empty one", () => {
    expect(parse(["MARKETS_PER_DAY_MAX=1000", "SHARE_LINKS_PER_DAY_MAX=2000"]).settings.dailyLimits).toEqual({ markets: 1000, shareLinks: 2000 });
    const { settings, problems } = parse(["MARKETS_PER_DAY_MAX=0", "SHARE_LINKS_PER_DAY_MAX="]);
    expect(settings.dailyLimits).toEqual({ markets: 70, shareLinks: 80 });
    expect(problems).toHaveLength(2);
  });

  it("keeps both funding bounds in force when the minimum would be above the maximum", () => {
    // Alone in the file, the minimum meets the startup maximum of 100000.
    for (const lines of [["MARKET_FUNDING_MIN=300", "MARKET_FUNDING_MAX=200"], ["MARKET_FUNDING_MIN=100001"]]) {
      const { settings, problems } = parse([...lines, "MARKET_MIN_LEAD_MS=1000"]);
      expect(settings.marketRules).toEqual({ fundingMin: 500, fundingMax: 2000, minLeadMs: 1000 });
      expect(problems).toEqual(["MARKET_FUNDING_MIN must not be greater than MARKET_FUNDING_MAX"]);
    }
  });

  it("leaves a key that the environment sets alone, also when the file's value is empty or bad", () => {
    for (const value of ["7", "", "many"]) {
      const { settings, problems } = parse([`MARKET_FUNDING_MIN=${value}`], ["MARKET_FUNDING_MIN"]);
      expect(settings.marketRules.fundingMin, value).toBe(startup.marketRules.fundingMin);
      expect(problems).toEqual(["MARKET_FUNDING_MIN is set in the environment, which wins over the file"]);
    }
  });

  it("switches the automatic close by true and false, and off by anything else, whatever was in force", () => {
    expect(parse(["AUTO_CLOSE_ENABLED=false"])).toMatchObject({ settings: { autoClose: { enabled: false } }, problems: [], autoCloseFailedClosed: false });
    expect(parse(["AUTO_CLOSE_ENABLED=true"]).settings.autoClose.enabled).toBe(true);
    for (const value of ["flase", "TRUE", "0", ""]) {
      const result = parse([`AUTO_CLOSE_ENABLED=${value}`]);
      expect(result.settings.autoClose.enabled, value).toBe(false);
      expect(result.autoCloseFailedClosed, value).toBe(true);
      expect(result.problems, value).toEqual(["AUTO_CLOSE_ENABLED must be true or false; anything else switches it off"]);
    }
  });

  it("keeps the interval in force for a bad one", () => {
    expect(parse(["AUTO_CLOSE_INTERVAL_MS=2000"]).settings.autoClose.intervalMs).toBe(2000);
    expect(parse(["AUTO_CLOSE_INTERVAL_MS=5"]).settings.autoClose.intervalMs).toBe(60_000);
  });

  it("uses the last line of a repeated key", () => {
    expect(parse(["LOG_LEVEL=error", "LOG_LEVEL=warn"])).toEqual({ settings: { ...startup, logLevel: "warn" }, problems: [], autoCloseFailedClosed: false });
    expect(parse(["LOG_LEVEL=error", "LOG_LEVEL="]).settings.logLevel).toBe("debug");
  });

  it("reports other settings and lines without a key by their number, not their text", () => {
    const { settings, problems } = parse(["PORT=9090", "LOG_LEVEL=warn", "hunter2", "=5"]);
    expect(settings).toEqual({ ...startup, logLevel: "warn" });
    expect(problems.map((problem) => problem.slice(0, 6))).toEqual(["Line 1", "Line 3", "Line 4"]);
    expect(problems.join("\n")).not.toMatch(/9090|hunter2/);
  });
});
