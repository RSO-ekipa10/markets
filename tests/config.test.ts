import { describe, expect, it } from "vitest";
import { ConfigError, MAX_SHUTDOWN_DELAY_MS, loadConfig } from "../src/config.js";

const production = {};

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
      shutdownDelayMs: 5000,
    });
  });

  it("reads every parameter from the environment", () => {
    expect(loadConfig({ PORT: "9090", LOG_LEVEL: "debug", SHUTDOWN_DELAY_MS: "0" })).toMatchObject({
      port: 9090,
      logLevel: "debug",
      shutdownDelayMs: 0,
    });
  });

  it("lets APP_ENV=local run", () => {
    expect(loadConfig({ APP_ENV: "local" })).toMatchObject({ isLocal: true, shutdownDelayMs: 0 });
  });

  it("refuses bad values, and never repeats them", () => {
    const problems = problemsOf({
      APP_ENV: "Prod!",
      PORT: "0",
      LOG_LEVEL: "loud",
      SHUTDOWN_DELAY_MS: String(MAX_SHUTDOWN_DELAY_MS + 1),
    });
    expect(problems).toHaveLength(4);
    expect(problems.join("\n")).not.toMatch(/Prod!/);
  });
});
