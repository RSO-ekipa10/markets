import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_BACKOFF_CAP_MS, Poller, growingDelay } from "../../src/adapters/poller.js";

describe("growingDelay", () => {
  it("doubles with every failure and stops at the cap", () => {
    expect(growingDelay(100, 1)).toBe(200);
    expect(growingDelay(100, 3)).toBe(800);
    expect(growingDelay(100, 20, 5_000)).toBe(5_000);
    expect(growingDelay(10_000, 5)).toBe(DEFAULT_BACKOFF_CAP_MS);
  });
});

describe("Poller", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("runs one loop however often it is started, and waits the delay each cycle reports", async () => {
    const cycle = vi.fn(() => Promise.resolve(100));
    const poller = new Poller(cycle);
    poller.start();
    poller.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(cycle).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(250);
    expect(cycle).toHaveBeenCalledTimes(3);
    await poller.stop();
  });

  it("runs the next cycle at once when the delay is 0", async () => {
    let runs = 0;
    const poller = new Poller(() => {
      runs += 1;
      return Promise.resolve(runs < 3 ? 0 : 60_000);
    });
    poller.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(runs).toBe(3);
    await poller.stop();
  });

  it("cuts a long wait short on stop and can be started again", async () => {
    const cycle = vi.fn(() => Promise.resolve(3_600_000));
    const poller = new Poller(cycle);
    poller.start();
    await vi.advanceTimersByTimeAsync(10);
    await poller.stop();
    expect(poller.stopping).toBe(false);

    poller.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(cycle).toHaveBeenCalledTimes(2);
    await poller.stop();
  });
});
