import { defineConfig } from "vitest/config";

// Tests against real servers started by Testcontainers (a running Docker daemon is needed). Each file starts its own
// containers, so one file runs at a time.
export default defineConfig({
  test: {
    fileParallelism: false,
    maxWorkers: 1,
    // Starting a container may first pull its image.
    hookTimeout: 240_000,
    testTimeout: 30_000,
    include: ["tests/integration/**/*.test.ts"],
  },
});
