import { defineConfig } from "vitest/config";

// Unit tests stay offline. One worker keeps a laptop quiet.
export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    exclude: ["tests/integration/**", "node_modules/**"],
    maxWorkers: 1,
    fileParallelism: false,
    reporters: ["default", "junit"],
    outputFile: { junit: "reports/junit.xml" },
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      // The adapters of external systems are covered by the integration tests.
      exclude: ["src/main.ts", "src/usecases/ports.ts", "src/adapters/postgres/**", "src/adapters/nats/**"],
      reporter: ["text", "lcov", "json-summary"],
      reportsDirectory: "coverage",
      thresholds: { lines: 80, functions: 80, statements: 80 },
    },
  },
});
