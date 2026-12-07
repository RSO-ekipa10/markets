import { defineConfig } from "vitest/config";

// Real PostgreSQL and NATS servers, started by Testcontainers, so a Docker daemon has to be running. Every file starts
// its own containers; the files therefore run one after the other.
export default defineConfig({
  test: {
    include: ["tests/integration/**/*.test.ts"],
    maxWorkers: 1,
    fileParallelism: false,
    testTimeout: 30_000,
    // The first start of a container may include pulling its image.
    hookTimeout: 240_000,
  },
});
