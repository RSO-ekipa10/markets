import { DiscardPolicy, JetStreamApiCodes, JetStreamApiError, RetentionPolicy, StorageType, jetstream, jetstreamManager } from "@nats-io/jetstream";
import type { JetStreamClient } from "@nats-io/jetstream";
import { RequestError, connect, headers as messageHeaders, nanos } from "@nats-io/transport-node";
import type { NatsConnection } from "@nats-io/transport-node";
import { SUBJECT_PREFIX } from "../../domain/events.js";
import type { CloudEvent } from "../../domain/events.js";
import type { EventPublisher, Logger } from "../../usecases/ports.js";

export const STREAM_NAME = "MARKETS";

/** A message id seen again within this window is dropped by the broker; the relay may send an event twice after a crash. */
const DUPLICATE_WINDOW_MS = 2 * 60_000;

export type NatsPublisherOptions = {
  url: string;
  logger: Logger;
  /** How long the stream keeps messages. The relay deletes its published rows after the same time, so pass the one value to both. */
  maxAgeMs: number;
};

type Session = { connection: NatsConnection; streams: JetStreamClient };

/**
 * The most the stream takes of the broker's store, which all services share (1 GiB). The broker sets it aside when the
 * stream is made, so the streams together have to stay below the store.
 */
export const STREAM_MAX_BYTES = 192 * 1024 * 1024;

/**
 * The definition of the stream MARKETS; every connect brings the broker's copy to it. A full stream refuses new events
 * instead of dropping old ones that a consumer may not have read; the refused ones wait in the outbox.
 */
export const streamConfig = (maxAgeMs: number) => ({
  name: STREAM_NAME,
  subjects: [`${SUBJECT_PREFIX}.>`],
  retention: RetentionPolicy.Limits,
  storage: StorageType.File,
  max_age: nanos(maxAgeMs),
  max_bytes: STREAM_MAX_BYTES,
  discard: DiscardPolicy.New,
  duplicate_window: nanos(DUPLICATE_WINDOW_MS),
});

const isStreamMissing = (error: unknown): boolean =>
  error instanceof JetStreamApiError && error.apiError().err_code === JetStreamApiCodes.StreamNotFound;

/** Nobody took the message: the broker has no stream for it. The client words that as "jetstream is not enabled" and keeps the reason as the cause. */
const nobodyListens = (error: unknown): boolean => error instanceof Error && error.cause instanceof RequestError && error.cause.isNoResponders();

/**
 * Publishes to the JetStream stream MARKETS. It connects when it is first needed and again after the connection was
 * lost, so the service starts and serves while the broker is down and the events wait in the outbox. Each new
 * connection creates the stream or updates it to the settings in this file; a shorter max age makes the broker drop the
 * older messages. The client restores a lost connection by itself, also to a broker that came back without its data, so
 * a publish that finds no stream ends the connection, and the next one makes the stream again.
 */
export class NatsEventPublisher implements EventPublisher {
  private session: Session | null = null;
  private connecting: Promise<Session> | null = null;

  constructor(private readonly options: NatsPublisherOptions) {}

  async publish(subject: string, event: CloudEvent<unknown>, messageId: string, headers: Readonly<Record<string, string>> = {}): Promise<void> {
    const session = await this.acquire();
    const sent = messageHeaders();
    for (const [name, value] of Object.entries(headers)) sent.set(name, value);
    try {
      await session.streams.publish(subject, new TextEncoder().encode(JSON.stringify(event)), { msgID: messageId, headers: sent });
    } catch (error) {
      if (nobodyListens(error) || isStreamMissing(error)) await this.forget(session);
      throw error;
    }
  }

  /** Connects and prepares the stream now, for the start of the process; a later publish does the same on demand. */
  async ready(): Promise<void> {
    await this.acquire();
  }

  /** Sends what is still queued and closes the connection. */
  async close(): Promise<void> {
    const { session } = this;
    this.session = null;
    if (session !== null && !session.connection.isClosed()) await session.connection.drain();
  }

  /** Closes a session that is of no more use. Another publish may have replaced it already; the newer one stays. */
  private async forget(session: Session): Promise<void> {
    if (this.session === session) this.session = null;
    await session.connection.close().catch(() => undefined);
  }

  private acquire(): Promise<Session> {
    if (this.session !== null && !this.session.connection.isClosed()) return Promise.resolve(this.session);
    this.connecting ??= this.open().finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  private async open(): Promise<Session> {
    const { url, logger, maxAgeMs } = this.options;
    const connection = await connect({ servers: url, name: "markets", maxReconnectAttempts: -1 });
    try {
      const manager = await jetstreamManager(connection);
      const config = streamConfig(maxAgeMs);
      try {
        await manager.streams.update(STREAM_NAME, config);
      } catch (error) {
        if (!isStreamMissing(error)) throw error;
        await manager.streams.add(config);
      }
      logger.info({ stream: STREAM_NAME }, "Connected to NATS and prepared the stream");
      this.session = { connection, streams: jetstream(connection) };
      return this.session;
    } catch (error) {
      await connection.close().catch(() => undefined);
      throw error;
    }
  }
}
