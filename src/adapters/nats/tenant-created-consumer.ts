import { AckPolicy, DeliverPolicy, JetStreamApiCodes, JetStreamApiError, jetstream, jetstreamManager } from "@nats-io/jetstream";
import type { ConsumerMessages, JsMsg } from "@nats-io/jetstream";
import { connect, nanos } from "@nats-io/transport-node";
import type { NatsConnection } from "@nats-io/transport-node";
import type { Logger } from "../../usecases/ports.js";
import type { TenantEventUseCases } from "./tenant-created-handler.js";
import { handleTenantMessage } from "./tenant-created-handler.js";

export const TENANTS_STREAM = "TENANTS";
/** The broker remembers how far this consumer has read under this name, across restarts of the service. */
export const CONSUMER_NAME = "markets";
export const TENANT_EVENT_FILTERS = [
  "chance.tenants.TenantCreated.*",
  "chance.tenants.TenantSuspended.*",
  "chance.tenants.TenantReactivated.*",
] as const;

// The client itself waits 20 s for a broker that says nothing, and the service is not ready before the first attempt has ended.
const CONNECTION_WAIT_MS = 3000;

export type TenantCreatedConsumerOptions = TenantEventUseCases & {
  url: string;
  logger: Logger;
  /** How long the broker waits for an acknowledgement before it delivers a message again. Default 30 s. */
  ackWaitMs?: number;
  /** Most unacknowledged messages the broker allows, so that one event that keeps failing does not hold the others back. Default 10. */
  maxAckPending?: number;
  /** Pause before a message is delivered again after the use case failed. Default 5 s. */
  redeliverDelayMs?: number;
  /** Pause before the consumer tries again after a failure, or while the stream TENANTS does not exist. Default 5 s. */
  retryDelayMs?: number;
};

/**
 * The trace that a message names in its header: null without the header, with more than one, or when the client cannot
 * read what somebody has put there. The event is as good as any other, and an error here would end the loop: the message
 * would come again for ever and hold up those behind it.
 */
export function traceparentOf(message: Pick<JsMsg, "headers">): string | null {
  try {
    const [value, ...others] = message.headers?.values("traceparent") ?? [];
    return value === undefined || others.length > 0 ? null : value;
  } catch {
    return null;
  }
}

const streamMissing = (error: unknown): boolean => error instanceof JetStreamApiError && error.apiError().err_code === JetStreamApiCodes.StreamNotFound;

/** The broker is there and does not take what this version asks for. With a 5xx it is only busy or still starting. */
const isRefusal = (error: unknown): boolean => error instanceof JetStreamApiError && !streamMissing(error) && error.apiError().code < 500;

/**
 * Reads TenantCreated, TenantSuspended and TenantReactivated from the stream TENANTS through the durable pull consumer
 * "markets": explicit acknowledgements, every message from the first one on, so a tenant created before this service existed is not missed as long as the
 * stream still holds its event. The consumer is declared at every connect, which also brings an existing one to the
 * settings in this file.
 *
 * The service starts and serves without this loop. A broker that is down, a stream that does not exist yet (the
 * tenants service may start later) or any other failure is logged, and the loop tries again after `retryDelayMs`.
 * Messages are handled one at a time, in order. stop() lets the message in hand finish.
 */
export class TenantCreatedConsumer {
  private connection: NatsConnection | null = null;
  private loop: Promise<void> | null = null;
  private stopping = false;
  private reading: ConsumerMessages | null = null;
  private cutPauseShort: (() => void) | null = null;
  /** Of the attempts so far; null until the first has ended. */
  private outcome: "read" | "refused" | "failed" | null = null;
  private readonly timing: Required<Pick<TenantCreatedConsumerOptions, "ackWaitMs" | "maxAckPending" | "redeliverDelayMs" | "retryDelayMs">>;

  constructor(private readonly options: TenantCreatedConsumerOptions) {
    this.timing = {
      ackWaitMs: options.ackWaitMs ?? 30_000,
      maxAckPending: options.maxAckPending ?? 10,
      redeliverDelayMs: options.redeliverDelayMs ?? 5000,
      retryDelayMs: options.retryDelayMs ?? 5000,
    };
  }

  /** Whether the first attempt to read has ended, in whatever way. Until then nobody knows that the broker does not refuse. */
  tried(): boolean {
    return this.outcome !== null;
  }

  /**
   * The durable, once the broker has refused it since the start and it has not read once: a fault of this version, which
   * must not take the place of one that reads. After it has read it stays out of this, whatever comes later.
   */
  refused(): string[] {
    return this.outcome === "refused" ? [CONSUMER_NAME] : [];
  }

  /** Starts reading in the background and returns at once. Does nothing when it already runs. */
  start(): void {
    if (this.loop !== null) return;
    this.stopping = false;
    this.loop = this.keepReading();
  }

  /** Stops reading, waits for the message in hand and closes the connection. */
  async stop(): Promise<void> {
    this.stopping = true;
    this.cutPauseShort?.();
    this.reading?.stop();
    await this.loop;
    this.loop = null;
    const { connection } = this;
    this.connection = null;
    if (connection !== null && !connection.isClosed()) await connection.drain().catch(() => undefined);
  }

  private async keepReading(): Promise<void> {
    while (!this.stopping) {
      try {
        await this.readUntilInterrupted();
      } catch (error) {
        if (isRefusal(error) && this.outcome !== "read") this.outcome = "refused";
        this.outcome ??= "failed";
        this.options.logger.warn({ stream: TENANTS_STREAM, durable: CONSUMER_NAME, err: error }, "The tenant events consumer failed; trying again");
      }
      if (!this.stopping) await this.pause(this.timing.retryDelayMs);
    }
  }

  private async connected(): Promise<NatsConnection> {
    if (this.connection === null || this.connection.isClosed()) {
      this.connection = await connect({ servers: this.options.url, name: "markets-consumer", maxReconnectAttempts: -1, timeout: CONNECTION_WAIT_MS });
    }
    return this.connection;
  }

  /** One round: declare the consumer, read messages until the iterator ends or throws. */
  private async readUntilInterrupted(): Promise<void> {
    const { provision, changeStatus, logger } = this.options;
    const { ackWaitMs, maxAckPending, redeliverDelayMs } = this.timing;
    const connection = await this.connected();

    await (await jetstreamManager(connection)).consumers.addOrUpdate(TENANTS_STREAM, {
      durable_name: CONSUMER_NAME,
      ack_policy: AckPolicy.Explicit,
      deliver_policy: DeliverPolicy.All,
      filter_subjects: [...TENANT_EVENT_FILTERS],
      ack_wait: nanos(ackWaitMs),
      max_ack_pending: maxAckPending,
      max_deliver: -1,
    });
    const consumer = await jetstream(connection).consumers.get(TENANTS_STREAM, CONSUMER_NAME);
    // With abort_on_missing_resource the iterator throws when the stream or this consumer is deleted while reading
    // (the tenants service recreating its stream, an operator, lost broker storage), instead of waiting for a consumer
    // that nobody makes again. The caller logs that and the next round declares the consumer anew.
    // One message is fetched at a time, so that a stop leaves nothing taken and unacknowledged except the message in hand.
    const messages = await consumer.consume({ max_messages: 1, abort_on_missing_resource: true });
    this.reading = messages;
    void this.endWhenNobodyAnswers(messages);
    // stop() may have run while the consumer was being set up, when there was nothing to stop yet.
    if (this.stopping) messages.stop();
    this.outcome = "read";
    logger.info({ stream: TENANTS_STREAM, durable: CONSUMER_NAME, filters: TENANT_EVENT_FILTERS }, "Reading tenant events");

    try {
      for await (const message of messages) {
        const verdict = await handleTenantMessage({ data: message.data, subject: message.subject, traceparent: traceparentOf(message) }, { provision, changeStatus }, logger);
        if (verdict === "ack") message.ack();
        else message.nak(redeliverDelayMs);
      }
    } finally {
      this.reading = null;
    }
  }

  /**
   * A consumer that vanished while a message was handled is not there for the next request. The client then asks again at
   * once and for ever, and each answer passes for a sign of life; so the reading ends here and the loop makes it again.
   */
  private async endWhenNobodyAnswers(messages: ConsumerMessages): Promise<void> {
    for await (const { type } of messages.status()) {
      if (type === "no_responders") messages.stop(new Error("Nobody answers for the consumer; it is gone"));
    }
  }

  private pause(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        this.cutPauseShort = null;
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.cutPauseShort = done;
    });
  }
}
