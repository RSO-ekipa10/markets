import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AUTO_CLOSE_SLICE_MS, AutoCloseWorker } from "../../src/adapters/auto-close/worker.js";
import type { AutoCloseWorkerOptions } from "../../src/adapters/auto-close/worker.js";
import type { AutoCloseSettings } from "../../src/config.js";
import { TenantNotReady } from "../../src/usecases/errors.js";
import { CloseDueMarkets } from "../../src/usecases/close-due-markets.js";
import type { CloseDueMarketsInput, CloseDueMarketsResult, CloseDueMarketsUseCase } from "../../src/usecases/use-cases.js";
import { closeTimeIn } from "../support/fakes.js";
import { TENANT_A, TENANT_B, createCore, createOpenMarket, tenantAdmin } from "../usecases/core.js";
import type { Core } from "../usecases/core.js";

const HOUR_MS = 3_600_000;
const NOTHING: CloseDueMarketsResult = { closed: 0, failed: 0, more: false };

/** A use case that notes the tenants it is asked for and answers with `answer`. */
function recording(answer: (input: CloseDueMarketsInput) => Promise<CloseDueMarketsResult> = () => Promise.resolve(NOTHING)) {
  const asked: string[] = [];
  const close: CloseDueMarketsUseCase = {
    execute: (input) => {
      asked.push(input.tenantId);
      return answer(input);
    },
  };
  return { asked, close };
}

let settings: AutoCloseSettings;
beforeEach(() => {
  settings = { enabled: true, intervalMs: 15_000 };
});

const workerOf = (core: Core, overrides: Partial<AutoCloseWorkerOptions> = {}) =>
  new AutoCloseWorker({ store: core.store, close: new CloseDueMarkets(core.deps), logger: core.logger, settings: () => settings, ...overrides });

const openIn = (core: Core, tenantId: string) => createOpenMarket(core, tenantAdmin("admin-1", tenantId), { closeTime: closeTimeIn(core.clock, 1) });
const statuses = (core: Core) => core.store.snapshot().markets.map((market) => market.status);

describe("AutoCloseWorker, one run", () => {
  it("closes what is due in every tenant", async () => {
    const core = await createCore();
    await openIn(core, TENANT_A);
    await openIn(core, TENANT_B);
    core.clock.advanceMs(HOUR_MS);

    expect(await workerOf(core).runOnce()).toEqual({ closed: 2, more: false });
    expect(statuses(core)).toEqual(["closed", "closed"]);
  });

  it("goes on with the other tenants when one fails", async () => {
    const core = await createCore();
    const { asked, close } = recording((input) => (input.tenantId === TENANT_A ? Promise.reject(new Error("no schema")) : Promise.resolve({ ...NOTHING, closed: 1 })));

    expect(await workerOf(core, { close }).runOnce()).toEqual({ closed: 1, more: false });
    expect(asked).toEqual([TENANT_A, TENANT_B]);
    expect(core.logger.lines.filter((line) => line.level === "error").map((line) => line.fields)).toMatchObject([{ tenantId: TENANT_A }]);
  });

  it("goes on with the others and logs no error when a tenant's schema is not ready, which the store reports", async () => {
    const core = await createCore();
    const { asked, close } = recording((input) => (input.tenantId === TENANT_A ? Promise.reject(new TenantNotReady()) : Promise.resolve({ closed: 50, failed: 0, more: true })));

    expect(await workerOf(core, { close }).runOnce()).toEqual({ closed: 50, more: false });
    expect(asked).toEqual([TENANT_A, TENANT_B]);
    expect(core.logger.messages("error")).toEqual([]);
  });

  it("does not ask for another run at once when a tenant failed and another has more to close", async () => {
    const core = await createCore();
    const full = { ...NOTHING, closed: 50, more: true };
    const broken = recording((input) => (input.tenantId === TENANT_A ? Promise.reject(new Error("no schema")) : Promise.resolve(full)));
    const oneMarket = recording((input) => Promise.resolve(input.tenantId === TENANT_A ? { ...NOTHING, failed: 1 } : full));

    expect(await workerOf(core, { close: broken.close }).runOnce()).toEqual({ closed: 50, more: false });
    expect(await workerOf(core, { close: oneMarket.close }).runOnce()).toEqual({ closed: 50, more: false });
  });

  it("closes nothing while switched off, says so once, and goes on when switched back on", async () => {
    const core = await createCore();
    await openIn(core, TENANT_A);
    core.clock.advanceMs(HOUR_MS);
    const worker = workerOf(core);
    settings.enabled = false;

    await worker.runOnce();
    await worker.runOnce();
    expect(statuses(core)).toEqual(["open"]);
    expect(core.logger.messages("warn")).toHaveLength(1);

    settings.enabled = true;
    expect(await worker.runOnce()).toMatchObject({ closed: 1 });
  });

  it("stops between two markets when it is switched off during a run", async () => {
    const core = await createCore();
    await openIn(core, TENANT_A);
    await openIn(core, TENANT_A);
    core.clock.advanceMs(HOUR_MS);
    const real = new CloseDueMarkets(core.deps);
    // Switched off as soon as the first market is closed.
    const close: CloseDueMarketsUseCase = {
      execute: (input) =>
        real.execute({
          ...input,
          shouldStop: () => {
            if (statuses(core).includes("closed")) settings.enabled = false;
            return input.shouldStop?.() === true;
          },
        }),
    };

    await workerOf(core, { close }).runOnce();

    expect(statuses(core).sort()).toEqual(["closed", "open"]);
  });
});

describe("AutoCloseWorker, the loop", () => {
  let worker: AutoCloseWorker;

  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(async () => {
    await worker.stop();
    vi.useRealTimers();
  });

  /** A started worker that counts its runs. */
  async function counting(answer?: (run: number) => CloseDueMarketsResult) {
    const core = await createCore();
    let runs = 0;
    const { close } = recording((input) => {
      if (input.tenantId !== TENANT_A) return Promise.resolve(NOTHING);
      runs += 1;
      return Promise.resolve(answer?.(runs) ?? NOTHING);
    });
    worker = workerOf(core, { close });
    worker.start();
    await vi.advanceTimersByTimeAsync(0);
    return { core, runs: () => runs };
  }

  it("runs at once and then once per interval", async () => {
    const { runs } = await counting();
    expect(runs()).toBe(1);

    await vi.advanceTimersByTimeAsync(14_999);
    expect(runs()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(runs()).toBe(2);
  });

  it("takes a changed interval into the pause it is in", async () => {
    settings.intervalMs = HOUR_MS;
    const { runs } = await counting();
    settings.intervalMs = 2000;

    await vi.advanceTimersByTimeAsync(AUTO_CLOSE_SLICE_MS);

    expect(runs()).toBeGreaterThan(1);
  });

  it("does not pause after a tenant used up its batch", async () => {
    const { runs } = await counting((run) => (run < 3 ? { ...NOTHING, closed: 50, more: true } : NOTHING));

    expect(runs()).toBe(3);
  });

  it("waits longer each time the tenants cannot be read", async () => {
    settings.intervalMs = 1000;
    const core = await createCore();
    const listIds = vi.spyOn(core.store.repositories.tenants, "listIds").mockRejectedValue(new Error("database down"));
    worker = workerOf(core);
    worker.start();
    await vi.advanceTimersByTimeAsync(0);

    await vi.advanceTimersByTimeAsync(1999);
    expect(listIds).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(listIds).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(3999);
    expect(listIds).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(listIds).toHaveBeenCalledTimes(3);
  });

  it("finishes the tenant in hand on stop and visits no further one", async () => {
    const core = await createCore();
    let release = (): void => undefined;
    let stopRequested: (() => boolean) | undefined;
    const { asked, close } = recording((input) => {
      stopRequested = input.shouldStop;
      return new Promise((resolve) => (release = () => resolve(NOTHING)));
    });
    worker = workerOf(core, { close });
    worker.start();
    await vi.advanceTimersByTimeAsync(0);

    let stopped = false;
    const stopping = worker.stop().then(() => (stopped = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(stopped).toBe(false);
    expect(stopRequested?.()).toBe(true);
    release();
    await stopping;

    expect(asked).toEqual([TENANT_A]);
  });
});
