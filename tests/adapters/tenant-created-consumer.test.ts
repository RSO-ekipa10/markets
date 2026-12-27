import { headers } from "@nats-io/transport-node";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TENANTS_STREAM, TenantCreatedConsumer, traceparentOf } from "../../src/adapters/nats/tenant-created-consumer.js";
import type { TenantCreatedConsumerOptions } from "../../src/adapters/nats/tenant-created-consumer.js";
import { FakeNats } from "../support/fake-nats.js";
import { RecordingLogger } from "../support/fakes.js";

const REFUSAL = { code: 400, err_code: 10_148, description: "consumer already exists" };
const unused = { execute: () => Promise.reject(new Error("no event is delivered here")) } as unknown;

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

let broker: FakeNats;
let logger: RecordingLogger;
let consumer: TenantCreatedConsumer;

beforeEach(async () => {
  broker = new FakeNats(await freePort());
  logger = new RecordingLogger();
  consumer = new TenantCreatedConsumer({
    url: broker.url,
    provision: unused as TenantCreatedConsumerOptions["provision"],
    changeStatus: unused as TenantCreatedConsumerOptions["changeStatus"],
    logger,
    retryDelayMs: 10,
  });
});
afterEach(async () => {
  await consumer.stop();
  await broker.down();
});

const eventually = (check: () => void) => vi.waitFor(check, 4000);
const failures = (): number => logger.lines.filter(({ level }) => level === "warn").length;

/** Waits until the broker has answered `count` more requests for a consumer. */
async function askedAgain(count = 3): Promise<void> {
  const before = broker.asked;
  await eventually(() => expect(broker.asked).toBeGreaterThan(before + count));
}

describe("the first attempt of a consumer", () => {
  it.each([
    ["the broker takes it", (): void => broker.addStream(TENANTS_STREAM), true, []],
    ["the broker refuses it", (): void => (broker.addStream(TENANTS_STREAM), void (broker.creationError = REFUSAL)), true, ["markets"]],
    ["the stream is missing", (): void => undefined, true, []],
    ["the broker is away", (): void => undefined, false, []],
  ])("counts as made only once it has ended: %s", async (_case, prepare, up, refused) => {
    prepare();
    if (up) await broker.up();
    expect(consumer.tried()).toBe(false);
    consumer.start();
    expect(consumer.tried()).toBe(false);

    await eventually(() => expect(consumer.tried()).toBe(true));

    expect(consumer.refused()).toEqual(refused);
  });

  it("is still open while the broker has not answered", async () => {
    broker.addStream(TENANTS_STREAM);
    broker.creationError = REFUSAL;
    broker.holding = true;
    await broker.up();
    consumer.start();
    await eventually(() => expect(broker.asked).toBe(1));
    expect(consumer.tried()).toBe(false);

    broker.release();

    await eventually(() => expect(consumer.refused()).toEqual(["markets"]));
    expect(consumer.tried()).toBe(true);
  });
});

describe("a consumer the broker refuses", () => {
  it("is named until the broker takes it", async () => {
    broker.addStream(TENANTS_STREAM);
    broker.creationError = REFUSAL;
    await broker.up();
    consumer.start();
    await eventually(() => expect(consumer.refused()).toEqual(["markets"]));

    broker.creationError = null;

    await eventually(() => expect(consumer.refused()).toEqual([]));
    await eventually(() => expect(broker.readers).toBe(1));
  });

  it("is not named when the broker is away or busy, or the stream is missing", async () => {
    consumer.start();
    await eventually(() => expect(failures()).toBeGreaterThan(2));
    expect(consumer.refused()).toEqual([]);

    await broker.up();
    await askedAgain();
    expect(consumer.refused()).toEqual([]);

    broker.creationError = { code: 503, err_code: 10_008, description: "JetStream system temporarily unavailable" };
    broker.addStream(TENANTS_STREAM);
    await askedAgain();
    expect(consumer.refused()).toEqual([]);
  });

  it("is not named once it has read", async () => {
    broker.addStream(TENANTS_STREAM);
    await broker.up();
    consumer.start();
    await eventually(() => expect(broker.readers).toBe(1));

    broker.creationError = REFUSAL;
    broker.deleteConsumer();
    await askedAgain();

    expect(consumer.refused()).toEqual([]);
  });
});

describe("the trace of a message", () => {
  const FIRST = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01";
  const OTHER = "00-11111111111111111111111111111111-2222222222222222-01";
  const withValues = (...values: string[]) => {
    const all = headers();
    for (const value of values) all.append("traceparent", value);
    return { headers: all };
  };

  it("is the one of its header", () => {
    expect(traceparentOf(withValues(FIRST))).toBe(FIRST);
  });

  it.each([
    ["it has no headers", { headers: undefined }],
    ["none of them names one", withValues()],
    ["two of them name one", withValues(FIRST, OTHER)],
  ])("is none when %s", (_case, message) => {
    expect(traceparentOf(message)).toBeNull();
  });

  it("is none when the client cannot read the headers, which it does only when they are asked for", () => {
    const unreadable = {
      get headers(): never {
        throw new TypeError("'a b' is not a valid header");
      },
    };
    expect(traceparentOf(unreadable)).toBeNull();
  });
});
