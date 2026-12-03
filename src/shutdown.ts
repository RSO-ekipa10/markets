import type { Logger } from "./usecases/ports.js";

/** Hard limit for the steps after the drain delay. */
export const SHUTDOWN_TIMEOUT_MS = 10_000;

export interface ShutdownSteps {
  /** Readiness answers 503 from here. The process still serves requests. */
  drain(): void;
  /** Stop accepting connections and finish the requests already in flight. */
  closeServer(): Promise<void>;
}

export interface ShutdownOptions {
  logger: Logger;
  delayMs: number;
  timeoutMs?: number;
  exit: (code: number) => void;
}

/**
 * Listeners stay registered: a second signal must not fall through to Node's default, which would exit at once.
 */
export function registerShutdownSignals(
  shutdown: (signal: string) => Promise<void>,
  target: { on(signal: "SIGTERM" | "SIGINT", listener: () => void): unknown } = process,
): void {
  target.on("SIGTERM", () => void shutdown("SIGTERM"));
  target.on("SIGINT", () => void shutdown("SIGINT"));
}

/**
 * SIGTERM or SIGINT. Readiness flips to 503, the process keeps working for delayMs so the load balancer can
 * stop sending traffic, then the server closes. A second signal is ignored. A stuck close exits 1.
 */
export function createShutdown(steps: ShutdownSteps, options: ShutdownOptions): (signal: string) => Promise<void> {
  const { logger, delayMs, exit } = options;
  const timeoutMs = options.timeoutMs ?? SHUTDOWN_TIMEOUT_MS;
  let started = false;

  return async (signal) => {
    if (started) return;
    started = true;
    steps.drain();
    logger.info({ signal, delayMs }, "Shutting down: the readiness probe now answers 503");
    const hardExit = setTimeout(() => {
      logger.error({}, "Shutdown took too long; exiting");
      exit(1);
    }, delayMs + timeoutMs);
    hardExit.unref();
    try {
      if (delayMs > 0) await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
      await steps.closeServer();
      logger.info({}, "Stopped");
      clearTimeout(hardExit);
      exit(0);
    } catch (error) {
      logger.error({ err: error }, "Shutdown failed");
      clearTimeout(hardExit);
      exit(1);
    }
  };
}
