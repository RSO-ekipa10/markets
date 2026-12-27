import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SHUTDOWN_TIMEOUT_MS, createShutdown, exitWhileStarting, registerShutdownSignals } from "../src/shutdown.js";
import type { ShutdownSteps } from "../src/shutdown.js";
import type { Logger } from "../src/usecases/ports.js";

const ORDER = ["closeServer", "stopConsumer", "stopOpeningRetry", "stopAutoClose", "stopRelay", "stopRuntimeConfig", "closeEvents", "closeDatabase", "sendTraces"] as const;

const quiet: Logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

/** Steps that log their own name when they run; `replace` swaps single steps for ones that fail or hang. */
function trackedSteps(replace: Partial<ShutdownSteps> = {}) {
  const ran: string[] = [];
  const track = (name: string) => () => {
    ran.push(name);
    return Promise.resolve();
  };
  const steps = {
    drain: () => void ran.push("drain"),
    ...Object.fromEntries(ORDER.map((name) => [name, track(name)])),
    ...replace,
  } as ShutdownSteps;
  return { ran, steps };
}

function start(steps: ShutdownSteps, delayMs: number, signal = "SIGTERM") {
  const exit = vi.fn();
  const done = createShutdown(steps, { logger: quiet, delayMs, exit })(signal);
  return { exit, done };
}

describe("shutdown sequence", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("flips readiness at once, then stops the parts in dependency order after the delay", async () => {
    const { ran, steps } = trackedSteps();
    const { exit, done } = start(steps, 5000);

    expect(ran).toEqual(["drain"]);
    await vi.advanceTimersByTimeAsync(4999);
    expect(ran).toEqual(["drain"]);
    expect(exit).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    await done;
    expect(ran).toEqual(["drain", ...ORDER]);
    expect(exit).toHaveBeenCalledExactlyOnceWith(0);
  });

  it("runs the steps straight away when there is no delay", async () => {
    const { ran, steps } = trackedSteps();
    const { exit, done } = start(steps, 0);
    await done;
    expect(ran).toEqual(["drain", ...ORDER]);
    expect(exit).toHaveBeenCalledExactlyOnceWith(0);
  });

  it("does nothing for a signal that arrives while it is already shutting down", async () => {
    const { ran, steps } = trackedSteps();
    const exit = vi.fn();
    const shutdown = createShutdown(steps, { logger: quiet, delayMs: 0, exit });

    await Promise.all([shutdown("SIGTERM"), shutdown("SIGINT")]);

    expect(ran.filter((step) => step === "drain")).toHaveLength(1);
    expect(ran).toHaveLength(ORDER.length + 1);
    expect(exit).toHaveBeenCalledTimes(1);
  });

  describe("when something goes wrong", () => {
    it("exits with 1 at the first failing step and leaves the later ones, which others still depend on, alone", async () => {
      const { ran, steps } = trackedSteps({ stopRelay: () => Promise.reject(new Error("stuck")) });
      const { exit, done } = start(steps, 0);
      await done;

      expect(exit).toHaveBeenCalledExactlyOnceWith(1);
      expect(ran).toEqual(["drain", "closeServer", "stopConsumer", "stopOpeningRetry", "stopAutoClose"]);
    });

    it("gives up with 1 once the delay and the step timeout have both passed", async () => {
      const { steps } = trackedSteps({ closeServer: () => new Promise<void>(() => undefined) });
      const { exit } = start(steps, 1000);

      await vi.advanceTimersByTimeAsync(1000 + SHUTDOWN_TIMEOUT_MS - 1);
      expect(exit).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(exit).toHaveBeenCalledExactlyOnceWith(1);
    });
  });
});

describe("registerShutdownSignals", () => {
  it("forwards SIGTERM and SIGINT, and keeps listening so that a repeated signal never falls back to Node's default (an immediate exit)", () => {
    const source = new EventEmitter();
    const handler = vi.fn(() => Promise.resolve());
    registerShutdownSignals(handler, source);

    source.emit("SIGTERM");
    expect(source.listenerCount("SIGTERM")).toBe(1);
    expect(source.listenerCount("SIGINT")).toBe(1);
    source.emit("SIGTERM");
    source.emit("SIGINT");

    expect(handler.mock.calls).toEqual([["SIGTERM"], ["SIGTERM"], ["SIGINT"]]);
  });
});

describe("exitWhileStarting", () => {
  it.each(["SIGTERM", "SIGINT"])("ends the process at once on %s", (signal) => {
    const signals = new EventEmitter();
    const exit = vi.fn();
    exitWhileStarting(signals, quiet, exit);

    signals.emit(signal);

    expect(exit.mock.calls).toEqual([[0]]);
  });

  it("leaves the signals to the shutdown once the service has started", () => {
    const signals = new EventEmitter();
    const exit = vi.fn();
    const shutdown = vi.fn(() => Promise.resolve());

    const handOver = exitWhileStarting(signals, quiet, exit);
    registerShutdownSignals(shutdown, signals);
    handOver();
    signals.emit("SIGTERM");

    expect(exit).not.toHaveBeenCalled();
    expect(shutdown.mock.calls).toEqual([["SIGTERM"]]);
    expect([signals.listenerCount("SIGTERM"), signals.listenerCount("SIGINT")]).toEqual([1, 1]);
  });
});
