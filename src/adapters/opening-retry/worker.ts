import type { Clock, Logger, Store } from "../../usecases/ports.js";
import { OPENING_LEASE_MS, PENDING_OPENING_BATCH } from "../../usecases/support.js";
import type { RetryOpeningUseCase } from "../../usecases/use-cases.js";

export interface OpeningRetryWorkerOptions {
  store: Store;
  retry: RetryOpeningUseCase;
  clock: Clock;
  logger: Logger;
  /** Wait between polls when nothing is due (OPENING_RETRY_INTERVAL_MS). */
  intervalMs: number;
  /** Rows claimed per poll. Default PENDING_OPENING_BATCH. */
  batchSize?: number;
  /** How long a claimed row belongs to this worker. Default OPENING_LEASE_MS. */
  leaseMs?: number;
  /**
   * The longest one funding call can take. A row is started only when a whole call still fits in the rest of the lease.
   * Default 0: only the end of the lease itself stops the batch.
   */
  worstCallMs?: number;
}

export interface RunResult {
  /** Rows claimed in this poll. */
  claimed: number;
}

/**
 * The background loop of the opening saga (DM-19). Each poll claims the due pending openings, which also leases them,
 * and runs the same retry as the request would, with the same idempotency key. The use case settles the market or
 * reschedules the row; the worker never gives up on one. A row that fails unexpectedly is logged and does not stop the
 * others: its lease ends and it is claimed again. Since another instance may claim a row once its lease ends, a row is
 * started only when a whole funding call still fits in the lease. A shutdown finishes the row in progress and leaves
 * the rest to their leases.
 */
export class OpeningRetryWorker {
  private readonly batchSize: number;
  private readonly leaseMs: number;
  private readonly worstCallMs: number;
  private running: Promise<void> | null = null;
  private stopping = false;
  private wake: (() => void) | null = null;

  constructor(private readonly options: OpeningRetryWorkerOptions) {
    this.batchSize = options.batchSize ?? PENDING_OPENING_BATCH;
    this.leaseMs = options.leaseMs ?? OPENING_LEASE_MS;
    this.worstCallMs = options.worstCallMs ?? 0;
  }

  /** One poll: claims a batch and finishes it row by row. */
  async runOnce(): Promise<RunResult> {
    const { store, retry, clock, logger } = this.options;
    const now = clock.now();
    const leaseEnd = new Date(now.getTime() + this.leaseMs);
    const rows = await store.repositories.pendingOpenings.claim(this.batchSize, leaseEnd, now);
    for (const [index, row] of rows.entries()) {
      if (this.stopping) break;
      if (clock.now().getTime() + this.worstCallMs >= leaseEnd.getTime()) {
        logger.warn({ skipped: rows.length - index }, "The lease of the batch ran out; the remaining openings wait for the next claim");
        break;
      }
      try {
        await retry.execute(row);
      } catch (error) {
        logger.error(
          { tenantId: row.tenantId, marketId: row.marketId, correlationId: row.correlationId, attempts: row.attempts, err: error },
          "Finishing an opening failed unexpectedly; it is claimed again when its lease ends",
        );
      }
    }
    return { claimed: rows.length };
  }

  /** Starts the polling loop; it runs until stop(). */
  start(): void {
    if (this.running) return;
    this.stopping = false;
    this.running = this.loop();
  }

  /** Stops the loop and waits for the row in progress. */
  async stop(): Promise<void> {
    this.stopping = true;
    this.wake?.();
    await this.running;
    this.running = null;
    this.stopping = false;
  }

  private async loop(): Promise<void> {
    let storeFailures = 0;
    while (!this.stopping) {
      let delay = this.options.intervalMs;
      try {
        const result = await this.runOnce();
        storeFailures = 0;
        // A full batch means more is probably due.
        if (result.claimed >= this.batchSize) delay = 0;
      } catch (error) {
        storeFailures += 1;
        delay = Math.min(30_000, this.options.intervalMs * 2 ** Math.min(storeFailures, 16));
        this.options.logger.error({ err: error }, "The opening-retry worker could not claim or update pending openings");
      }
      if (delay > 0 && !this.stopping) await this.sleep(delay);
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const finish = (): void => {
        clearTimeout(timer);
        this.wake = null;
        resolve();
      };
      const timer = setTimeout(finish, ms);
      this.wake = finish;
    });
  }
}
