import { AckPolicy, DeliverPolicy, DiscardPolicy, JetStreamApiCodes, JetStreamApiError, RetentionPolicy, StorageType, jetstream, jetstreamManager } from "@nats-io/jetstream";
import type { JetStreamClient, JetStreamManager } from "@nats-io/jetstream";
import { connect, headers, nanos } from "@nats-io/transport-node";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import type { NatsConnection } from "@nats-io/transport-node";
import { trace } from "@opentelemetry/api";
import { GenericContainer, Wait } from "testcontainers";
import type { StartedTestContainer } from "testcontainers";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { NatsEventPublisher, STREAM_MAX_BYTES, STREAM_NAME } from "../../src/adapters/nats/nats-event-publisher.js";
import { CONSUMER_NAME, TENANTS_STREAM, TENANT_EVENT_FILTERS, TenantCreatedConsumer } from "../../src/adapters/nats/tenant-created-consumer.js";
import { streamMaxAgeMs } from "../../src/adapters/retention.js";
import { startTracing } from "../../src/adapters/tracing/tracing.js";
import { EVENT_SOURCE, eventSubject, eventType, marketSubject } from "../../src/domain/events.js";
import type { CloudEvent } from "../../src/domain/events.js";
import { TENANT_CREATED_TYPE, TENANT_REACTIVATED_TYPE, TENANT_SUSPENDED_TYPE } from "../../src/domain/tenant.js";
import type { TenantCreatedNotice, TenantStatusNotice } from "../../src/domain/tenant.js";
import type { ChangeTenantStatusResult, ChangeTenantStatusUseCase, ProvisionTenantResult, ProvisionTenantUseCase } from "../../src/usecases/use-cases.js";
import { RecordingLogger, TENANT_A, TENANT_B } from "../support/fakes.js";

// Needs a running Docker daemon: `npm run test:integration`. The calls to the broker are what the adapters consist of,
// so these tests run against a real NATS server with JetStream.

let container: StartedTestContainer;
let url: string;
let connection: NatsConnection;
let manager: JetStreamManager;
let streams: JetStreamClient;

beforeAll(async () => {
  container = await new GenericContainer("nats:2.15.2-alpine")
    .withCommand(["--jetstream"])
    .withExposedPorts(4222)
    .withWaitStrategy(Wait.forLogMessage(/Server is ready/))
    .start();
  url = `nats://${container.getHost()}:${String(container.getMappedPort(4222))}`;
  connection = await connect({ servers: url, waitOnFirstConnect: true });
  manager = await jetstreamManager(connection);
  streams = jetstream(connection);
}, 180_000);

afterAll(async () => {
  await connection?.drain().catch(() => undefined);
  await container?.stop();
});

async function waitUntil(condition: () => boolean | Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error("the condition did not hold in time");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const isMissing = (error: unknown): boolean => error instanceof JetStreamApiError && error.apiError().err_code === JetStreamApiCodes.StreamNotFound;

async function deleteStream(name: string): Promise<void> {
  try {
    await manager.streams.delete(name);
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
}

/** The stream of the tenants service, as it creates it. */
const createTenantsStream = (): Promise<unknown> =>
  manager.streams.add({ name: TENANTS_STREAM, subjects: ["chance.tenants.>"], retention: RetentionPolicy.Limits, storage: StorageType.File });

const bytes = (value: unknown): Uint8Array => new TextEncoder().encode(typeof value === "string" ? value : JSON.stringify(value));

// A max age other than the default shows that the configured value is the one that reaches the stream.
const MAX_AGE_MS = streamMaxAgeMs(45);

const marketClosed = (id: string, tenantId = TENANT_A): CloudEvent<unknown> => ({
  specversion: "1.0",
  id,
  source: EVENT_SOURCE,
  type: eventType("MarketClosed"),
  subject: marketSubject("018f3c1e-7a00-7000-8000-000000000123"),
  time: "2026-11-01T10:00:00.000Z",
  datacontenttype: "application/json",
  tenantid: tenantId,
  correlationid: "corr-1",
  causationid: "req-1",
  data: { marketId: "018f3c1e-7a00-7000-8000-000000000123", version: 3, closedAt: "2026-11-01T10:00:00.000Z", closedBy: "admin-1" },
});

describe("NatsEventPublisher", () => {
  const logger = new RecordingLogger();
  let publisher: NatsEventPublisher;
  const publisherWith = (maxAgeMs = MAX_AGE_MS, address = url): NatsEventPublisher => (publisher = new NatsEventPublisher({ url: address, logger, maxAgeMs }));

  beforeEach(async () => {
    logger.lines.length = 0;
    await deleteStream(STREAM_NAME);
    publisherWith();
  });
  afterEach(async () => {
    await publisher.close();
  });

  it("creates the stream MARKETS with the configured max age and its share of the store when it connects", async () => {
    await publisher.ready();

    const { config, state } = await manager.streams.info(STREAM_NAME);
    expect(config).toMatchObject({
      name: "MARKETS",
      subjects: ["chance.markets.>"],
      retention: RetentionPolicy.Limits,
      storage: StorageType.File,
      max_age: nanos(MAX_AGE_MS),
      duplicate_window: nanos(120_000),
      max_bytes: 201_326_592,
      discard: DiscardPolicy.New,
    });
    expect(state.messages).toBe(0);
  });

  it("brings a stream that exists to the configured max age and keeps its messages", async () => {
    await publisherWith(streamMaxAgeMs(30)).ready();
    await publisher.publish(eventSubject("MarketClosed", TENANT_A), marketClosed("018f3c1e-7a00-7000-8000-000000000e01"), "018f3c1e-7a00-7000-8000-000000000e01");
    await publisher.close();

    await publisherWith(MAX_AGE_MS).ready();

    const { config, state } = await manager.streams.info(STREAM_NAME);
    expect(config.max_age).toBe(nanos(MAX_AGE_MS));
    expect(state.messages).toBe(1);
  });

  it("gives a stream from before the size limit that limit, and keeps its messages", async () => {
    await manager.streams.add({ name: STREAM_NAME, subjects: ["chance.markets.>"], retention: RetentionPolicy.Limits, storage: StorageType.File });
    await streams.publish(eventSubject("MarketClosed", TENANT_A), bytes({}));

    await publisher.ready();

    const { config, state } = await manager.streams.info(STREAM_NAME);
    expect(config).toMatchObject({ max_bytes: STREAM_MAX_BYTES, discard: DiscardPolicy.New });
    expect(state.messages).toBe(1);
  });

  it("rejects an event the full stream has no room for, keeps the older ones and delivers it once there is room", async () => {
    const [first, second] = ["018f3c1e-7a00-7000-8000-000000000e10", "018f3c1e-7a00-7000-8000-000000000e11"] as const;
    const publish = (id: string) => publisher.publish(eventSubject("MarketClosed", TENANT_A), marketClosed(id), id);
    await publish(first);
    const { state } = await manager.streams.info(STREAM_NAME);
    await manager.streams.update(STREAM_NAME, { max_bytes: state.bytes + 10 });

    await expect(publish(second)).rejects.toThrow("maximum bytes exceeded");
    expect((await manager.streams.getMessage(STREAM_NAME, { seq: 1 }))?.header.get("Nats-Msg-Id")).toBe(first);

    await manager.streams.update(STREAM_NAME, { max_bytes: STREAM_MAX_BYTES });
    await publish(second);
    expect((await manager.streams.info(STREAM_NAME)).state.messages).toBe(2);
  });

  it("makes a stream that has vanished again at the next publish, over one new connection however many publishes failed", async () => {
    const publish = (n: number) => {
      const id = `018f3c1e-7a00-7000-8000-000000000e2${String(n)}`;
      return publisher.publish(eventSubject("MarketClosed", TENANT_A), marketClosed(id), id);
    };
    await publish(0);
    await deleteStream(STREAM_NAME);
    logger.lines.length = 0;

    const failed = await Promise.allSettled([1, 2, 3].map(publish));
    expect(failed.map(({ status }) => status)).toEqual(["rejected", "rejected", "rejected"]);
    await Promise.all([1, 2, 3].map(publish));

    expect((await manager.streams.info(STREAM_NAME)).state.messages).toBe(3);
    expect(logger.messages("info")).toEqual(["Connected to NATS and prepared the stream"]);
  });

  it("publishes the event as JSON on its subject and stores a repeated message id once", async () => {
    const event = marketClosed("018f3c1e-7a00-7000-8000-000000000e02", TENANT_B);
    const subject = eventSubject("MarketClosed", TENANT_B);

    const traceparent = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01";
    await publisher.publish(subject, event, event.id, { traceparent });
    await publisher.publish(subject, event, event.id);

    const { state } = await manager.streams.info(STREAM_NAME);
    expect(state.messages).toBe(1);
    const stored = await manager.streams.getMessage(STREAM_NAME, { seq: 1 });
    expect(stored?.subject).toBe(`chance.markets.MarketClosed.${TENANT_B}`);
    expect(stored?.json()).toEqual(event);
    expect(stored?.header.get("Nats-Msg-Id")).toBe(event.id);
    expect(stored?.header.get("traceparent")).toBe(traceparent);
  });

  it("keeps the events of two ids apart", async () => {
    await publisher.publish(eventSubject("MarketClosed", TENANT_A), marketClosed("018f3c1e-7a00-7000-8000-000000000e03"), "018f3c1e-7a00-7000-8000-000000000e03");
    await publisher.publish(eventSubject("MarketClosed", TENANT_A), marketClosed("018f3c1e-7a00-7000-8000-000000000e04"), "018f3c1e-7a00-7000-8000-000000000e04");

    expect((await manager.streams.info(STREAM_NAME)).state.messages).toBe(2);
  });

  it("connects again on the next publish after the connection was closed", async () => {
    await publisher.ready();
    await publisher.close();

    await publisher.publish(eventSubject("MarketClosed", TENANT_A), marketClosed("018f3c1e-7a00-7000-8000-000000000e05"), "018f3c1e-7a00-7000-8000-000000000e05");

    expect((await manager.streams.info(STREAM_NAME)).state.messages).toBe(1);
  });

  it("opens one connection when several publishes start together", async () => {
    const connects = (): number => logger.messages("info").filter((message) => message === "Connected to NATS and prepared the stream").length;
    const before = connects();

    await Promise.all(
      [6, 7, 8].map((n) => publisher.publish(eventSubject("MarketClosed", TENANT_A), marketClosed(`018f3c1e-7a00-7000-8000-000000000e0${String(n)}`), `018f3c1e-7a00-7000-8000-000000000e0${String(n)}`)),
    );

    expect((await manager.streams.info(STREAM_NAME)).state.messages).toBe(3);
    expect(connects() - before).toBe(1);
  });

  it("rejects while the broker cannot be reached, so that the event stays in the outbox", async () => {
    const unreachable = publisherWith(MAX_AGE_MS, "nats://127.0.0.1:1");

    await expect(unreachable.publish(eventSubject("MarketClosed", TENANT_A), marketClosed("018f3c1e-7a00-7000-8000-000000000e09"), "x")).rejects.toThrow();
    await expect(unreachable.ready()).rejects.toThrow();
  });
});

/** Stands in for the use case: records what it is given, and can fail or wait on demand. */
class Provisioning implements ProvisionTenantUseCase {
  readonly notices: TenantCreatedNotice[] = [];
  /** The trace each of them was handled in. */
  readonly traces: (string | undefined)[] = [];
  failures = 0;
  gate: Promise<void> | null = null;
  async execute(notice: TenantCreatedNotice): Promise<ProvisionTenantResult> {
    this.notices.push(notice);
    this.traces.push(trace.getActiveSpan()?.spanContext().traceId);
    if (this.failures > 0) {
      this.failures -= 1;
      throw new Error("database is down");
    }
    await this.gate;
    return "provisioned";
  }
}

/** Stands in for the status use case: records what it is given. */
class StatusChanges implements ChangeTenantStatusUseCase {
  readonly notices: TenantStatusNotice[] = [];
  execute(notice: TenantStatusNotice): Promise<ChangeTenantStatusResult> {
    this.notices.push(notice);
    return Promise.resolve("applied");
  }
}

describe("TenantCreatedConsumer", () => {
  const logger = new RecordingLogger();
  let provisioning: Provisioning;
  let statusChanges: StatusChanges;
  let consumer: TenantCreatedConsumer;
  const startConsumer = (options: { ackWaitMs?: number; redeliverDelayMs?: number; retryDelayMs?: number } = {}): void => {
    consumer = new TenantCreatedConsumer({ url, provision: provisioning, changeStatus: statusChanges, logger, redeliverDelayMs: 50, retryDelayMs: 100, ...options });
    consumer.start();
  };

  const event = (id: string, tenantId: string, changes: Record<string, unknown> = {}): Record<string, unknown> => ({
    specversion: "1.0",
    id,
    source: "/chance/tenants",
    type: TENANT_CREATED_TYPE,
    subject: `tenant/${tenantId}`,
    time: "2026-11-01T10:00:00.000Z",
    datacontenttype: "application/json",
    tenantid: tenantId,
    correlationid: "corr-1",
    causationid: "req-1",
    data: { tenantId, name: "Acme", slug: "acme", createdAt: "2026-11-01T10:00:00.000Z" },
    ...changes,
  });
  const publish = (body: unknown, tenantId = TENANT_A, name = "TenantCreated") =>
    streams.publish(`chance.tenants.${name}.${tenantId}`, bytes(body), { msgID: typeof body === "object" && body !== null && "id" in body ? String(body.id) : undefined });
  const eventIdsSeen = (): string[] => provisioning.notices.map((notice) => notice.eventId);
  const pendingAtBroker = async (): Promise<number> => {
    const info = await manager.consumers.info(TENANTS_STREAM, CONSUMER_NAME);
    return info.num_pending + info.num_ack_pending;
  };

  const E1 = "018f3c1e-7a00-7000-8000-000000000f01";
  const E2 = "018f3c1e-7a00-7000-8000-000000000f02";
  const E3 = "018f3c1e-7a00-7000-8000-000000000f03";

  beforeEach(async () => {
    logger.lines.length = 0;
    await deleteStream(TENANTS_STREAM);
    await createTenantsStream();
    provisioning = new Provisioning();
    statusChanges = new StatusChanges();
  });
  afterEach(async () => {
    await consumer?.stop();
  });

  it("declares the durable consumer, reads the events that were there before it started and acknowledges them", async () => {
    await publish(event(E1, TENANT_A));
    await publish(event(E2, TENANT_B), TENANT_B);

    startConsumer();
    await waitUntil(() => provisioning.notices.length === 2);
    await waitUntil(async () => (await pendingAtBroker()) === 0);

    expect(provisioning.notices).toEqual([
      { eventId: E1, eventType: TENANT_CREATED_TYPE, tenantId: TENANT_A, correlationId: "corr-1", name: "Acme" },
      { eventId: E2, eventType: TENANT_CREATED_TYPE, tenantId: TENANT_B, correlationId: "corr-1", name: "Acme" },
    ]);
    const { config } = await manager.consumers.info(TENANTS_STREAM, CONSUMER_NAME);
    expect(config).toMatchObject({
      durable_name: "markets",
      ack_policy: AckPolicy.Explicit,
      deliver_policy: DeliverPolicy.All,
      filter_subjects: [...TENANT_EVENT_FILTERS],
      max_deliver: -1,
      max_ack_pending: 10,
    });
  });

  it("brings a consumer declared by an older version, with the one filter TenantCreated.*, to the settings of the service", async () => {
    await manager.consumers.add(TENANTS_STREAM, { durable_name: CONSUMER_NAME, ack_policy: AckPolicy.Explicit, ack_wait: nanos(5000), filter_subject: "chance.tenants.TenantCreated.*", max_ack_pending: 100 });

    startConsumer({ ackWaitMs: 20_000 });
    await publish(event(E1, TENANT_A));
    await waitUntil(() => provisioning.notices.length === 1);

    const { config } = await manager.consumers.info(TENANTS_STREAM, CONSUMER_NAME);
    expect(config).toMatchObject({ ack_wait: nanos(20_000), filter_subjects: [...TENANT_EVENT_FILTERS], max_ack_pending: 10 });
  });

  it("reads only the three tenant events it uses, and takes events that are published while it runs", async () => {
    startConsumer();
    await waitUntil(() => logger.messages("info").includes("Reading tenant events"));

    await publish({ ...event(E1, TENANT_A), type: "si.chance.tenants.MemberJoined.v1" }, TENANT_A, "MemberJoined");
    await publish(event(E2, TENANT_A));

    await waitUntil(() => provisioning.notices.length === 1);
    expect(eventIdsSeen()).toEqual([E2]);
    expect(logger.messages("warn")).toEqual([]);
  });

  it("hands TenantSuspended and TenantReactivated to the status use case, in order with the rest, and acknowledges them", async () => {
    const suspended = event(E2, TENANT_A, {
      type: TENANT_SUSPENDED_TYPE,
      data: { tenantId: TENANT_A, reason: "spam", statusVersion: 1, suspendedAt: "2026-11-01T11:00:00.000Z" },
    });
    const reactivated = event(E3, TENANT_A, {
      type: TENANT_REACTIVATED_TYPE,
      data: { tenantId: TENANT_A, statusVersion: 2, reactivatedAt: "2026-11-01T12:00:00.000Z" },
    });
    await publish(event(E1, TENANT_A));
    await publish(suspended, TENANT_A, "TenantSuspended");

    startConsumer();
    await waitUntil(() => statusChanges.notices.length === 1);
    await publish(reactivated, TENANT_A, "TenantReactivated");
    await waitUntil(() => statusChanges.notices.length === 2);
    await waitUntil(async () => (await pendingAtBroker()) === 0);

    expect(eventIdsSeen()).toEqual([E1]);
    expect(statusChanges.notices).toEqual([
      { eventId: E2, eventType: TENANT_SUSPENDED_TYPE, tenantId: TENANT_A, correlationId: "corr-1", status: "suspended", statusVersion: 1 },
      { eventId: E3, eventType: TENANT_REACTIVATED_TYPE, tenantId: TENANT_A, correlationId: "corr-1", status: "active", statusVersion: 2 },
    ]);
  });

  it("logs a poison message and acknowledges it, and goes on with the next one", async () => {
    await streams.publish(`chance.tenants.TenantCreated.${TENANT_A}`, bytes("{this is not json"));
    await publish(event(E1, TENANT_A, { specversion: "0.3" }));
    await publish(event(E2, TENANT_A));

    startConsumer();
    await waitUntil(() => provisioning.notices.length === 1);
    await waitUntil(async () => (await pendingAtBroker()) === 0);

    expect(eventIdsSeen()).toEqual([E2]);
    expect(logger.messages("warn").filter((message) => message?.startsWith("A message of the TENANTS stream"))).toHaveLength(2);
  });

  it("handles an event in the trace that its header names, and one with two or an unreadable one all the same", async () => {
    const tracing = await startTracing({ service: "markets", version: "test", endpoint: null, tenantOf: () => null, logger });
    const named = (...ids: string[]) => {
      const all = headers();
      for (const id of ids) all.append("traceparent", id.length === 32 ? `00-${id}-b7ad6b7169203331-01` : id);
      return { headers: all };
    };
    const [one, other] = ["0af7651916cd43dd8448eb211c80319c", "1".repeat(32)] as const;
    const subject = `chance.tenants.TenantCreated.${TENANT_A}`;
    await streams.publish(subject, bytes(event(E1, TENANT_A)), named(one));
    await streams.publish(subject, bytes(event(E2, TENANT_A)), named(one, other));
    await streams.publish(subject, bytes(event(E3, TENANT_A)), named("no trace"));

    startConsumer();
    await waitUntil(() => provisioning.notices.length === 3);
    await waitUntil(async () => (await pendingAtBroker()) === 0);
    await tracing.stop();

    expect(eventIdsSeen()).toEqual([E1, E2, E3]);
    expect(provisioning.traces).toEqual([one, undefined, undefined]);
  });

  it("is given a message again after the use case failed, and then acknowledges it", async () => {
    provisioning.failures = 1;
    await publish(event(E1, TENANT_A));

    startConsumer();
    await waitUntil(() => provisioning.notices.length === 2);
    await waitUntil(async () => (await pendingAtBroker()) === 0);

    expect(eventIdsSeen()).toEqual([E1, E1]);
  });

  it("handles messages one at a time, in order, and finishes the one in hand when it is stopped", async () => {
    let open: () => void = () => undefined;
    provisioning.gate = new Promise<void>((resolve) => (open = resolve));
    await publish(event(E1, TENANT_A));
    await publish(event(E2, TENANT_B), TENANT_B);
    startConsumer();
    await waitUntil(() => provisioning.notices.length === 1);

    let stopped = false;
    const stopping = consumer.stop().then(() => (stopped = true));
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(stopped).toBe(false);
    open();
    await stopping;

    expect(eventIdsSeen()).toEqual([E1]);
    // The message in hand was acknowledged; the one behind it was not taken.
    expect((await manager.consumers.info(TENANTS_STREAM, CONSUMER_NAME)).num_ack_pending).toBe(0);
  });

  it("shares the events with a second instance: each goes to one of the two, and both get some", async () => {
    const tenants = Array.from({ length: 20 }, (_, index) => `018f3c1e-7a00-7000-8000-0000000001${String(index).padStart(2, "0")}`);
    const eventIds = tenants.map((tenantId) => tenantId.replace("0000000001", "0000000002"));
    for (const [index, tenantId] of tenants.entries()) await publish(event(eventIds[index]!, tenantId), tenantId);
    // Neither finishes its first event before the other has one too.
    let open: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (open = resolve));
    const other = new Provisioning();
    provisioning.gate = other.gate = gate;
    const second = new TenantCreatedConsumer({ url, provision: other, changeStatus: statusChanges, logger, redeliverDelayMs: 50, retryDelayMs: 100 });

    startConsumer();
    second.start();
    try {
      await waitUntil(() => provisioning.notices.length === 1 && other.notices.length === 1);
      open();
      await waitUntil(async () => (await pendingAtBroker()) === 0);
    } finally {
      open();
      await second.stop();
    }

    const handled = [...provisioning.notices, ...other.notices];
    expect(handled.map(({ eventId }) => eventId).sort()).toEqual(eventIds);
    expect(handled.map(({ tenantId }) => tenantId).sort()).toEqual(tenants);
  });

  it("waits for a TENANTS stream that does not exist yet, and reads it once it does", async () => {
    await deleteStream(TENANTS_STREAM);

    startConsumer();
    await waitUntil(() => logger.messages("warn").includes("The tenant events consumer failed; trying again"));
    await createTenantsStream();
    await publish(event(E1, TENANT_A));

    await waitUntil(() => provisioning.notices.length === 1);
  });

  it("goes on reading after the TENANTS stream was deleted and created again", async () => {
    startConsumer();
    await publish(event(E1, TENANT_A));
    await waitUntil(() => provisioning.notices.length === 1);

    await deleteStream(TENANTS_STREAM);
    await createTenantsStream();
    await publish(event(E3, TENANT_B), TENANT_B);

    await waitUntil(() => provisioning.notices.length === 2, 20_000);
    expect(eventIdsSeen()).toEqual([E1, E3]);
  });

  it("declares a consumer again that vanished while an event was in hand, and reads the stream from its first event", async () => {
    let open: () => void = () => undefined;
    provisioning.gate = new Promise<void>((resolve) => (open = resolve));
    startConsumer();
    try {
      await publish(event(E1, TENANT_A));
      await waitUntil(() => provisioning.notices.length === 1);
      // Gone before the next message is asked for, so nobody answers that request.
      await manager.consumers.delete(TENANTS_STREAM, CONSUMER_NAME);
      await publish(event(E2, TENANT_B), TENANT_B);
    } finally {
      open();
    }

    await waitUntil(() => provisioning.notices.length === 3);
    await waitUntil(async () => (await pendingAtBroker()) === 0);
    expect(eventIdsSeen()).toEqual([E1, E1, E2]);
  });

  it("can be started again after it was stopped", async () => {
    startConsumer();
    await consumer.stop();
    await publish(event(E1, TENANT_A));

    consumer.start();

    await waitUntil(() => provisioning.notices.length === 1);
  });
});

describe("a broker that comes back without its data", () => {
  const logger = new RecordingLogger();
  let port: number;
  let broker: StartedTestContainer | undefined;

  // Always the same port, so that the clients find the new broker at the old address.
  const startEmpty = async (): Promise<void> => {
    broker = await new GenericContainer("nats:2.15.2-alpine")
      .withCommand(["--jetstream"])
      .withExposedPorts({ container: 4222, host: port })
      .withWaitStrategy(Wait.forLogMessage(/Server is ready/))
      .start();
  };
  /** The work of another service: makes the stream TENANTS and publishes the creation of a tenant. */
  const announceTenant = async (id: string, tenantId: string): Promise<void> => {
    const other = await connect({ servers: `nats://127.0.0.1:${port}`, waitOnFirstConnect: true });
    await (await jetstreamManager(other)).streams.add({ name: TENANTS_STREAM, subjects: ["chance.tenants.>"] });
    const notice = {
      specversion: "1.0", id, source: "/chance/tenants", type: TENANT_CREATED_TYPE, subject: `tenant/${tenantId}`, time: "2026-11-01T10:00:00.000Z",
      datacontenttype: "application/json", tenantid: tenantId, correlationid: "corr-1", causationid: "req-1",
      data: { tenantId, name: "Acme", slug: "acme", createdAt: "2026-11-01T10:00:00.000Z" },
    };
    await jetstream(other).publish(`chance.tenants.TenantCreated.${tenantId}`, bytes(notice));
    await other.close();
  };

  beforeAll(async () => {
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, resolve));
    port = (probe.address() as AddressInfo).port;
    await new Promise((resolve) => probe.close(resolve));
  });
  afterEach(async () => {
    await broker?.stop();
    broker = undefined;
  });

  it("gets the events and is read again without a restart of the service", async () => {
    const address = `nats://127.0.0.1:${port}`;
    const provisioning = new Provisioning();
    const publisher = new NatsEventPublisher({ url: address, logger, maxAgeMs: MAX_AGE_MS });
    const consumer = new TenantCreatedConsumer({ url: address, provision: provisioning, changeStatus: new StatusChanges(), logger, retryDelayMs: 100 });
    const publish = (id: string) => publisher.publish(eventSubject("MarketClosed", TENANT_A), marketClosed(id), id);
    try {
      await startEmpty();
      await announceTenant("018f3c1e-7a00-7000-8000-000000000f11", TENANT_A);
      consumer.start();
      await publish("018f3c1e-7a00-7000-8000-000000000e30");
      await waitUntil(() => provisioning.notices.length === 1);

      await broker?.stop();
      await startEmpty();
      await announceTenant("018f3c1e-7a00-7000-8000-000000000f12", TENANT_B);

      // As the relay does it: the same event again until the broker takes it.
      const waiting = "018f3c1e-7a00-7000-8000-000000000e31";
      await waitUntil(() => publish(waiting).then(() => true, () => false), 30_000);
      await waitUntil(() => provisioning.notices.length === 2, 60_000);
      expect(provisioning.notices.map(({ tenantId }) => tenantId)).toEqual([TENANT_A, TENANT_B]);
    } finally {
      await consumer.stop();
      await publisher.close();
    }
  }, 180_000);
});
