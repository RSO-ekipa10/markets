import type { AutoCloseSettings } from "../../config.js";
import type { Logger, Store } from "../../usecases/ports.js";
import { TenantNotReady } from "../../usecases/errors.js";
import type { AroundClose } from "../../usecases/close-due-markets.js";
import { AUTO_CLOSE_BATCH } from "../../usecases/support.js";
import type { CloseDueMarketsUseCase } from "../../usecases/use-cases.js";
import { Poller, growingDelay } from "../poller.js";
import { inSpan } from "../tracing/span.js";

/** The longest single sleep, so that a changed AUTO_CLOSE_INTERVAL_MS is noticed this soon. */
export const AUTO_CLOSE_SLICE_MS = 5000;

/**
 * Gives the close of a market a trace of its own, in which its event is published too. It begins once there is a market
 * to close, so a run that finds none leaves no trace.
 */
export const traceClose: AroundClose = (tenantId, work) => inSpan("auto-close", { attributes: { "tenant.id": tenantId } }, work);

export interface AutoCloseWorkerOptions {
  readonly store: Store;
  readonly close: CloseDueMarketsUseCase;
  readonly logger: Logger;
  /** The settings in force, asked again and again: both can change while the service runs. */
  readonly settings: () => AutoCloseSettings;
  /** Markets per tenant and run. Default AUTO_CLOSE_BATCH. */
  readonly batchSize?: number;
}

export interface AutoCloseRunResult {
  readonly closed: number;
  /** Some tenant used up its batch, so the next run need not wait. */
  readonly more: boolean;
}

/**
 * The background loop that closes markets at their close time. A run visits every registered tenant, so the markets
 * stay the only record of what is due. Every instance runs it; which one closes a market is settled by the claim.
 * The kill switch is asked before each market, and so is a shutdown, which finishes the one in progress.
 */
export class AutoCloseWorker {
  private readonly poller = new Poller(() => this.cycle());
  /** How much of the pause has been slept; the first run does not wait. */
  private sleptMs = Number.POSITIVE_INFINITY;
  private more = false;
  private storeFailures = 0;
  private switchedOff = false;

  constructor(private readonly options: AutoCloseWorkerOptions) {}

  /** One run over all tenants. A tenant that fails is logged and the others go on. */
  async runOnce(): Promise<AutoCloseRunResult> {
    const { store, close, logger, batchSize = AUTO_CLOSE_BATCH } = this.options;
    this.noteSwitch();
    let closed = 0;
    let more = false;
    let failed = false;
    if (this.switchedOff) return { closed, more };
    const shouldStop = (): boolean => this.poller.stopping || !this.options.settings().enabled;

    for (const tenantId of await store.repositories.tenants.listIds()) {
      if (shouldStop()) break;
      try {
        const result = await close.execute({ tenantId, limit: batchSize, shouldStop });
        closed += result.closed;
        more ||= result.more;
        failed ||= result.failed > 0;
      } catch (error) {
        failed = true;
        // The store has said why, once; this comes back at every run.
        if (error instanceof TenantNotReady) continue;
        logger.error({ tenantId, err: error }, "The due markets of a tenant could not be closed; the other tenants go on");
      }
    }
    // A failure waits for the pause, even when another tenant has more to close: it would be retried without one.
    return { closed, more: more && !failed };
  }

  /** Starts polling in the background until stop(). */
  start(): void {
    this.poller.start();
  }

  /** Stops polling and waits for the market in progress. */
  stop(): Promise<void> {
    return this.poller.stop();
  }

  private noteSwitch(): void {
    const off = !this.options.settings().enabled;
    if (off === this.switchedOff) return;
    this.switchedOff = off;
    if (off) this.options.logger.warn({}, "AUTO_CLOSE_ENABLED is false: markets are not closed at their close time");
    else this.options.logger.info({}, "AUTO_CLOSE_ENABLED is true again: closing markets at their close time");
  }

  /** How long the pause between the last run and the next one is, by the settings of this moment. */
  private pauseMs(): number {
    const { intervalMs } = this.options.settings();
    if (this.storeFailures > 0) return growingDelay(intervalMs, this.storeFailures);
    return this.more ? 0 : intervalMs;
  }

  /** Runs when the pause is over. Returns the next piece of it to sleep. */
  private async cycle(): Promise<number> {
    if (this.sleptMs >= this.pauseMs()) {
      await this.attempt();
      this.sleptMs = 0;
    }
    const nap = Math.min(this.pauseMs() - this.sleptMs, AUTO_CLOSE_SLICE_MS);
    this.sleptMs += nap;
    return nap;
  }

  private async attempt(): Promise<void> {
    try {
      this.more = (await this.runOnce()).more;
      this.storeFailures = 0;
    } catch (error) {
      this.more = false;
      this.storeFailures += 1;
      this.options.logger.error({ err: error }, "The automatic close could not read the tenants");
    }
  }
}
