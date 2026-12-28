import { NoRespondersError, RequestError } from "@nats-io/transport-node";
import { beforeEach, expect, it, vi } from "vitest";
import { NatsEventPublisher } from "../../src/adapters/nats/nats-event-publisher.js";
import type { CloudEvent } from "../../src/domain/events.js";
import { RecordingLogger } from "../support/fakes.js";

// Only the order of two answers is made up here, which a real broker does not let a test choose. How the broker words
// its answers is for the integration tests.

/** A connection whose publishes wait until the test answers them. */
class Connection {
  closed = false;
  readonly publishes: Array<{ resolve: () => void; reject: (reason: Error) => void }> = [];
  isClosed = () => this.closed;
  close = () => ((this.closed = true), Promise.resolve());
}
const opened: Connection[] = [];

vi.mock("@nats-io/transport-node", async (original) => ({
  ...(await original<object>()),
  connect: () => {
    const connection = new Connection();
    opened.push(connection);
    return Promise.resolve(connection);
  },
}));
vi.mock("@nats-io/jetstream", async (original) => ({
  ...(await original<object>()),
  jetstreamManager: () => Promise.resolve({ streams: { update: () => Promise.resolve() } }),
  jetstream: (connection: Connection) => ({
    publish: () => new Promise<void>((resolve, reject) => connection.publishes.push({ resolve, reject })),
  }),
}));

const noStream = () => new Error("jetstream is not enabled", { cause: new RequestError("no responders", { cause: new NoRespondersError("s") }) });

beforeEach(() => void opened.splice(0));

it("does not close the newer connection when a publish on the older one fails late", async () => {
  const publisher = new NatsEventPublisher({ url: "nats://broker.test", logger: new RecordingLogger(), maxAgeMs: 1000 });
  const publish = (id: string) => publisher.publish("s", {} as CloudEvent<unknown>, id);
  const [early, late] = [publish("1"), publish("2")];
  await vi.waitFor(() => expect(opened[0]?.publishes).toHaveLength(2));

  opened[0]?.publishes[0]?.reject(noStream());
  await expect(early).rejects.toThrow("not enabled");
  expect(opened[0]?.closed).toBe(true);
  const next = publish("1");
  await vi.waitFor(() => expect(opened[1]?.publishes).toHaveLength(1));
  opened[0]?.publishes[1]?.reject(noStream());
  await expect(late).rejects.toThrow("not enabled");

  const after = publish("2");
  await vi.waitFor(() => expect(opened[1]?.publishes).toHaveLength(2));
  for (const answer of opened[1]?.publishes ?? []) answer.resolve();
  await Promise.all([next, after]);
  expect(opened.map(({ closed }) => closed)).toEqual([true, false]);
});
