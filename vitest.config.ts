import { defineConfig } from "vitest/config";

// Offline unit tests: no containers, no network. They run one file at a time, which keeps a laptop quiet.
export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    exclude: ["tests/integration/**", "node_modules/**"],
    fileParallelism: false,
    maxWorkers: 1,
    outputFile: { junit: "reports/junit.xml" },
    reporters: ["default", "junit"],
    coverage: {
      provider: "v8",
      reportsDirectory: "coverage",
      reporter: ["text", "lcov", "json-summary"],
      include: ["src/**/*.ts"],
      // Code that talks to PostgreSQL and NATS is exercised by the integration tests instead.
      exclude: ["src/main.ts", "src/usecases/ports.ts", "src/adapters/postgres/**", "src/adapters/nats/**"],
      thresholds: { statements: 80, functions: 80, lines: 80 },
    },
  },
});
