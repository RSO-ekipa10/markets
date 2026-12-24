import { Registry } from "prom-client";
import { describe, expect, it } from "vitest";
import { countAutoCloses } from "../../src/adapters/metrics/auto-close-metrics.js";
import type { CloseDueMarketsResult, CloseDueMarketsUseCase } from "../../src/usecases/use-cases.js";
import { samplesOf } from "../support/metrics.js";

const INPUT = { tenantId: "tenant-1", limit: 50 };

/** The counted use case over one that answers each run with the next of `answers`. */
function counted(...answers: (CloseDueMarketsResult | Error)[]) {
  const registry = new Registry();
  const inner: CloseDueMarketsUseCase = {
    execute: () => {
      const answer = answers.shift()!;
      return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
    },
  };
  const close = countAutoCloses(inner, registry);
  const totals = async () => Object.fromEntries((await samplesOf(registry, "markets_auto_close_total")).map(({ labels, value }) => [labels["outcome"], value]));
  return { close, totals };
}

describe("markets_auto_close_total", () => {
  it("has its three outcomes at zero before the first run", async () => {
    expect(await counted().totals()).toEqual({ closed: 0, market_failed: 0, tenant_failed: 0 });
  });

  it("adds up the markets closed and failed of every run and passes the result on", async () => {
    const first = { closed: 3, failed: 1, more: true };
    const { close, totals } = counted(first, { closed: 2, failed: 0, more: false });

    expect(await close.execute(INPUT)).toBe(first);
    await close.execute(INPUT);

    expect(await totals()).toEqual({ closed: 5, market_failed: 1, tenant_failed: 0 });
  });

  it("counts a run that ends in an error and throws the error on", async () => {
    const failure = new Error("no schema");
    const { close, totals } = counted(failure);

    await expect(close.execute(INPUT)).rejects.toBe(failure);

    expect(await totals()).toEqual({ closed: 0, market_failed: 0, tenant_failed: 1 });
  });
});
