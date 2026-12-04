import { describe, expect, it } from "vitest";
import { MemoryEventPublisher } from "../../src/adapters/memory/memory-publisher.js";
import type { CloudEvent } from "../../src/domain/events.js";
import { RecordingLogger } from "../support/fakes.js";

const event = (id: string) => ({ id, type: "si.chance.markets.MarketOpened.v1" }) as CloudEvent<unknown>;

describe("MemoryEventPublisher", () => {
  it("keeps what it is given, in order, when it has no logger", async () => {
    const publisher = new MemoryEventPublisher();
    await publisher.publish("chance.markets.MarketOpened.t", event("e1"), "e1");
    await publisher.publish("chance.markets.MarketClosed.t", event("e2"), "e2");

    expect(publisher.published.map((message) => [message.subject, message.messageId])).toEqual([
      ["chance.markets.MarketOpened.t", "e1"],
      ["chance.markets.MarketClosed.t", "e2"],
    ]);
  });

  it("logs each event and keeps none when it has a logger, so a long run does not grow", async () => {
    const logger = new RecordingLogger();
    const publisher = new MemoryEventPublisher(logger);
    for (let i = 0; i < 100; i += 1) await publisher.publish("s", event(`e${i}`), `e${i}`);

    expect(publisher.published).toHaveLength(0);
    expect(logger.lines).toHaveLength(100);
    expect(logger.lines[0]).toMatchObject({ level: "info", fields: { eventId: "e0", type: "si.chance.markets.MarketOpened.v1" } });
  });

  it("fails the next calls it was told to fail, then works again", async () => {
    const publisher = new MemoryEventPublisher();
    publisher.failNext = 2;
    await expect(publisher.publish("s", event("e1"), "e1")).rejects.toThrow(/told to fail/);
    await expect(publisher.publish("s", event("e1"), "e1")).rejects.toThrow(/told to fail/);
    await publisher.publish("s", event("e1"), "e1");
    expect(publisher.published).toHaveLength(1);
  });
});
