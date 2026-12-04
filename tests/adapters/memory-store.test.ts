import { describe, expect, it } from "vitest";
import { MemoryStore } from "../../src/adapters/memory/memory-store.js";
import { newMarket } from "../../src/domain/market.js";
import type { Market, MarketStatus } from "../../src/domain/market.js";
import type { TenantStore } from "../../src/usecases/ports.js";
import { RecordingLogger, TENANT_A, TENANT_B } from "../support/fakes.js";

const NOW = new Date("2026-11-01T10:00:00.000Z");
const RULES = { fundingMin: 100, fundingMax: 100_000, minLeadMs: 300_000 };
const at = (seconds: number) => new Date(NOW.getTime() + seconds * 1000);
const idOf = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, "0")}`;

function market(n: number, overrides: Partial<Market> = {}, tenantId = TENANT_A): Market {
  const draft = newMarket(
    { id: idOf(n), tenantId, question: "Will the bridge open in time?", closeTime: "2026-11-02T10:00:00.000Z", startingPrice: 0.5, fundingAmount: 500, createdBy: "admin-1", now: NOW },
    RULES,
  );
  return { ...draft, ...overrides };
}

async function tenantOf(store: MemoryStore, tenantId = TENANT_A): Promise<TenantStore> {
  await store.repositories.tenants.provision(tenantId, NOW);
  const tenant = await store.forTenant(tenantId);
  if (!tenant) throw new Error("the tenant was just registered");
  return tenant;
}

const entry = (consumer: string, eventId: string, seconds: number) => ({ consumer, eventId, eventType: "t", processedAt: at(seconds) });

describe("MemoryStore, tenants", () => {
  it("answers null for a tenant that has no schema, and registers one on provision", async () => {
    const store = new MemoryStore();
    expect(await store.forTenant(TENANT_A)).toBeNull();
    expect(await store.repositories.tenants.isRegistered(TENANT_A)).toBe(false);

    await store.repositories.tenants.provision(TENANT_A, NOW);
    await store.repositories.tenants.provision(TENANT_A, NOW);

    expect(await store.repositories.tenants.isRegistered(TENANT_A)).toBe(true);
    expect((await store.forTenant(TENANT_A))?.tenantId).toBe(TENANT_A);
    expect(store.snapshot().tenants).toEqual([TENANT_A]);
  });

  it("with autoProvision registers a tenant on its first use and logs it once", async () => {
    const logger = new RecordingLogger();
    const store = new MemoryStore({ autoProvision: true, logger });

    await store.forTenant(TENANT_A);
    await store.forTenant(TENANT_A);
    await store.forTenant(TENANT_B);

    expect(store.snapshot().tenants).toEqual([TENANT_A, TENANT_B]);
    expect(logger.lines).toEqual([
      expect.objectContaining({ level: "info", message: "APP_ENV=local: tenant provisioned on first use", fields: { tenantId: TENANT_A } }),
      expect.objectContaining({ level: "info", fields: { tenantId: TENANT_B } }),
    ]);
  });

  it("autoProvision without a logger still registers", async () => {
    const store = new MemoryStore({ autoProvision: true });

    expect(await store.forTenant(TENANT_A)).not.toBeNull();
  });

  it("keeps the markets of one tenant invisible to the store of another", async () => {
    const store = new MemoryStore();
    const a = await tenantOf(store, TENANT_A);
    const b = await tenantOf(store, TENANT_B);
    await a.repositories.markets.insert(market(1));

    expect(await b.repositories.markets.findById(idOf(1))).toBeNull();
    expect(await b.repositories.markets.list({ statuses: ["draft"], limit: 10, beforeId: null })).toEqual([]);
    expect((await a.repositories.markets.findById(idOf(1)))?.version).toBe(1);
  });
});

describe("MemoryStore, markets", () => {
  it("refuses a duplicate id and a market of another tenant, as the schema's key and the tenant's own table would", async () => {
    const store = new MemoryStore();
    const a = await tenantOf(store);
    await a.repositories.markets.insert(market(1));

    await expect(a.repositories.markets.insert(market(1))).rejects.toThrow("exists already");
    await expect(a.repositories.markets.insert(market(2, {}, TENANT_B))).rejects.toThrow("belongs to tenant");
    expect(store.snapshot().markets).toHaveLength(1);
  });

  it("lists newest first (id descending), by status, after a cursor id and up to the limit", async () => {
    const store = new MemoryStore();
    const a = await tenantOf(store);
    const statuses: MarketStatus[] = ["draft", "open", "open", "closed", "open"];
    for (const [index, status] of statuses.entries()) await a.repositories.markets.insert(market(index + 1, { status }));

    const ids = async (query: { statuses: MarketStatus[]; limit: number; beforeId: string | null }) => (await a.repositories.markets.list(query)).map((m) => m.id);

    expect(await ids({ statuses: ["draft", "open", "closed"], limit: 10, beforeId: null })).toEqual([5, 4, 3, 2, 1].map(idOf));
    expect(await ids({ statuses: ["open"], limit: 10, beforeId: null })).toEqual([5, 3, 2].map(idOf));
    expect(await ids({ statuses: ["open"], limit: 2, beforeId: null })).toEqual([5, 3].map(idOf));
    expect(await ids({ statuses: ["open"], limit: 10, beforeId: idOf(3) })).toEqual([idOf(2)]);
    expect(await ids({ statuses: ["resolved"], limit: 10, beforeId: null })).toEqual([]);
  });

  it("hands out copies: changing a returned market changes nothing in the store", async () => {
    const store = new MemoryStore();
    const a = await tenantOf(store);
    await a.repositories.markets.insert(market(1));

    const read = await a.repositories.markets.findById(idOf(1));
    (read as { question: string }).question = "changed";
    read?.closeTime.setUTCFullYear(2030);

    const again = await a.repositories.markets.findById(idOf(1));
    expect(again?.question).toBe("Will the bridge open in time?");
    expect(again?.closeTime.toISOString()).toBe("2026-11-02T10:00:00.000Z");
    expect(store.snapshot().markets[0]?.question).toBe("Will the bridge open in time?");
  });

  it("snapshot is a deep copy", async () => {
    const store = new MemoryStore();
    const a = await tenantOf(store);
    await a.repositories.markets.insert(market(1));

    store.snapshot().markets.length = 0;

    expect(store.snapshot().markets).toHaveLength(1);
  });
});

describe("MemoryStore, transactions", () => {
  it("commits what the callback wrote, and leaves nothing behind when it fails", async () => {
    const store = new MemoryStore();
    const a = await tenantOf(store);

    await a.transaction(async (repositories) => {
      await repositories.markets.insert(market(1));
      await repositories.inbox.record(entry("c", "event-1", 1));
    });
    await expect(
      a.transaction(async (repositories) => {
        await repositories.markets.insert(market(2));
        await repositories.inbox.record(entry("c", "event-2", 2));
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");

    const state = store.snapshot();
    expect(state.markets.map((m) => m.id)).toEqual([idOf(1)]);
    expect(state.inbox.map((row) => row.eventId)).toEqual(["event-1"]);
  });

  it("runs the shared transaction (inbox, registry) as one unit too", async () => {
    const store = new MemoryStore();

    await expect(
      store.transaction(async (repositories) => {
        await repositories.tenants.provision(TENANT_A, NOW);
        await repositories.inbox.record(entry("c", "e", 0));
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");

    expect(store.snapshot()).toMatchObject({ tenants: [], inbox: [] });
  });

  it("runs transactions one by one, so two that read and then write lose no update", async () => {
    const store = new MemoryStore();
    const a = await tenantOf(store);
    const counted = async (id: number) =>
      a.transaction(async (repositories) => {
        const seen = (await repositories.markets.list({ statuses: ["draft"], limit: 10, beforeId: null })).length;
        await new Promise((resolve) => setTimeout(resolve, 5));
        await repositories.markets.insert(market(id, { version: seen + 1 }));
        return seen;
      });

    const seen = await Promise.all([counted(1), counted(2), counted(3)]);

    expect(seen).toEqual([0, 1, 2]);
    expect(store.snapshot().markets.map((m) => m.version)).toEqual([1, 2, 3]);
  });

  it("makes a call outside a transaction wait for the one in progress, so that its write is not lost", async () => {
    const store = new MemoryStore();
    const a = await tenantOf(store);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const running = a.transaction(async (repositories) => {
      await repositories.inbox.record(entry("c", "inside", 1));
      await gate;
    });
    let outsideDone = false;
    const outside = store.repositories.inbox.record(entry("c", "outside", 2)).then(() => (outsideDone = true));

    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(outsideDone).toBe(false);
    release();
    await Promise.all([running, outside]);

    expect(store.snapshot().inbox.map((row) => row.eventId).sort()).toEqual(["inside", "outside"]);
  });

  it("keeps working after a failed transaction", async () => {
    const store = new MemoryStore();
    await expect(store.transaction(() => Promise.reject(new Error("first")))).rejects.toThrow("first");

    await expect(store.transaction(() => Promise.resolve("second"))).resolves.toBe("second");
    await expect(store.ping()).resolves.toBeUndefined();
  });
});

describe("MemoryStore, inbox", () => {
  it("records an inbox entry once per consumer and event id, and purges the old ones", async () => {
    const store = new MemoryStore();

    expect(await store.repositories.inbox.record(entry("tenant-created", "e1", 10))).toBe(true);
    expect(await store.repositories.inbox.record(entry("tenant-created", "e1", 99))).toBe(false);
    expect(await store.repositories.inbox.record(entry("other", "e1", 20))).toBe(true);
    expect(await store.repositories.inbox.record(entry("tenant-created", "e2", 30))).toBe(true);

    expect(await store.repositories.inbox.purge(at(25))).toBe(2);
    expect(store.snapshot().inbox.map((row) => `${row.consumer}/${row.eventId}`)).toEqual(["tenant-created/e2"]);
  });
});
