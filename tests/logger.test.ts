import { describe, expect, it } from "vitest";
import { inSpan } from "../src/adapters/tracing/span.js";
import { startTracing } from "../src/adapters/tracing/tracing.js";
import { createLogger } from "../src/logger.js";
import { startTraceStore } from "./support/traces.js";

describe("the logger", () => {
  it("names the trace in a line written inside one, without being told, and in no other", async () => {
    const store = await startTraceStore();
    const written: string[] = [];
    const logger = createLogger("info", { write: (line) => void written.push(line) });
    const tracing = await startTracing({ service: "markets", version: "c0ffee", endpoint: store.url, tenantOf: () => null, logger });

    await inSpan("work", {}, () => Promise.resolve(logger.info({ marketId: "m-1" }, "inside")));
    logger.info("outside");
    await tracing.stop();
    await store.close();

    const [inside, outside] = written.map((line) => JSON.parse(line) as Record<string, unknown>);
    const [span] = store.spans();
    expect(inside).toMatchObject({ marketId: "m-1", msg: "inside", trace_id: span?.traceId, span_id: span?.spanId });
    expect(outside).toMatchObject({ msg: "outside" });
    expect(outside).not.toHaveProperty("trace_id");
  });
});
