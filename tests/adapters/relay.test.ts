import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryEventPublisher } from "../../src/adapters/memory/memory-publisher.js";
import { MemoryStore } from "../../src/adapters/memory/memory-store.js";
import { OutboxRelay } from "../../src/adapters/outbox/relay.js";
import type { RelayOptions } from "../../src/adapters/outbox/relay.js";
import { DAY_MS, inboxRetentionFor, streamMaxAgeMs } from "../../src/adapters/retention.js";
import type { CloudEvent } from "../../src/domain/events.js";
import { hashShareToken, newShareLink } from "../../src/domain/share-link.js";
import type { ShareLink } from "../../src/domain/share-link.js";
import type { Store } from "../../src/usecases/ports.js";
import { RecordingLogger, TENANT_A, TestClock } from "../support/fakes.js";

function setup(overrides: Partial<RelayOptions> = {}) {
  const store = new MemoryStore();
  const publisher = new MemoryEventPublisher();
  const clock = new TestClock();
  const logger = new RecordingLogger();
  const relay = new OutboxRelay({ store, publisher, clock, logger, pollMs: 100, streamMaxAgeMs: streamMaxAgeMs(7), ...overrides });
  const add = (id: string, seconds = 0) =>
    store.repositories.outbox.add({
      id,
      aggregateId: "m-1",
      subject: `chance.markets.MarketOpened.${id}`,
      type: "si.chance.markets.MarketOpened.v1",
      payload: { id } as CloudEvent<unknown>,
      createdAt: new Date(clock.now().getTime() + seconds * 1000),
    });
  return { store, publisher, clock, logger, relay, add };
}

describe("OutboxRelay", () => {
  it("publishes an event that was written without a trace without the header of one", async () => {
    const { publisher, store, relay, add } = setup();
    await add("a");

    await relay.runOnce();

    expect(store.snapshot().outbox.map((row) => row.traceparent)).toEqual([null]);
    expect(publisher.published.map(({ messageId, headers }) => [messageId, headers])).toEqual([["a", {}]]);
  });

  it("publishes rows in order with the event id as message id, and marks them published", async () => {
    const { publisher, store, relay, add, clock } = setup();
    await add("b", 2);
    await add("a", 1);

    expect(await relay.runOnce()).toEqual({ published: 2, failed: false });
    expect(publisher.published.map((message) => [message.messageId, message.subject])).toEqual([
      ["a", "chance.markets.MarketOpened.a"],
      ["b", "chance.markets.MarketOpened.b"],
    ]);
    expect(store.snapshot().outbox.map((row) => row.publishedAt)).toEqual([clock.now(), clock.now()]);
  });

  it("publishes a row only once", async () => {
    const { publisher, relay, add } = setup();
    await add("a");
    await relay.runOnce();
    expect(await relay.runOnce()).toEqual({ published: 0, failed: false });
    expect(publisher.published).toHaveLength(1);
  });

  it("stops the batch at a failed publish, records the attempt and goes on in the same order later", async () => {
    const { publisher, store, relay, add, logger } = setup();
    await add("a", 1);
    await add("b", 2);
    publisher.failNext = 1;

    expect(await relay.runOnce()).toEqual({ published: 0, failed: true });
    expect(store.snapshot().outbox.map((row) => [row.id, row.attempts, row.lastError])).toEqual([
      ["a", 1, "The in-memory publisher was told to fail"],
      ["b", 0, null],
    ]);
    expect(logger.messages("warn")).toEqual(["Publishing an event failed"]);

    expect(await relay.runOnce()).toEqual({ published: 2, failed: false });
    expect(publisher.published.map((message) => message.messageId)).toEqual(["a", "b"]);
  });

  it("keeps the rows that were published when a later one fails", async () => {
    const { publisher, store, relay, add } = setup();
    await add("a", 1);
    await add("b", 2);
    const original = publisher.publish.bind(publisher);
    publisher.publish = (subject, event, messageId) => (messageId === "b" ? Promise.reject(new Error("broker down")) : original(subject, event, messageId));

    expect(await relay.runOnce()).toEqual({ published: 1, failed: true });
    expect(store.snapshot().outbox.map((row) => row.publishedAt !== null)).toEqual([true, false]);
  });

  it("records a failure that is not an Error by its text", async () => {
    const { publisher, store, relay, add } = setup();
    await add("a");
    // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- a broker client may reject with a string
    publisher.publish = () => Promise.reject("plain text");
    await relay.runOnce();
    expect(store.snapshot().outbox[0]?.lastError).toBe("plain text");
  });

  it("keeps no transaction open while it publishes", async () => {
    const { publisher, store, relay, add } = setup();
    let open = 0;
    const transaction = store.transaction.bind(store);
    store.transaction = (work) => {
      open += 1;
      return transaction(work).finally(() => (open -= 1));
    };
    const openWhilePublishing: number[] = [];
    const original = publisher.publish.bind(publisher);
    publisher.publish = (subject, event, messageId) => {
      openWhilePublishing.push(open);
      return original(subject, event, messageId);
    };
    await add("a");
    await add("b");

    await relay.runOnce();

    expect(openWhilePublishing).toEqual([0, 0]);
  });

  it("does nothing while another instance holds the relay lock", async () => {
    const { publisher, store, relay, add } = setup();
    await add("a");
    store.withRelayLock = () => Promise.resolve(null);

    expect(await relay.runOnce()).toEqual({ published: 0, failed: false });
    expect(publisher.published).toEqual([]);
  });

  it("claims at most one batch per poll", async () => {
    const { publisher, relay, add } = setup({ batchSize: 2 });
    for (const id of ["a", "b", "c"]) await add(id);
    expect((await relay.runOnce()).published).toBe(2);
    expect((await relay.runOnce()).published).toBe(1);
    expect(publisher.published).toHaveLength(3);
  });
});

describe("OutboxRelay in the background", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("polls, recovers from a failure with a backoff and stops cleanly", async () => {
    const { publisher, relay, add } = setup({ pollMs: 100 });
    publisher.failNext = 1;
    await add("a");
    relay.start();
    relay.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(publisher.published).toEqual([]);

    // The backoff after one failure is between 100 and 200 ms.
    await vi.advanceTimersByTimeAsync(200);
    expect(publisher.published).toHaveLength(1);

    await add("b");
    await vi.advanceTimersByTimeAsync(100);
    expect(publisher.published).toHaveLength(2);
    await relay.stop();
    await add("c");
    await vi.advanceTimersByTimeAsync(1000);
    expect(publisher.published).toHaveLength(2);
  });

  it("goes on at once after a full batch", async () => {
    const { publisher, relay, add } = setup({ pollMs: 10_000, batchSize: 2 });
    for (const id of ["a", "b", "c"]) await add(id);
    relay.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(publisher.published).toHaveLength(3);
    await relay.stop();
  });

  it("keeps running when the outbox cannot be read", async () => {
    const { store, publisher, logger, clock, add } = setup();
    let broken = true;
    const flaky: Store = {
      repositories: store.repositories,
      forTenant: (tenantId) => store.forTenant(tenantId),
      ping: () => store.ping(),
      transaction: (work) => store.transaction(work),
      withRelayLock: (work) => (broken ? Promise.reject(new Error("store down")) : store.withRelayLock(work)),
    };
    const relay = new OutboxRelay({ store: flaky, publisher, clock, logger, pollMs: 100, streamMaxAgeMs: streamMaxAgeMs(7) });
    await add("a");
    relay.start();
    await vi.advanceTimersByTimeAsync(300);
    expect(logger.messages("error")).toContain("The outbox relay could not read the outbox");
    broken = false;
    await vi.advanceTimersByTimeAsync(5000);
    expect(publisher.published).toHaveLength(1);
    await relay.stop();
  });

  it("does not stop for a failing purge and loses no event", async () => {
    const { store, publisher, logger, clock, add } = setup();
    store.repositories.outbox.purgePublished = () => Promise.reject(new Error("purge failed"));
    const relay = new OutboxRelay({ store, publisher, clock, logger, pollMs: 100, streamMaxAgeMs: streamMaxAgeMs(7) });
    await add("a");
    relay.start();
    await vi.advanceTimersByTimeAsync(100);
    await add("b");
    await vi.advanceTimersByTimeAsync(100);
    expect(publisher.published).toHaveLength(2);
    expect(logger.messages("warn")).toContain("The outbox relay could not delete published events from the outbox");
    await relay.stop();
  });
});

describe("OutboxRelay purging", () => {
  it("deletes published rows only after the max age of the stream (here 7 days)", async () => {
    const { store, relay, add, clock } = setup({ purgeEveryMs: 1 });
    await add("a");
    await add("b");
    await relay.runOnce();
    clock.advanceMs(7 * DAY_MS - 1000);
    expect(await relay.purgeIfDue()).toBe(0);
    expect(store.snapshot().outbox).toHaveLength(2);

    clock.advanceMs(2000);
    expect(await relay.purgeIfDue()).toBe(2);
    expect(store.snapshot().outbox).toEqual([]);
  });

  it("never deletes an unpublished row", async () => {
    const { store, publisher, relay, add, clock } = setup();
    publisher.failNext = 1;
    await add("stuck");
    await relay.runOnce();
    clock.advanceMs(30 * DAY_MS);
    expect(await relay.purgeIfDue()).toBe(0);
    expect(store.snapshot().outbox).toHaveLength(1);
  });

  it("deletes at most once an hour, and the first call always runs", async () => {
    const { relay, clock, store } = setup();
    const purge = vi.spyOn(store.repositories.outbox, "purgePublished");
    await relay.purgeIfDue();
    await relay.purgeIfDue();
    expect(purge).toHaveBeenCalledTimes(1);
    clock.advanceMs(3_599_000);
    await relay.purgeIfDue();
    expect(purge).toHaveBeenCalledTimes(1);
    clock.advanceMs(1000);
    await relay.purgeIfDue();
    expect(purge).toHaveBeenCalledTimes(2);
  });

  it("deletes inbox entries on the same timer, after the max age and a day of margin", async () => {
    const { store, relay, clock, logger } = setup();
    const now = clock.now().getTime();
    const retention = inboxRetentionFor(streamMaxAgeMs(7));
    await store.repositories.inbox.record({ consumer: "c", eventId: "old", eventType: "t", processedAt: new Date(now - retention - 1000) });
    await store.repositories.inbox.record({ consumer: "c", eventId: "recent", eventType: "t", processedAt: new Date(now - retention + 1000) });

    await relay.purgeIfDue();
    expect(store.snapshot().inbox.map((entry) => entry.eventId)).toEqual(["recent"]);
    expect(logger.messages("info")).toContain("Deleted old entries of the inbox");
  });

  it("deletes share links 30 days after they ended on the same timer, whatever the stream's max age, and logs their number only", async () => {
    const { store, relay, clock, logger } = setup();
    const daysAgo = (days: number): Date => new Date(clock.now().getTime() - days * DAY_MS);
    const ends: Record<string, Partial<ShareLink>> = {
      "revoked-31": { revokedAt: daysAgo(31) },
      "expired-31": { expiresAt: daysAgo(31) },
      "expired-31-revoked-1": { expiresAt: daysAgo(31), revokedAt: daysAgo(1) },
      "revoked-29": { revokedAt: daysAgo(29) },
      "expired-29": { expiresAt: daysAgo(29) },
      "expires-later": { expiresAt: daysAgo(-1) },
      "without-end": {},
    };
    await store.repositories.tenants.provision(TENANT_A, clock.now());
    const { shareLinks } = (await store.forTenant(TENANT_A))!.repositories;
    for (const [id, end] of Object.entries(ends)) {
      const link = newShareLink({ id, tenantId: TENANT_A, marketId: "m-1", tokenHash: hashShareToken(id), type: "profiles", emails: ["ana@example.test"], createdBy: "admin-1", now: daysAgo(60) });
      await shareLinks.insert({ ...link, ...end });
    }

    await relay.purgeIfDue();

    expect(store.snapshot().shareLinks.map((link) => link.id)).toEqual(["revoked-29", "expired-29", "expires-later", "without-end"]);
    expect(logger.lines).toEqual([{ level: "info", message: "Deleted share links that ended long ago", fields: { purged: 3 } }]);

    // Not at every poll, though two more have ended by now.
    clock.advanceMs(3_599_000);
    const purge = vi.spyOn(store.repositories.shareLinkIndex, "purgeEnded");
    await relay.purgeIfDue();
    expect(purge).not.toHaveBeenCalled();
    clock.advanceMs(2 * DAY_MS);
    await relay.purgeIfDue();
    expect(store.snapshot().shareLinks.map((link) => link.id)).toEqual(["expires-later", "without-end"]);
  });

  it.each(["the outbox", "the inbox", "the share links"])("still empties the other two when the delete fails for %s", async (failing) => {
    const { store, relay, clock, logger, add } = setup();
    const { outbox, inbox, shareLinkIndex } = store.repositories;
    await add("a");
    await relay.runOnce();
    await inbox.record({ consumer: "c", eventId: "e", eventType: "t", processedAt: clock.now() });
    const link = newShareLink({
      id: "l", tenantId: TENANT_A, marketId: "m-1", tokenHash: hashShareToken("t"), type: "everyone", createdBy: "u", now: clock.now(),
      expiresAt: new Date(clock.now().getTime() + 1000).toISOString(),
    });
    await store.repositories.tenants.provision(TENANT_A, clock.now());
    await (await store.forTenant(TENANT_A))?.repositories.shareLinks.insert(link);
    const down = () => Promise.reject(new Error("too slow"));
    if (failing === "the outbox") outbox.purgePublished = down;
    if (failing === "the inbox") inbox.purge = down;
    if (failing === "the share links") shareLinkIndex.purgeEnded = down;
    clock.advanceMs(60 * DAY_MS);

    await relay.purgeIfDue();

    const left = store.snapshot();
    expect({ "the outbox": left.outbox.length, "the inbox": left.inbox.length, "the share links": left.shareLinks.length }).toEqual({
      "the outbox": 0, "the inbox": 0, "the share links": 0, [failing]: 1,
    });
    expect(logger.messages("warn")).toHaveLength(1);
  });

  it("uses the configured max age, not a fixed one, for outbox rows and for the inbox", async () => {
    const { store, publisher, clock, logger, add } = setup();
    const relay = new OutboxRelay({ store, publisher, clock, logger, pollMs: 100, streamMaxAgeMs: streamMaxAgeMs(30) });
    await add("a");
    await relay.runOnce();
    clock.advanceMs(29 * DAY_MS);
    expect(await relay.purgeIfDue()).toBe(0);
    clock.advanceMs(2 * DAY_MS);
    expect(await relay.purgeIfDue()).toBe(1);
    expect(logger.messages("info")).toContain("Deleted published events from the outbox");
  });

  it("takes an inbox retention of its own when one is given", async () => {
    const { store, publisher, clock, logger } = setup();
    const relay = new OutboxRelay({ store, publisher, clock, logger, pollMs: 100, streamMaxAgeMs: streamMaxAgeMs(7), inboxRetentionMs: 1000, purgeEveryMs: 10 });
    await store.repositories.inbox.record({ consumer: "c", eventId: "e", eventType: "t", processedAt: new Date(clock.now().getTime() - 2000) });
    await relay.purgeIfDue();
    expect(store.snapshot().inbox).toEqual([]);
  });
});
