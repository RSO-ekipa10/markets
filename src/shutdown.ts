import type { Logger } from "./usecases/ports.js";

/** Hard limit for the steps after the drain delay. */
export const SHUTDOWN_TIMEOUT_MS = 10_000;

export interface ShutdownSteps {
  /** Readiness answers 503 from here, and no further look through the schemas begins. The process still serves requests. */
  readonly drain: () => void;
  /** Stops accepting connections and finishes the requests already in flight. */
  readonly closeServer: () => Promise<void>;
  /** Stops reading TenantCreated events: the message in hand is finished, then the broker connection closes. */
  readonly stopConsumer: () => Promise<void>;
  /** Stops the opening-retry worker: it finishes the row in progress, and the others come back when their lease ends. */
  readonly stopOpeningRetry: () => Promise<void>;
  /** Stops the automatic close: it finishes the market in progress and starts no other. */
  readonly stopAutoClose: () => Promise<void>;
  /** Stops the outbox relay: it finishes the batch it is publishing. */
  readonly stopRelay: () => Promise<void>;
  /** Stops reading the runtime file. */
  readonly stopRuntimeConfig: () => Promise<void>;
  /** Sends what the broker connections still hold and closes them. */
  readonly closeEvents: () => Promise<void>;
  /** Ends the last work on the schemas and closes the database connections, which everything before it may still use. */
  readonly closeDatabase: () => Promise<void>;
  /** Sends the last traces. Last, because everything before it may still add to them. */
  readonly sendTraces: () => Promise<void>;
}

export interface ShutdownOptions {
  readonly logger: Logger;
  /** How long the process keeps serving after readiness flipped. */
  readonly delayMs: number;
  /** Time allowed for the steps after that delay. Default SHUTDOWN_TIMEOUT_MS. */
  readonly timeoutMs?: number;
  readonly exit: (code: number) => void;
}

/** Both signals go to the same handler. The listeners are never removed: a second signal must not reach Node's default action, which ends the process at once. */
type SignalSource = { on(signal: "SIGTERM" | "SIGINT", listener: () => void): unknown };

export function registerShutdownSignals(handler: (signal: string) => Promise<void>, source: SignalSource = process): void {
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    source.on(signal, () => void handler(signal));
  }
}

export type StartingSignalSource = SignalSource & { off(signal: "SIGTERM" | "SIGINT", listener: () => void): unknown };

/**
 * Until there is a shutdown to run: a signal ends the process at once. Node is process 1 in the container, and the kernel
 * drops a signal that process 1 has no listener for, so a stop during a long wait for the database lasted until the SIGKILL.
 * Returns what takes the listeners away again.
 */
export function exitWhileStarting(source: StartingSignalSource, logger: Logger, exit: (code: number) => void): () => void {
  const stop = (signal: string): void => {
    logger.info({ signal }, "Stopped before the start was over");
    exit(0);
  };
  const listeners = (["SIGTERM", "SIGINT"] as const).map((signal) => ({ signal, listener: () => stop(signal) }));
  for (const { signal, listener } of listeners) source.on(signal, listener);
  return () => {
    for (const { signal, listener } of listeners) source.off(signal, listener);
  };
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Handles the first SIGTERM or SIGINT; later ones are ignored. Readiness flips to 503 and the process keeps serving for
 * delayMs so the load balancer can stop sending traffic. Then it runs, in this order, the server close, the consumer
 * stop, the retry worker stop, the stop of the automatic close, the relay stop, the end of the runtime file's polling,
 * the close of the broker connections, the database close and the sending of the last traces. A request in flight may
 * still write what the workers read, the consumer writes to the database while it handles a message, and the relay and the two workers use the database until they have stopped.
 * A failing step, or one that hangs past the timeout, exits with 1 and the steps after it do not run.
 */
export function createShutdown(steps: ShutdownSteps, settings: ShutdownOptions): (signal: string) => Promise<void> {
  const { logger, delayMs, exit } = settings;
  const budgetMs = delayMs + (settings.timeoutMs ?? SHUTDOWN_TIMEOUT_MS);
  let underway = false;

  return async (signal) => {
    if (underway) return;
    underway = true;

    const watchdog = setTimeout(() => {
      logger.error({}, "Shutdown took too long; exiting");
      exit(1);
    }, budgetMs);
    watchdog.unref();
    const end = (code: number): void => {
      clearTimeout(watchdog);
      exit(code);
    };

    steps.drain();
    logger.info({ signal, delayMs }, "Shutting down: the readiness probe now answers 503");
    try {
      if (delayMs > 0) await wait(delayMs);
      await steps.closeServer();
      await steps.stopConsumer();
      await steps.stopOpeningRetry();
      await steps.stopAutoClose();
      await steps.stopRelay();
      await steps.stopRuntimeConfig();
      await steps.closeEvents();
      await steps.closeDatabase();
      await steps.sendTraces();
    } catch (error) {
      logger.error({ err: error }, "Shutdown failed");
      return end(1);
    }
    logger.info({}, "Stopped");
    end(0);
  };
}
