import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OpeningRetryWorker } from "../../src/adapters/opening-retry/worker.js";
import type { OpeningRetryWorkerOptions } from "../../src/adapters/opening-retry/worker.js";
import { beginOpening } from "../../src/domain/market.js";
import type { PendingOpening, Store } from "../../src/usecases/ports.js";
import { OPENING_LEASE_MS } from "../../src/usecases/support.js";
import type { RetryOpeningUseCase } from "../../src/usecases/use-cases.js";
import { TENANT_A, createCore, createDraft } from "../usecases/core.js";
import type { Core } from "../usecases/core.js";

/** A market in "opening" with its pending row, due now. */
async function pendingMarket(core: Core, leaseUntil = core.clock.now()): Promise<string> {
  const draft = await createDraft(core);
  const tenant = (await core.store.forTenant(TENANT_A))!;
  const now = core.clock.now();
  await tenant.transaction(async (repositories) => {
    await repositories.markets.update(beginOpening(draft, now), { status: "draft", version: draft.version });
    await repositories.pendingOpenings.add({ tenantId: TENANT_A, marketId: draft.id, correlationId: `corr-${draft.id.slice(-2)}`, causationId: "req", now, leaseUntil });
  });
  return draft.id;
}

function workerOf(core: Core, overrides: Partial<OpeningRetryWorkerOptions> = {}) {
  return new OpeningRetryWorker({
    store: core.store,
    retry: core.useCases.retryOpening,
    clock: core.clock,
    logger: core.logger,
    intervalMs: 1000,
    ...overrides,
  });
}

const statusOf = (core: Core, marketId: string) => core.store.snapshot().markets.find((market) => market.id === marketId)?.status;

describe("OpeningRetryWorker", () => {
  it("claims the due rows, runs the retry for each with the row's own ids and leases them", async () => {
    const core = await createCore();
    const seen: PendingOpening[] = [];
    const retry: RetryOpeningUseCase = {
      execute: (row) => {
        seen.push(row);
        return Promise.resolve({ kind: "missing" });
      },
    };
    const first = await pendingMarket(core);
    const second = await pendingMarket(core);

    expect(await workerOf(core, { retry }).runOnce()).toEqual({ claimed: 2 });
    expect(seen.map((row) => row.marketId)).toEqual([first, second]);
    expect(seen[0]).toMatchObject({ tenantId: TENANT_A, correlationId: `corr-${first.slice(-2)}` });
    expect(core.store.snapshot().pendingOpenings.every((row) => row.leaseUntil?.getTime() === core.clock.now().getTime() + OPENING_LEASE_MS)).toBe(true);
  });

  it("opens the markets of the rows it claims, once each, with the idempotency key of the market", async () => {
    const core = await createCore();
    const id = await pendingMarket(core);
    await workerOf(core).runOnce();

    expect(statusOf(core, id)).toBe("open");
    expect(core.funding.calls).toEqual([expect.objectContaining({ idempotencyKey: id })]);
    expect(core.store.snapshot().pendingOpenings).toEqual([]);
    expect(await workerOf(core).runOnce()).toEqual({ claimed: 0 });
  });

  it("claims the batch size at most and takes the rest at the next poll", async () => {
    const core = await createCore();
    const ids = [await pendingMarket(core), await pendingMarket(core), await pendingMarket(core)];
    const worker = workerOf(core, { batchSize: 2 });

    expect(await worker.runOnce()).toEqual({ claimed: 2 });
    expect(ids.map((id) => statusOf(core, id))).toEqual(["open", "open", "opening"]);
    expect(await worker.runOnce()).toEqual({ claimed: 1 });
  });

  it("takes a rescheduled row again when it is due, with the attempts recorded so far", async () => {
    const core = await createCore({ fundingMode: "unknown" });
    const id = await pendingMarket(core);
    const worker = workerOf(core);

    await worker.runOnce();
    expect(core.store.snapshot().pendingOpenings[0]).toMatchObject({ attempts: 1, leaseUntil: null });
    expect(await worker.runOnce()).toEqual({ claimed: 0 });

    core.clock.advanceMs(2000);
    core.funding.mode = "funded";
    expect(await worker.runOnce()).toEqual({ claimed: 1 });
    expect(statusOf(core, id)).toBe("open");
  });

  it("claims a leased row only after its lease has ended (a request that died after it began the opening)", async () => {
    const core = await createCore();
    const id = await pendingMarket(core, new Date(core.clock.now().getTime() + OPENING_LEASE_MS));
    const worker = workerOf(core);

    expect(await worker.runOnce()).toEqual({ claimed: 0 });
    core.clock.advanceMs(OPENING_LEASE_MS);
    expect(await worker.runOnce()).toEqual({ claimed: 1 });
    expect(statusOf(core, id)).toBe("open");
  });

  it("goes on with the other rows when one fails, and logs the failure with the ids", async () => {
    const core = await createCore();
    const bad = await pendingMarket(core);
    const good = await pendingMarket(core);
    const retry: RetryOpeningUseCase = {
      execute: (row) => (row.marketId === bad ? Promise.reject(new Error("store error")) : core.useCases.retryOpening.execute(row)),
    };

    expect(await workerOf(core, { retry }).runOnce()).toEqual({ claimed: 2 });
    expect(statusOf(core, good)).toBe("open");
    expect(statusOf(core, bad)).toBe("opening");
    const line = core.logger.lines.find((entry) => entry.level === "error");
    expect(line).toMatchObject({ fields: { marketId: bad, tenantId: TENANT_A }, message: expect.stringContaining("claimed again when its lease ends") });
  });

  it("leaves the rest of a batch to the next claim once the lease has passed", async () => {
    const core = await createCore();
    const first = await pendingMarket(core);
    const second = await pendingMarket(core);
    const retry: RetryOpeningUseCase = {
      execute: async (row) => {
        core.clock.advanceMs(OPENING_LEASE_MS);
        return core.useCases.retryOpening.execute(row);
      },
    };

    await workerOf(core, { retry }).runOnce();
    expect(statusOf(core, first)).toBe("open");
    expect(statusOf(core, second)).toBe("opening");
    expect(core.logger.messages("warn")).toContain("The lease of the batch ran out; the remaining openings wait for the next claim");
  });

  it("starts a row only when one whole funding call still fits in the rest of the lease", async () => {
    const core = await createCore();
    const first = await pendingMarket(core);
    const second = await pendingMarket(core);
    const retry: RetryOpeningUseCase = {
      execute: async (row) => {
        core.clock.advanceMs(OPENING_LEASE_MS - 10_000);
        return core.useCases.retryOpening.execute(row);
      },
    };

    await workerOf(core, { retry, worstCallMs: 15_000 }).runOnce();
    expect([statusOf(core, first), statusOf(core, second)]).toEqual(["open", "opening"]);
  });
});

describe("OpeningRetryWorker in the background", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("polls, finishes rows that become due and stops cleanly", async () => {
    const core = await createCore();
    const worker = workerOf(core, { intervalMs: 100 });
    worker.start();
    worker.start();
    await vi.advanceTimersByTimeAsync(50);

    const id = await pendingMarket(core);
    await vi.advanceTimersByTimeAsync(100);
    expect(statusOf(core, id)).toBe("open");

    await worker.stop();
    const later = await pendingMarket(core);
    await vi.advanceTimersByTimeAsync(1000);
    expect(statusOf(core, later)).toBe("opening");
  });

  it("polls again at once after a full batch", async () => {
    const core = await createCore();
    const ids = [await pendingMarket(core), await pendingMarket(core), await pendingMarket(core)];
    const worker = workerOf(core, { intervalMs: 60_000, batchSize: 2 });
    worker.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(ids.map((id) => statusOf(core, id))).toEqual(["open", "open", "open"]);
    await worker.stop();
  });

  it("keeps running when the pending openings cannot be read, and logs it", async () => {
    const core = await createCore();
    let broken = true;
    const store: Store = {
      repositories: {
        ...core.store.repositories,
        pendingOpenings: {
          ...core.store.repositories.pendingOpenings,
          claim: (limit, leaseUntil, now) => (broken ? Promise.reject(new Error("store down")) : core.store.repositories.pendingOpenings.claim(limit, leaseUntil, now)),
        },
      },
      transaction: (work) => core.store.transaction(work),
      withRelayLock: (work) => core.store.withRelayLock(work),
      forTenant: (tenantId) => core.store.forTenant(tenantId),
      ping: () => core.store.ping(),
    };
    const id = await pendingMarket(core);
    const worker = workerOf(core, { store, intervalMs: 100 });
    worker.start();
    await vi.advanceTimersByTimeAsync(250);
    expect(core.logger.messages("error")).toContain("The opening-retry worker could not claim or update pending openings");

    broken = false;
    await vi.advanceTimersByTimeAsync(2000);
    expect(statusOf(core, id)).toBe("open");
    await worker.stop();
  });

  it("starts no more rows after stop() was called and finishes the one in progress", async () => {
    const core = await createCore();
    const first = await pendingMarket(core);
    const second = await pendingMarket(core);
    let release: () => void = () => undefined;
    const retry: RetryOpeningUseCase = {
      execute: async (row) => {
        if (row.marketId === first) await new Promise<void>((resolve) => (release = resolve));
        return core.useCases.retryOpening.execute(row);
      },
    };
    const worker = workerOf(core, { retry, intervalMs: 100 });
    worker.start();
    await vi.advanceTimersByTimeAsync(10);
    const stopping = worker.stop();
    release();
    await stopping;

    expect(statusOf(core, first)).toBe("open");
    expect(statusOf(core, second)).toBe("opening");
  });
});
