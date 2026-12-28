import { describe, expect, it } from "vitest";
import { MemoryStore } from "../../src/adapters/memory/memory-store.js";
import type { CloudEvent } from "../../src/domain/events.js";
import { beginOpening, newMarket } from "../../src/domain/market.js";
import type { Market, MarketStatus } from "../../src/domain/market.js";
import { newShareLink } from "../../src/domain/share-link.js";
import type { MarketListQuery, OutboxMessage, TenantStore } from "../../src/usecases/ports.js";
import { RecordingLogger, TENANT_A, TENANT_B } from "../support/fakes.js";

const START = new Date("2026-11-01T10:00:00.000Z");
const LIMITS = { fundingMin: 100, fundingMax: 100_000, minLeadMs: 300_000 };
const QUESTION = "Will the bridge open in time?";

/** The instant `seconds` after the start of every scenario. */
const plus = (seconds: number): Date => new Date(START.getTime() + seconds * 1000);
const marketId = (n: number): string => `00000000-0000-7000-8000-${n.toString().padStart(12, "0")}`;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function draftMarket(n: number, overrides: Partial<Market> = {}, tenantId = TENANT_A): Market {
  const input = { id: marketId(n), tenantId, question: QUESTION, closeTime: "2026-11-02T10:00:00.000Z", startingPrice: 0.5, fundingAmount: 500, createdBy: "admin-1", now: START };
  return { ...newMarket(input, LIMITS), ...overrides };
}

async function registerTenant(store: MemoryStore, tenantId = TENANT_A): Promise<TenantStore> {
  await store.repositories.tenants.provision(tenantId, START);
  const tenant = await store.forTenant(tenantId);
  if (!tenant) throw new Error("the tenant was just registered");
  return tenant;
}

/** A store with one registered tenant, the usual starting point. */
async function storeWithTenant() {
  const store = new MemoryStore();
  return { store, tenant: await registerTenant(store) };
}

const listQuery = (statuses: MarketStatus[], limit = 10, beforeId: string | null = null): MarketListQuery => ({ statuses, limit, beforeId });

const inboxEntry = (consumer: string, eventId: string, seconds: number) => ({ consumer, eventId, eventType: "t", processedAt: plus(seconds) });

function outboxRow(id: string, seconds: number): OutboxMessage {
  return {
    id,
    aggregateId: "m-1",
    subject: "chance.markets.MarketOpened.t",
    type: "si.chance.markets.MarketOpened.v1",
    payload: { id } as CloudEvent<unknown>,
    createdAt: plus(seconds),
  };
}

describe("MemoryStore tenant registry", () => {
  it("has no store for an unknown tenant until it is provisioned, and provisioning twice is harmless", async () => {
    const store = new MemoryStore();
    const { tenants } = store.repositories;
    expect(await store.forTenant(TENANT_A)).toBeNull();
    expect(await tenants.isRegistered(TENANT_A)).toBe(false);

    await tenants.provision(TENANT_A, START);
    await tenants.provision(TENANT_A, START);

    expect(await tenants.isRegistered(TENANT_A)).toBe(true);
    expect((await store.forTenant(TENANT_A))?.tenantId).toBe(TENANT_A);
    expect(store.snapshot().tenants).toEqual([TENANT_A]);
  });

  it("applies a status only above the version it holds, and starts every tenant active at version 0", async () => {
    const store = new MemoryStore();
    const { tenants } = store.repositories;
    await tenants.provision(TENANT_A, START);
    expect(await tenants.isSuspended(TENANT_A)).toBe(false);

    expect(await tenants.applyStatus(TENANT_A, "suspended", 2)).toBe(true);
    expect(await tenants.applyStatus(TENANT_A, "active", 2)).toBe(false);
    expect(await tenants.applyStatus(TENANT_A, "active", 1)).toBe(false);
    expect(await tenants.isSuspended(TENANT_A)).toBe(true);
    expect(await tenants.applyStatus(TENANT_A, "active", 3)).toBe(true);
    expect(await tenants.isSuspended(TENANT_A)).toBe(false);
  });

  it("finds the status under an upper-case id, like the PostgreSQL store", async () => {
    const { tenants } = new MemoryStore().repositories;
    await tenants.provision(TENANT_A, START);
    await tenants.applyStatus(TENANT_A, "suspended", 1);

    expect(await tenants.isSuspended(TENANT_A.toUpperCase())).toBe(true);
  });

  it("keeps the last display name it was told, and has none for a tenant without one", async () => {
    const { tenants } = new MemoryStore().repositories;
    await tenants.provision(TENANT_A, START);
    expect(await tenants.displayNameOf(TENANT_A)).toBeNull();

    await tenants.provision(TENANT_A, START, "Acme");
    await tenants.provision(TENANT_A, START, null);
    expect(await tenants.displayNameOf(TENANT_A.toUpperCase())).toBe("Acme");
    await tenants.provision(TENANT_A, START, "Acme 2");
    expect(await tenants.displayNameOf(TENANT_A)).toBe("Acme 2");
    expect(await tenants.displayNameOf(TENANT_B)).toBeNull();
  });

  it("names a registered tenant only while it has no name", async () => {
    const { tenants } = new MemoryStore().repositories;
    expect(await tenants.nameIfUnnamed(TENANT_A, "Acme")).toBe(false);
    await tenants.provision(TENANT_A, START);

    expect(await tenants.nameIfUnnamed(TENANT_A, "Acme")).toBe(true);
    expect(await tenants.nameIfUnnamed(TENANT_A, "Acme 2")).toBe(false);
    expect(await tenants.displayNameOf(TENANT_A)).toBe("Acme");
    expect(await tenants.displayNameOf(TENANT_B)).toBeNull();
  });

  it("refuses a status for a tenant that is not registered, and does not call it suspended", async () => {
    const { tenants } = new MemoryStore().repositories;

    await expect(tenants.applyStatus(TENANT_A, "suspended", 1)).rejects.toThrow("is not registered");
    expect(await tenants.isSuspended(TENANT_A)).toBe(false);
  });

  it("autoProvision registers each tenant on first use and logs only that first use", async () => {
    const logger = new RecordingLogger();
    const store = new MemoryStore({ autoProvision: true, logger });

    for (const tenantId of [TENANT_A, TENANT_A, TENANT_B]) await store.forTenant(tenantId);

    expect(store.snapshot().tenants).toEqual([TENANT_A, TENANT_B]);
    expect(logger.lines).toEqual([
      expect.objectContaining({ level: "info", message: "APP_ENV=local: tenant provisioned on first use", fields: { tenantId: TENANT_A } }),
      expect.objectContaining({ level: "info", fields: { tenantId: TENANT_B } }),
    ]);
  });

  it("autoProvision works without a logger", async () => {
    const store = new MemoryStore({ autoProvision: true });

    expect(await store.forTenant(TENANT_A)).not.toBeNull();
  });

  it("does not show one tenant's markets to another tenant", async () => {
    const store = new MemoryStore();
    const first = await registerTenant(store, TENANT_A);
    const second = await registerTenant(store, TENANT_B);
    await first.repositories.markets.insert(draftMarket(1));

    expect(await second.repositories.markets.findById(marketId(1))).toBeNull();
    expect(await second.repositories.markets.list(listQuery(["draft"]))).toEqual([]);
    expect((await first.repositories.markets.findById(marketId(1)))?.version).toBe(1);
  });
});

describe("MemoryStore markets", () => {
  it("rejects a repeated id and a market that belongs to another tenant", async () => {
    const { store, tenant } = await storeWithTenant();
    await tenant.repositories.markets.insert(draftMarket(1));

    await expect(tenant.repositories.markets.insert(draftMarket(1))).rejects.toThrow("exists already");
    await expect(tenant.repositories.markets.insert(draftMarket(2, {}, TENANT_B))).rejects.toThrow("belongs to tenant");
    expect(store.snapshot().markets).toHaveLength(1);
  });

  describe("list", () => {
    const cases: Array<{ name: string; query: MarketListQuery; expected: number[] }> = [
      { name: "every status, newest id first", query: listQuery(["draft", "open", "closed"]), expected: [5, 4, 3, 2, 1] },
      { name: "one status", query: listQuery(["open"]), expected: [5, 3, 2] },
      { name: "the limit", query: listQuery(["open"], 2), expected: [5, 3] },
      { name: "only ids below the cursor", query: listQuery(["open"], 10, marketId(3)), expected: [2] },
      { name: "a status nobody has", query: listQuery(["resolved"]), expected: [] },
    ];

    it.each(cases)("answers $name", async ({ query, expected }) => {
      const { tenant } = await storeWithTenant();
      const statuses: MarketStatus[] = ["draft", "open", "open", "closed", "open"];
      for (const [index, status] of statuses.entries()) await tenant.repositories.markets.insert(draftMarket(index + 1, { status }));

      const found = await tenant.repositories.markets.list(query);

      expect(found.map((m) => m.id)).toEqual(expected.map(marketId));
    });
  });

  it("returns copies, so editing a market that was read leaves the stored one alone", async () => {
    const { store, tenant } = await storeWithTenant();
    await tenant.repositories.markets.insert(draftMarket(1));

    const read = await tenant.repositories.markets.findById(marketId(1));
    (read as { question: string }).question = "changed";
    read?.closeTime.setUTCFullYear(2030);

    const reread = await tenant.repositories.markets.findById(marketId(1));
    expect(reread?.question).toBe(QUESTION);
    expect(reread?.closeTime.toISOString()).toBe("2026-11-02T10:00:00.000Z");
    expect(store.snapshot().markets[0]?.question).toBe(QUESTION);
  });

  it("keeps the share links of two tenants apart: found by token across tenants, by anything else only in their own", async () => {
    const store = new MemoryStore();
    const first = await registerTenant(store, TENANT_A);
    const second = await registerTenant(store, TENANT_B);
    const link = newShareLink({ id: marketId(1), tenantId: TENANT_A, marketId: marketId(9), tokenHash: "a".repeat(64), type: "everyone", createdBy: "admin-1", now: START });
    await first.repositories.shareLinks.insert(link);

    await expect(first.repositories.shareLinks.insert({ ...link, id: marketId(2) })).rejects.toThrow("exists already");
    await expect(second.repositories.shareLinks.insert({ ...link, id: marketId(2), tokenHash: "b".repeat(64) })).rejects.toThrow("belongs to tenant");
    expect(await store.repositories.shareLinkIndex.findByTokenHash(link.tokenHash)).toEqual(link);
    expect(await store.repositories.shareLinkIndex.findByTokenHash("c".repeat(64))).toBeNull();

    expect(await second.repositories.shareLinks.findById(link.id)).toBeNull();
    expect(await second.repositories.shareLinks.list({ marketId: link.marketId, createdBy: null, limit: 10, beforeId: null })).toEqual([]);
    expect(await second.repositories.shareLinks.revoke(link.id, plus(1))).toBe(false);
    expect(await first.repositories.shareLinks.findById(link.id)).toEqual(link);
  });

  it("snapshot() copies deeply", async () => {
    const { store, tenant } = await storeWithTenant();
    await tenant.repositories.markets.insert(draftMarket(1));

    store.snapshot().markets.length = 0;

    expect(store.snapshot().markets).toHaveLength(1);
  });

  describe("update", () => {
    it("writes only while the stored status and version are the ones expected", async () => {
      const { tenant } = await storeWithTenant();
      const { markets } = tenant.repositories;
      const draft = draftMarket(1);
      await markets.insert(draft);
      const opening = beginOpening(draft, plus(5));

      expect(await markets.update(opening, { status: "draft", version: 2 })).toBe(false);
      expect(await markets.update(opening, { status: "open", version: 1 })).toBe(false);
      expect((await markets.findById(draft.id))?.status).toBe("draft");

      expect(await markets.update(opening, { status: "draft", version: 1 })).toBe(true);
      expect(await markets.findById(draft.id)).toEqual(opening);
      // The stored market has moved on, so the same expectation no longer holds.
      expect(await markets.update(opening, { status: "draft", version: 1 })).toBe(false);
    });

    it("leaves another tenant's market alone", async () => {
      const store = new MemoryStore();
      const owner = await registerTenant(store, TENANT_A);
      const stranger = await registerTenant(store, TENANT_B);
      const draft = draftMarket(1);
      await owner.repositories.markets.insert(draft);

      const written = await stranger.repositories.markets.update(beginOpening(draft, plus(1)), { status: "draft", version: 1 });

      expect(written).toBe(false);
      expect((await owner.repositories.markets.findById(draft.id))?.status).toBe("draft");
    });
  });
});

describe("MemoryStore transactions", () => {
  it("keeps what a callback wrote when it returns and drops everything when it throws", async () => {
    const { store, tenant } = await storeWithTenant();

    await tenant.transaction(async (repositories) => {
      await repositories.markets.insert(draftMarket(1));
      await repositories.inbox.record(inboxEntry("c", "event-1", 1));
    });
    const failing = tenant.transaction(async (repositories) => {
      await repositories.markets.insert(draftMarket(2));
      await repositories.inbox.record(inboxEntry("c", "event-2", 2));
      throw new Error("boom");
    });
    await expect(failing).rejects.toThrow("boom");

    const { markets, inbox } = store.snapshot();
    expect(markets.map((m) => m.id)).toEqual([marketId(1)]);
    expect(inbox.map((row) => row.eventId)).toEqual(["event-1"]);
  });

  it("treats a transaction of the shared store (inbox, registry) as one unit as well", async () => {
    const store = new MemoryStore();

    const failing = store.transaction(async (repositories) => {
      await repositories.tenants.provision(TENANT_A, START);
      await repositories.inbox.record(inboxEntry("c", "e", 0));
      throw new Error("boom");
    });

    await expect(failing).rejects.toThrow("boom");
    expect(store.snapshot()).toMatchObject({ tenants: [], inbox: [] });
  });

  it("serialises transactions: concurrent read-then-write callbacks do not overwrite one another", async () => {
    const { store, tenant } = await storeWithTenant();
    const insertAfterCounting = (n: number) =>
      tenant.transaction(async (repositories) => {
        const seen = (await repositories.markets.list(listQuery(["draft"]))).length;
        await sleep(5);
        await repositories.markets.insert(draftMarket(n, { version: seen + 1 }));
        return seen;
      });

    const counts = await Promise.all([insertAfterCounting(1), insertAfterCounting(2), insertAfterCounting(3)]);

    expect(counts).toEqual([0, 1, 2]);
    expect(store.snapshot().markets.map((m) => m.version)).toEqual([1, 2, 3]);
  });

  it("holds back a write made outside the transaction until the transaction ends", async () => {
    const { store, tenant } = await storeWithTenant();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const inside = tenant.transaction(async (repositories) => {
      await repositories.inbox.record(inboxEntry("c", "inside", 1));
      await gate;
    });
    let outsideFinished = false;
    const outside = store.repositories.inbox.record(inboxEntry("c", "outside", 2)).then(() => {
      outsideFinished = true;
    });

    await sleep(10);
    expect(outsideFinished).toBe(false);
    release();
    await Promise.all([inside, outside]);

    expect(store.snapshot().inbox.map((row) => row.eventId).sort()).toEqual(["inside", "outside"]);
  });

  it("is usable again after a transaction failed", async () => {
    const store = new MemoryStore();
    await expect(store.transaction(() => Promise.reject(new Error("first")))).rejects.toThrow("first");

    await expect(store.transaction(() => Promise.resolve("second"))).resolves.toBe("second");
    await expect(store.ping()).resolves.toBeUndefined();
  });
});

describe("MemoryStore inbox", () => {
  it("takes an entry once per consumer and event id, and purges old ones", async () => {
    const store = new MemoryStore();
    const { inbox } = store.repositories;
    const recorded = [
      await inbox.record(inboxEntry("tenant-created", "e1", 10)),
      await inbox.record(inboxEntry("tenant-created", "e1", 99)),
      await inbox.record(inboxEntry("other", "e1", 20)),
      await inbox.record(inboxEntry("tenant-created", "e2", 30)),
    ];
    expect(recorded).toEqual([true, false, true, true]);

    expect(await inbox.purge(plus(25))).toBe(2);
    expect(store.snapshot().inbox.map((row) => `${row.consumer}/${row.eventId}`)).toEqual(["tenant-created/e2"]);
  });
});

describe("MemoryStore outbox", () => {
  it("tells since when the oldest unpublished event waits", async () => {
    const { outbox } = new MemoryStore().repositories;
    expect(await outbox.oldestWaiting()).toBeNull();
    for (const [id, seconds] of [["late", 30], ["early", 10], ["middle", 20]] as const) await outbox.add(outboxRow(id, seconds));

    expect(await outbox.oldestWaiting()).toEqual(plus(10));
    await outbox.markPublished("early", plus(40));
    expect(await outbox.oldestWaiting()).toEqual(plus(20));
  });

  it("claims unpublished rows oldest first up to the limit and returns copies", async () => {
    const { outbox } = new MemoryStore().repositories;
    for (const [id, seconds] of [["late", 30], ["early", 10], ["middle", 20]] as const) await outbox.add(outboxRow(id, seconds));

    const claimed = await outbox.claimBatch(2);

    expect(claimed.map((row) => row.id)).toEqual(["early", "middle"]);
    expect(claimed[0]).toMatchObject({ publishedAt: null, attempts: 0, lastError: null });
    claimed[0]!.attempts = 99;
    expect((await outbox.claimBatch(1))[0]?.attempts).toBe(0);
  });

  it("does not claim a published row again, counts failures, and ignores unknown ids", async () => {
    const { outbox } = new MemoryStore().repositories;
    await outbox.add(outboxRow("a", 1));
    await outbox.add(outboxRow("b", 2));

    await outbox.markPublished("a", plus(5));
    await outbox.markFailed("b", "broker down");
    await outbox.markFailed("b", "broker down again");
    await outbox.markPublished("unknown", plus(5));
    await outbox.markFailed("unknown", "x");

    expect(await outbox.claimBatch(10)).toEqual([expect.objectContaining({ id: "b", attempts: 2, lastError: "broker down again" })]);
  });

  it("purges published rows past the cut-off and never one that is still unpublished", async () => {
    const store = new MemoryStore();
    const { outbox } = store.repositories;
    for (const [id, seconds] of [["old", 1], ["new", 2], ["unsent", 3]] as const) await outbox.add(outboxRow(id, seconds));
    await outbox.markPublished("old", plus(10));
    await outbox.markPublished("new", plus(100));

    expect(await outbox.purgePublished(plus(50))).toBe(1);
    expect(store.snapshot().outbox.map((row) => row.id)).toEqual(["new", "unsent"]);
  });

  it("is written in the same transaction as the market, or not at all", async () => {
    const { store, tenant } = await storeWithTenant();

    const failing = tenant.transaction(async (repositories) => {
      await repositories.markets.insert(draftMarket(1));
      await repositories.outbox.add(outboxRow("lost", 1));
      throw new Error("rollback");
    });

    await expect(failing).rejects.toThrow("rollback");
    expect(store.snapshot()).toMatchObject({ markets: [], outbox: [] });
  });
});

describe("MemoryStore pending openings", () => {
  const pending = (id: string, overrides: Partial<{ now: Date; leaseUntil: Date }> = {}) => ({
    tenantId: TENANT_A,
    marketId: id,
    correlationId: "corr",
    causationId: "req",
    now: plus(0),
    leaseUntil: plus(60),
    ...overrides,
  });

  async function storeWithRegisteredTenant() {
    const store = new MemoryStore();
    await store.repositories.tenants.provision(TENANT_A, START);
    return { store, queue: store.repositories.pendingOpenings };
  }

  it("adds a row that is due and leased, once per market, and only for a registered tenant", async () => {
    const store = new MemoryStore();
    const queue = store.repositories.pendingOpenings;
    await expect(queue.add(pending("m-1"))).rejects.toThrow(/not registered/);

    await store.repositories.tenants.provision(TENANT_A, START);
    await queue.add(pending("m-1"));
    await expect(queue.add(pending("m-1"))).rejects.toThrow(/pending opening already/);

    expect(store.snapshot().pendingOpenings).toEqual([
      { tenantId: TENANT_A, marketId: "m-1", correlationId: "corr", causationId: "req", attempts: 0, nextAttemptAt: plus(0), leaseUntil: plus(60), lastError: null, createdAt: plus(0) },
    ]);
  });

  it("reschedules a row: one more attempt, the lease released, the error kept; a row that is not there is ignored", async () => {
    const { store, queue } = await storeWithRegisteredTenant();
    await queue.add(pending("m-1"));

    await queue.reschedule(TENANT_A, "m-1", plus(30), "timeout");
    await queue.reschedule(TENANT_A, "unknown", plus(30), "timeout");

    expect(store.snapshot().pendingOpenings).toEqual([expect.objectContaining({ attempts: 1, nextAttemptAt: plus(30), leaseUntil: null, lastError: "timeout" })]);
  });

  it("claims what is due and not leased, earliest first, and leases it for the caller", async () => {
    const { queue } = await storeWithRegisteredTenant();
    await queue.add(pending("held", { now: plus(0), leaseUntil: plus(100) }));
    await queue.add(pending("later", { now: plus(20), leaseUntil: plus(20) }));
    await queue.add(pending("first", { now: plus(5), leaseUntil: plus(5) }));
    await queue.add(pending("second", { now: plus(6), leaseUntil: plus(6) }));

    const claimed = await queue.claim(2, plus(160), plus(10));
    expect(claimed.map((claim) => claim.marketId)).toEqual(["first", "second"]);
    expect(claimed.every((claim) => claim.leaseUntil?.getTime() === plus(160).getTime())).toBe(true);

    // They are leased now; "later" is not due, and "held" is still held.
    expect(await queue.claim(5, plus(160), plus(10))).toEqual([]);
    // Once its lease has run out "held" comes back, and "later" with it as soon as it is due.
    const afterLeases = await queue.claim(5, plus(300), plus(110));
    expect(afterLeases.map((claim) => claim.marketId).sort()).toEqual(["held", "later"]);
  });

  it("removes a row, and removing it again is not an error", async () => {
    const { store, queue } = await storeWithRegisteredTenant();
    await queue.add(pending("m-1"));

    await queue.remove(TENANT_A, "m-1");
    await queue.remove(TENANT_A, "m-1");

    expect(store.snapshot().pendingOpenings).toEqual([]);
  });
});

describe("MemoryStore due markets", () => {
  const open = (n: number, closesAt: number, tenantId = TENANT_A): Market => draftMarket(n, { status: "open", closeTime: plus(closesAt) }, tenantId);

  it("claims the open market that has been due the longest, passing over the ids it is told to", async () => {
    const { tenant } = await storeWithTenant();
    const { markets } = tenant.repositories;
    for (const market of [open(1, 20), open(2, 10), open(3, 10), open(4, 31), draftMarket(5, { closeTime: plus(0) })]) await markets.insert(market);

    expect(await markets.hasDue(plus(9))).toBe(false);
    expect(await markets.hasDue(plus(10))).toBe(true);
    expect((await markets.claimDue(plus(30), []))?.id).toBe(marketId(2));
    expect((await markets.claimDue(plus(30), [marketId(2)]))?.id).toBe(marketId(3));
    expect((await markets.claimDue(plus(30), [marketId(2), marketId(3)]))?.id).toBe(marketId(1));
    expect(await markets.claimDue(plus(30), [marketId(1), marketId(2), marketId(3)])).toBeNull();
  });

  it("sees the due markets of its own tenant only", async () => {
    const { store, tenant } = await storeWithTenant();
    const other = await registerTenant(store, TENANT_B);
    await other.repositories.markets.insert(open(1, 0, TENANT_B));

    expect(await tenant.repositories.markets.hasDue(plus(5))).toBe(false);
    expect(await tenant.repositories.markets.claimDue(plus(5), [])).toBeNull();
  });

  it("lists the registered tenants in the order of their ids", async () => {
    const store = new MemoryStore();
    await registerTenant(store, TENANT_B);
    await registerTenant(store, TENANT_A);

    expect(await store.repositories.tenants.listIds()).toEqual([TENANT_A, TENANT_B]);
  });
});
