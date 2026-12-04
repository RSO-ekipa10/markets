/** Longest wait after repeated failures, unless a caller picks another. */
export const DEFAULT_BACKOFF_CAP_MS = 30_000;

/** base * 2^failures, never above the cap. The exponent stops growing at 16 so the product stays finite. */
export function growingDelay(baseMs: number, failures: number, capMs: number = DEFAULT_BACKOFF_CAP_MS): number {
  return Math.min(capMs, baseMs * 2 ** Math.min(failures, 16));
}

/** What one cycle of a Poller reports: how long to wait before the next one. 0 starts the next cycle at once. */
export type Cycle = () => Promise<number>;

/**
 * Runs a cycle again and again until stopped. The cycle must catch its own errors and turn them into a delay; a throw
 * would end the loop. The wait between cycles is cut short by stop().
 */
export class Poller {
  private task: Promise<void> | null = null;
  private halted = false;
  private interruptNap: (() => void) | null = null;

  constructor(private readonly cycle: Cycle) {}

  get stopping(): boolean {
    return this.halted;
  }

  /** Does nothing while the loop already runs. */
  start(): void {
    if (this.task) return;
    this.halted = false;
    this.task = this.spin();
  }

  /** Lets the cycle in progress finish, then ends the loop. */
  async stop(): Promise<void> {
    this.halted = true;
    this.interruptNap?.();
    await this.task;
    this.task = null;
    this.halted = false;
  }

  private async spin(): Promise<void> {
    while (!this.halted) {
      const waitMs = await this.cycle();
      if (waitMs > 0 && !this.halted) await this.nap(waitMs);
    }
  }

  private nap(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => wakeUp(), ms);
      const wakeUp = (): void => {
        clearTimeout(timer);
        this.interruptNap = null;
        resolve();
      };
      this.interruptNap = wakeUp;
    });
  }
}
