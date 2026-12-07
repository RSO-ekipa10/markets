import { AckPolicy, DeliverPolicy, jetstream, jetstreamManager } from "@nats-io/jetstream";
import type { ConsumerMessages } from "@nats-io/jetstream";
import { connect, nanos } from "@nats-io/transport-node";
import type { NatsConnection } from "@nats-io/transport-node";
import type { Logger } from "../../usecases/ports.js";
import type { ProvisionTenantUseCase } from "../../usecases/use-cases.js";
import { handleTenantCreatedMessage } from "./tenant-created-handler.js";

export const TENANTS_STREAM = "TENANTS";
/** The broker remembers how far this consumer has read under this name, across restarts of the service. */
export const CONSUMER_NAME = "markets";
export const TENANT_CREATED_FILTER = "chance.tenants.TenantCreated.*";

export type TenantCreatedConsumerOptions = {
  url: string;
  provision: ProvisionTenantUseCase;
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
 * Reads TenantCreated from the stream TENANTS through the durable pull consumer "markets": explicit acknowledgements,
 * every message from the first one on, so a tenant created before this service existed is not missed as long as the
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
  private readonly timing: Required<Pick<TenantCreatedConsumerOptions, "ackWaitMs" | "maxAckPending" | "redeliverDelayMs" | "retryDelayMs">>;

  constructor(private readonly options: TenantCreatedConsumerOptions) {
    this.timing = {
      ackWaitMs: options.ackWaitMs ?? 30_000,
      maxAckPending: options.maxAckPending ?? 10,
      redeliverDelayMs: options.redeliverDelayMs ?? 5000,
      retryDelayMs: options.retryDelayMs ?? 5000,
    };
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
        this.options.logger.warn({ stream: TENANTS_STREAM, durable: CONSUMER_NAME, err: error }, "The TenantCreated consumer failed; trying again");
      }
      if (!this.stopping) await this.pause(this.timing.retryDelayMs);
    }
  }

  private async connected(): Promise<NatsConnection> {
    if (this.connection === null || this.connection.isClosed()) {
      this.connection = await connect({ servers: this.options.url, name: "markets-consumer", maxReconnectAttempts: -1 });
    }
    return this.connection;
  }

  /** One round: declare the consumer, read messages until the iterator ends or throws. */
  private async readUntilInterrupted(): Promise<void> {
    const { provision, logger } = this.options;
    const { ackWaitMs, maxAckPending, redeliverDelayMs } = this.timing;
    const connection = await this.connected();

    await (await jetstreamManager(connection)).consumers.addOrUpdate(TENANTS_STREAM, {
      durable_name: CONSUMER_NAME,
      ack_policy: AckPolicy.Explicit,
      deliver_policy: DeliverPolicy.All,
      filter_subject: TENANT_CREATED_FILTER,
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
    // stop() may have run while the consumer was being set up, when there was nothing to stop yet.
    if (this.stopping) messages.stop();
    logger.info({ stream: TENANTS_STREAM, durable: CONSUMER_NAME, filter: TENANT_CREATED_FILTER }, "Reading TenantCreated events");

    try {
      for await (const message of messages) {
        const verdict = await handleTenantCreatedMessage(message.data, provision, logger);
        if (verdict === "ack") message.ack();
        else message.nak(redeliverDelayMs);
      }
    } finally {
      this.reading = null;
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
