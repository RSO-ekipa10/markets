import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AutoCloseWorker, traceClose } from "../../src/adapters/auto-close/worker.js";
import { MemoryEventPublisher } from "../../src/adapters/memory/memory-publisher.js";
import { OpeningRetryWorker } from "../../src/adapters/opening-retry/worker.js";
import { OutboxRelay } from "../../src/adapters/outbox/relay.js";
import { startTracing } from "../../src/adapters/tracing/tracing.js";
import type { Tracing } from "../../src/adapters/tracing/tracing.js";
import { CloseDueMarkets } from "../../src/usecases/close-due-markets.js";
import type { RetryOpeningUseCase } from "../../src/usecases/use-cases.js";
import { TENANT_A, createCore, createDraft, createOpenMarket, tenantAdmin } from "../usecases/core.js";
import type { Core } from "../usecases/core.js";
import { closeTimeIn } from "../support/fakes.js";
import { startTraceStore } from "../support/traces.js";

let store: Awaited<ReturnType<typeof startTraceStore>>;
let tracing: Tracing;
let core: Core;
beforeEach(async () => {
  store = await startTraceStore();
  core = await createCore();
  tracing = await startTracing({ service: "markets", version: "test", endpoint: store.url, tenantOf: () => null, logger: core.logger });
});
afterEach(async () => {
  await tracing.stop();
  await store.close();
});

const HOUR_MS = 3_600_000;
const mine = (name: string) => store.spans().filter((span) => span.name === name);
const publish = (publisher: MemoryEventPublisher) => new OutboxRelay({ store: core.store, publisher, clock: core.clock, logger: core.logger, pollMs: 10, streamMaxAgeMs: 1000 }).runOnce();

describe("the traces of the automatic close", () => {
  const worker = () =>
    new AutoCloseWorker({ store: core.store, close: new CloseDueMarkets(core.deps, traceClose), logger: core.logger, settings: () => ({ enabled: true, intervalMs: 1000 }) });
  const openFor = (hours: number) => createOpenMarket(core, tenantAdmin(), { closeTime: closeTimeIn(core.clock, hours) });

  it("are one for each market that is closed, in which its event is published, and none for a run that finds nothing", async () => {
    await openFor(1);
    await openFor(1);
    await publish(new MemoryEventPublisher());
    await worker().runOnce();
    core.clock.advanceMs(2 * HOUR_MS);

    await expect(worker().runOnce()).resolves.toMatchObject({ closed: 2 });
    const publisher = new MemoryEventPublisher();
    await publish(publisher);
    await worker().runOnce();
    await tracing.stop();

    const closes = mine("auto-close");
    expect(closes).toEqual([0, 1].map(() => expect.objectContaining({ parentSpanId: null, attributes: { "tenant.id": TENANT_A }, failed: false })));
    expect(new Set(closes.map(({ traceId }) => traceId)).size).toBe(2);
    expect(mine("publish si.chance.markets.MarketClosed.v1").map(({ traceId, parentSpanId }) => [traceId, parentSpanId])).toEqual(closes.map(({ traceId, spanId }) => [traceId, spanId]));
    expect(publisher.published).toHaveLength(2);
    expect(store.spans()).toHaveLength(4);
  });

  it("show a close that failed", async () => {
    await openFor(1);
    core.clock.advanceMs(2 * HOUR_MS);
    core.deps.ids.newId = () => {
      throw new RangeError("no id for private-market");
    };

    await expect(worker().runOnce()).resolves.toMatchObject({ closed: 0 });
    await tracing.stop();

    expect(mine("auto-close")).toEqual([expect.objectContaining({ failed: true, attributes: { "tenant.id": TENANT_A, "error.type": "RangeError" } })]);
    expect(store.raw()).not.toContain("private");
  });
});

describe("the traces of the opening retry", () => {
  const worker = (retry: RetryOpeningUseCase = core.useCases.retryOpening) => new OpeningRetryWorker({ store: core.store, retry, clock: core.clock, logger: core.logger, intervalMs: 1000 });
  /** A market whose funding call got no answer, with its next attempt due. */
  const unanswered = async () => {
    core.funding.mode = "unknown";
    const market = await createDraft(core);
    await core.useCases.openMarket.execute({ actor: tenantAdmin(), marketId: market.id });
    core.funding.mode = "funded";
    core.clock.advanceMs(HOUR_MS);
  };

  it("are one for each attempt, in which the event of the opening is published, and none for a poll that finds nothing", async () => {
    await worker().runOnce();
    await unanswered();

    await expect(worker().runOnce()).resolves.toEqual({ claimed: 1 });
    await publish(new MemoryEventPublisher());
    await worker().runOnce();
    await tracing.stop();

    const [attempt, ...others] = mine("opening retry");
    expect(others).toEqual([]);
    expect(attempt).toMatchObject({ parentSpanId: null, attributes: { "tenant.id": TENANT_A }, failed: false });
    expect(mine("publish si.chance.markets.MarketOpened.v1")).toEqual([expect.objectContaining({ traceId: attempt?.traceId, parentSpanId: attempt?.spanId })]);
    expect(store.spans()).toHaveLength(2);
  });

  it("show an attempt that failed, and the next row still has its own", async () => {
    await unanswered();
    await unanswered();
    const failing: RetryOpeningUseCase = { execute: () => Promise.reject(new RangeError("private-market is gone")) };

    await expect(worker(failing).runOnce()).resolves.toEqual({ claimed: 2 });
    await tracing.stop();

    const attempts = mine("opening retry");
    expect(attempts.map(({ failed, attributes }) => [failed, attributes["error.type"]])).toEqual([[true, "RangeError"], [true, "RangeError"]]);
    expect(new Set(attempts.map(({ traceId }) => traceId)).size).toBe(2);
    expect(store.raw()).not.toContain("private");
  });
});
