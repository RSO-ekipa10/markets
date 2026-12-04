import { describe, expect, it } from "vitest";
import { ConfigError, DEFAULT_RUNTIME_SETTINGS, MAX_SHUTDOWN_DELAY_MS, loadConfig, runtimeSettingsOf } from "../src/config.js";

const production = {
  AUTH_JWKS_URL: "http://keycloak:8080/realms/chance/protocol/openid-connect/certs",
  AUTH_ISSUER: "http://keycloak:8080/realms/chance",
  AUTH_AUDIENCE: "chance",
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
      logLevel: "info",
      marketRules: { fundingMin: 100, fundingMax: 100_000, minLeadMs: 300_000 },
      auth: {
        jwksUrl: production.AUTH_JWKS_URL,
        issuer: production.AUTH_ISSUER,
        audience: "chance",
        rolesClaim: "realm_access.roles",
        tenantClaim: "organization",
      },
      fakeFundingMode: "funded",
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
        LOG_LEVEL: "debug",
        MARKET_FUNDING_MIN: "10",
        MARKET_FUNDING_MAX: "500",
        MARKET_MIN_LEAD_MS: "0",
        SHUTDOWN_DELAY_MS: "0",
        AUTH_ROLES_CLAIM: "roles",
        AUTH_TENANT_CLAIM: "tenant",
        OUTBOX_POLL_MS: "1000",
        STREAM_MAX_AGE_DAYS: "7",
        OPENING_RETRY_INTERVAL_MS: "250",
      }),
    ).toMatchObject({
      port: 9090,
      logLevel: "debug",
      marketRules: { fundingMin: 10, fundingMax: 500, minLeadMs: 0 },
      shutdownDelayMs: 0,
      auth: { rolesClaim: "roles", tenantClaim: "tenant" },
      outboxPollMs: 1000,
      streamMaxAgeDays: 7,
      openingRetryIntervalMs: 250,
    });
  });

  it("requires the token settings outside local mode and names each missing one", () => {
    const problems = problemsOf({});
    expect(problems).toHaveLength(3);
    for (const name of ["AUTH_JWKS_URL", "AUTH_ISSUER", "AUTH_AUDIENCE"]) {
      expect(problems.some((problem) => problem.startsWith(`${name} is required`)), name).toBe(true);
    }
  });

  it("treats an empty value as missing, as the production chart leaves AUTH_ISSUER", () => {
    expect(problemsOf({ ...production, AUTH_ISSUER: "" })).toEqual([expect.stringContaining("AUTH_ISSUER is required")]);
  });

  it("lets APP_ENV=local run with the local token settings and no drain delay", () => {
    expect(loadConfig({ APP_ENV: "local", FAKE_FUNDING_MODE: "insufficient" })).toMatchObject({
      isLocal: true,
      shutdownDelayMs: 0,
      fakeFundingMode: "insufficient",
      auth: {
        jwksUrl: "http://localhost:8081/realms/chance/protocol/openid-connect/certs",
        issuer: "http://localhost:8081/realms/chance",
        audience: "chance",
      },
    });
  });

  it("accepts a JWKS URL over http or https only, without a login in it", () => {
    expect(loadConfig({ ...production, AUTH_JWKS_URL: "https://id.example.test/certs" }).auth.jwksUrl).toBe("https://id.example.test/certs");
    const withLogin = "https://user:secret@id.example.test/certs"; // hooks:allow a refused value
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
      SHUTDOWN_DELAY_MS: String(MAX_SHUTDOWN_DELAY_MS + 1),
      FAKE_FUNDING_MODE: "sometimes",
    });
    expect(problems).toHaveLength(8);
    expect(problems.join("\n")).not.toMatch(/Prod!/);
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

  it("refuses a minimum funding above the maximum", () => {
    expect(problemsOf({ ...production, MARKET_FUNDING_MIN: "5000", MARKET_FUNDING_MAX: "1000" })).toEqual([
      "MARKET_FUNDING_MIN must not be greater than MARKET_FUNDING_MAX",
    ]);
  });
});

describe("runtimeSettingsOf", () => {
  it("takes the startup values as a copy of the configuration's", () => {
    const config = loadConfig({ ...production, LOG_LEVEL: "warn", MARKET_FUNDING_MAX: "50000" });
    const settings = runtimeSettingsOf(config);

    expect(settings).toEqual({ logLevel: "warn", marketRules: { ...DEFAULT_RUNTIME_SETTINGS.marketRules, fundingMax: 50_000 } });
    settings.marketRules.fundingMax = 1;
    expect(config.marketRules.fundingMax).toBe(50_000);
  });
});
