import { LINK_KEPT_AFTER_END_MS } from "../../domain/share-link.js";
import type { Clock, EventPublisher, Logger, OutboxRepository, OutboxRow, Store } from "../../usecases/ports.js";
import { Poller, growingDelay } from "../poller.js";
import { inboxRetentionFor } from "../retention.js";
import { publishInTrace } from "../tracing/events.js";

export interface RelayOptions {
  readonly store: Store;
  readonly publisher: EventPublisher;
  readonly clock: Clock;
  readonly logger: Logger;
  /** Wait between polls when the outbox is empty. */
  readonly pollMs: number;
  /** The broker's max age in milliseconds (STREAM_MAX_AGE_DAYS): a published row is kept this long. */
  readonly streamMaxAgeMs: number;
  /** Rows read per poll. Default 50. */
  readonly batchSize?: number;
  /** Upper bound of the wait after failures. Default 30 s. */
  readonly maxBackoffMs?: number;
  /** How long an inbox entry is kept. Default: the max age and a day. */
  readonly inboxRetentionMs?: number;
  /** Old rows, entries and links are deleted at most this often. Default 1 hour. */
  readonly purgeEveryMs?: number;
}

export interface RunResult {
  readonly published: number;
  readonly failed: boolean;
}

const DEFAULTS = { batchSize: 50, maxBackoffMs: 30_000, purgeEveryMs: 3_600_000 } as const;

/**
 * The outbox relay (ADR-031). Each poll takes the relay lock, reads a batch of unsent rows, publishes them oldest
 * first and marks each one on its own, so no transaction stays open while the broker is slow. The age is the clock of the
 * replica that made the change, so a reader goes by the market's version and not by the order. The first failure ends the batch, counts an attempt on that row
 * and makes the relay back off. Delivery is at least once (a crash between the publish and the mark publishes the row
 * again): the event id is the deduplication id on the broker and in every consumer. Between polls it also removes published
 * rows, old inbox entries and share links that ended long ago, at most once per purge interval.
 */
export class OutboxRelay {
  private readonly poller = new Poller(() => this.cycle());
  private readonly limits: {
    batch: number;
    backoffCap: number;
    keepOutbox: number;
    keepInbox: number;
    purgeGap: number;
  };
  private failureStreak = 0;
  private purgedAt: number | null = null;

  constructor(private readonly options: RelayOptions) {
    const { streamMaxAgeMs } = options;
    this.limits = {
      batch: options.batchSize ?? DEFAULTS.batchSize,
      backoffCap: options.maxBackoffMs ?? DEFAULTS.maxBackoffMs,
      keepOutbox: streamMaxAgeMs,
      keepInbox: options.inboxRetentionMs ?? inboxRetentionFor(streamMaxAgeMs),
      purgeGap: options.purgeEveryMs ?? DEFAULTS.purgeEveryMs,
    };
  }

  /** One poll: under the relay lock, reads a batch and publishes it until the first failure. */
  async runOnce(): Promise<RunResult> {
    const result = await this.options.store.withRelayLock(async (outbox) => {
      const batch = await outbox.claimBatch(this.limits.batch);
      let sent = 0;
      for (const row of batch) {
        const delivered = await this.deliver(outbox, row);
        if (!delivered) break;
        sent += 1;
      }
      return { published: sent, failed: sent < batch.length };
    });
    // Null: another instance is publishing.
    return result ?? { published: 0, failed: false };
  }

  /**
   * Deletes published outbox rows, old inbox entries and share links that ended long ago, unless the last attempt is
   * less than purgeEveryMs ago (the first call always runs). Returns how many outbox rows went. The attempt counts even
   * when it fails, so a store that is down is not asked at every poll. Each delete fails on its own: the others still run.
   */
  async purgeIfDue(): Promise<number> {
    const now = this.options.clock.now().getTime();
    const { keepOutbox, keepInbox, purgeGap } = this.limits;
    if (this.purgedAt !== null && now - this.purgedAt < purgeGap) return 0;
    this.purgedAt = now;
    const { outbox, inbox, shareLinkIndex } = this.options.store.repositories;

    const fromOutbox = await this.purge("published events from the outbox", () => outbox.purgePublished(new Date(now - keepOutbox)));
    await this.purge("old entries of the inbox", () => inbox.purge(new Date(now - keepInbox)));
    await this.purge("share links that ended long ago", () => shareLinkIndex.purgeEnded(new Date(now - LINK_KEPT_AFTER_END_MS)));
    return fromOutbox;
  }

  /** Starts polling in the background until stop(). */
  start(): void {
    this.poller.start();
  }

  /** Stops polling and waits for the poll in progress. */
  stop(): Promise<void> {
    return this.poller.stop();
  }

  /** Publishes one row, in the trace that wrote it, and records the result on it. False when the broker refused it. */
  private async deliver(outbox: OutboxRepository, row: OutboxRow): Promise<boolean> {
    try {
      await publishInTrace(row, (headers) => this.options.publisher.publish(row.subject, row.payload, row.id, headers));
    } catch (refusal) {
      await outbox.markFailed(row.id, refusal instanceof Error ? refusal.message : String(refusal));
      this.options.logger.warn({ eventId: row.id, subject: row.subject, attempts: row.attempts + 1, err: refusal }, "Publishing an event failed");
      return false;
    }
    await outbox.markPublished(row.id, this.options.clock.now());
    return true;
  }

  /** One round of the loop: a poll, then housekeeping. Returns the wait before the next round. */
  private async cycle(): Promise<number> {
    const wait = await this.pollSafely();
    if (!this.poller.stopping) await this.purgeIfDue();
    return wait;
  }

  private async pollSafely(): Promise<number> {
    let result: RunResult;
    try {
      result = await this.runOnce();
    } catch (trouble) {
      this.options.logger.error({ err: trouble }, "The outbox relay could not read the outbox");
      return this.backOff();
    }
    if (result.failed) return this.backOff();
    this.failureStreak = 0;
    // A full batch means more is probably waiting.
    return result.published >= this.limits.batch ? 0 : this.options.pollMs;
  }

  /** Runs one delete and returns how many rows went: none when it failed. */
  private async purge(what: string, run: () => Promise<number>): Promise<number> {
    try {
      const count = await run();
      if (count > 0) this.options.logger.info({ purged: count }, `Deleted ${what}`);
      return count;
    } catch (trouble) {
      this.options.logger.warn({ err: trouble }, `The outbox relay could not delete ${what}`);
      return 0;
    }
  }

  /** Counts a failure and gives the wait: exponential, capped, with jitter between half and the whole. */
  private backOff(): number {
    this.failureStreak += 1;
    const ceiling = growingDelay(this.options.pollMs, this.failureStreak, this.limits.backoffCap);
    return Math.round(ceiling * (0.5 + Math.random() / 2));
  }
}
