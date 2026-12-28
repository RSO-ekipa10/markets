import type { Clock, Logger, PendingOpening, Store } from "../../usecases/ports.js";
import { TenantNotReady } from "../../usecases/errors.js";
import { OPENING_LEASE_MS, PENDING_OPENING_BATCH } from "../../usecases/support.js";
import type { RetryOpeningUseCase } from "../../usecases/use-cases.js";
import { Poller, growingDelay } from "../poller.js";
import { inSpan } from "../tracing/span.js";

export interface OpeningRetryWorkerOptions {
  readonly store: Store;
  readonly retry: RetryOpeningUseCase;
  readonly clock: Clock;
  readonly logger: Logger;
  /** Wait between polls when nothing is due (OPENING_RETRY_INTERVAL_MS). */
  readonly intervalMs: number;
  /** Rows claimed per poll. Default PENDING_OPENING_BATCH. */
  readonly batchSize?: number;
  /** How long a claimed row belongs to this worker. Default OPENING_LEASE_MS. */
  readonly leaseMs?: number;
  /**
   * The longest one funding call can take. A row is started only when a whole call still fits in the rest of the lease.
   * Default 0: only the end of the lease itself stops the batch.
   */
  readonly worstCallMs?: number;
}

export interface RunResult {
  /** Rows claimed in this poll. */
  readonly claimed: number;
}

/**
 * The background loop of the opening saga. A poll claims the due pending openings, which leases them, and
 * runs the same retry a request would run, under the same idempotency key. The use case settles the market or
 * reschedules the row, so the worker never gives up on one. A row that throws is logged and the others go on; its
 * lease runs out and it is claimed again. Because another instance may claim a row once its lease is over, a row is
 * started only if a whole funding call still fits in the lease. On shutdown the row in progress is finished and the
 * rest wait for their leases.
 */
export class OpeningRetryWorker {
  private readonly poller = new Poller(() => this.cycle());
  private readonly limits: { batch: number; lease: number; worstCall: number };
  private storeFailures = 0;

  constructor(private readonly options: OpeningRetryWorkerOptions) {
    this.limits = {
      batch: options.batchSize ?? PENDING_OPENING_BATCH,
      lease: options.leaseMs ?? OPENING_LEASE_MS,
      worstCall: options.worstCallMs ?? 0,
    };
  }

  /** One poll: claims a batch and finishes its rows one after the other. */
  async runOnce(): Promise<RunResult> {
    const { store, clock, logger } = this.options;
    const claimedAt = clock.now();
    const leaseEnd = claimedAt.getTime() + this.limits.lease;
    const rows = await store.repositories.pendingOpenings.claim(this.limits.batch, new Date(leaseEnd), claimedAt);

    const waiting = [...rows];
    for (let row = waiting.shift(); row && !this.poller.stopping; row = waiting.shift()) {
      if (clock.now().getTime() + this.limits.worstCall >= leaseEnd) {
        logger.warn({ skipped: waiting.length + 1 }, "The lease of the batch ran out; the remaining openings wait for the next claim");
        break;
      }
      await this.attempt(row);
    }
    return { claimed: rows.length };
  }

  /** Starts polling in the background until stop(). */
  start(): void {
    this.poller.start();
  }

  /** Stops polling and waits for the row in progress. */
  stop(): Promise<void> {
    return this.poller.stop();
  }

  /** Each attempt is a trace of its own: the request that asked for the opening has long had its answer. */
  private async attempt(row: PendingOpening): Promise<void> {
    const { tenantId, marketId, attempts, correlationId } = row;
    const work = async (): Promise<void> => {
      try {
        await this.options.retry.execute(row);
      } catch (failure) {
        const { logger } = this.options;
        const ids = { tenantId, marketId, attempts, correlationId };
        // The store has said why, once; this comes back at every claim.
        if (failure instanceof TenantNotReady) logger.warn(ids, "The tenant's schema is not ready; the opening waits and is claimed again when its lease ends");
        else logger.error({ ...ids, err: failure }, "Finishing an opening failed unexpectedly; it is claimed again when its lease ends");
        throw failure;
      }
    };
    // The span has to see the failure; the other rows go on without it.
    await inSpan("opening retry", { attributes: { "tenant.id": tenantId } }, work).catch(() => undefined);
  }

  /** One round of the loop. Returns the wait before the next one. */
  private async cycle(): Promise<number> {
    try {
      const { claimed } = await this.runOnce();
      this.storeFailures = 0;
      // A full batch means more is probably due.
      return claimed >= this.limits.batch ? 0 : this.options.intervalMs;
    } catch (error) {
      this.storeFailures += 1;
      this.options.logger.error({ err: error }, "The opening-retry worker could not claim or update pending openings");
      return growingDelay(this.options.intervalMs, this.storeFailures);
    }
  }
}
