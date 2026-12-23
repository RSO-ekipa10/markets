import { describe, expect, it } from "vitest";
import { MemoryStore } from "../../src/adapters/memory/memory-store.js";
import type { TenantStatusNotice } from "../../src/domain/tenant.js";
import { ChangeTenantStatus } from "../../src/usecases/change-tenant-status.js";
import type { SharedRepositories, Store } from "../../src/usecases/ports.js";
import { TENANT_STATUS_CONSUMER } from "../../src/usecases/support.js";
import { RecordingLogger, TENANT_A, TENANT_B, TestClock } from "../support/fakes.js";
import { createCore } from "./core.js";

const SUSPENDED = "si.chance.tenants.TenantSuspended.v1";
const REACTIVATED = "si.chance.tenants.TenantReactivated.v1";

function notice(eventId: string, status: "suspended" | "active", statusVersion: number, tenantId = TENANT_A): TenantStatusNotice {
  return { eventId, eventType: status === "suspended" ? SUSPENDED : REACTIVATED, tenantId, correlationId: "corr-1", status, statusVersion };
}

function handlerOn(memory: MemoryStore, store: Store = memory) {
  const clock = new TestClock();
  const logger = new RecordingLogger();
  return { clock, logger, handle: new ChangeTenantStatus({ store, clock, logger }) };
}

const statusOf = (memory: MemoryStore, tenantId = TENANT_A) => memory.snapshot().tenantStatuses[tenantId];

describe("ChangeTenantStatus", () => {
  it("suspends a registered tenant and records the event in the inbox in one commit", async () => {
    const memory = new MemoryStore();
    const { handle, clock, logger } = handlerOn(memory);
    await memory.repositories.tenants.provision(TENANT_A, clock.now());

    await expect(handle.execute(notice("event-1", "suspended", 1))).resolves.toBe("applied");

    expect(statusOf(memory)).toEqual({ status: "suspended", statusVersion: 1 });
    expect(await memory.repositories.tenants.isSuspended(TENANT_A)).toBe(true);
    expect(memory.snapshot().inbox).toEqual([{ consumer: TENANT_STATUS_CONSUMER, eventId: "event-1", eventType: SUSPENDED, processedAt: clock.now() }]);
    expect(logger.lines).toEqual([
      expect.objectContaining({ level: "info", message: "Tenant status changed", fields: { tenantId: TENANT_A, eventId: "event-1", correlationId: "corr-1", status: "suspended", statusVersion: 1 } }),
    ]);
  });

  it("lets a later reactivation undo it, and a later suspension redo it", async () => {
    const memory = new MemoryStore();
    const { handle, clock } = handlerOn(memory);
    await memory.repositories.tenants.provision(TENANT_A, clock.now());

    await handle.execute(notice("event-1", "suspended", 1));
    await expect(handle.execute(notice("event-2", "active", 2))).resolves.toBe("applied");
    expect(await memory.repositories.tenants.isSuspended(TENANT_A)).toBe(false);
    await expect(handle.execute(notice("event-3", "suspended", 3))).resolves.toBe("applied");

    expect(statusOf(memory)).toEqual({ status: "suspended", statusVersion: 3 });
  });

  describe("the version guard (DM-04)", () => {
    it("changes nothing for an event whose version is not above the stored one, but notes it in the inbox", async () => {
      const memory = new MemoryStore();
      const { handle, clock, logger } = handlerOn(memory);
      await memory.repositories.tenants.provision(TENANT_A, clock.now());
      await handle.execute(notice("event-3", "suspended", 3));

      // The reactivation of version 2 was published before the suspension of version 3 and arrives after it.
      await expect(handle.execute(notice("event-2", "active", 2))).resolves.toBe("stale");
      // Same version, other event id: equally not newer.
      await expect(handle.execute(notice("event-3b", "active", 3))).resolves.toBe("stale");

      expect(statusOf(memory)).toEqual({ status: "suspended", statusVersion: 3 });
      expect(memory.snapshot().inbox.map((entry) => entry.eventId)).toEqual(["event-3", "event-2", "event-3b"]);
      expect(logger.messages("info").slice(1)).toEqual(Array(2).fill("The status event is older than the status held; nothing changed"));
    });

    it("changes nothing when the same event is delivered again", async () => {
      const memory = new MemoryStore();
      const { handle, clock, logger } = handlerOn(memory);
      await memory.repositories.tenants.provision(TENANT_A, clock.now());
      await handle.execute(notice("event-1", "suspended", 1));
      const afterFirst = memory.snapshot();

      await expect(handle.execute(notice("event-1", "suspended", 1))).resolves.toBe("duplicate");

      expect(memory.snapshot()).toEqual(afterFirst);
      expect(logger.messages("info")).toEqual(["Tenant status changed", "The status event was processed before; nothing changed"]);
    });

    it("keeps the status of one tenant apart from another's", async () => {
      const memory = new MemoryStore();
      const { handle, clock } = handlerOn(memory);
      for (const tenantId of [TENANT_A, TENANT_B]) await memory.repositories.tenants.provision(tenantId, clock.now());

      await handle.execute(notice("event-1", "suspended", 1, TENANT_B));

      expect(await memory.repositories.tenants.isSuspended(TENANT_A)).toBe(false);
      expect(await memory.repositories.tenants.isSuspended(TENANT_B)).toBe(true);
    });
  });

  describe("a suspension that arrives before TenantCreated", () => {
    it("registers the tenant first and suspends it, so the freeze is not lost", async () => {
      const core = await createCore({ provision: false });
      expect(await core.store.forTenant(TENANT_A)).toBeNull();

      await expect(core.useCases.changeTenantStatus.execute(notice("event-1", "suspended", 1))).resolves.toBe("applied");

      expect(core.store.snapshot().tenants).toEqual([TENANT_A]);
      expect(await core.store.repositories.tenants.isSuspended(TENANT_A)).toBe(true);
    });

    it("gets the name and leaves the status alone when TenantCreated is handled afterwards", async () => {
      const core = await createCore({ provision: false });
      await core.useCases.changeTenantStatus.execute(notice("event-1", "suspended", 1));

      await expect(
        core.useCases.provisionTenant.execute({ eventId: "created-1", eventType: "si.chance.tenants.TenantCreated.v1", tenantId: TENANT_A, correlationId: null, name: "Acme" }),
      ).resolves.toBe("provisioned");

      expect(core.store.snapshot()).toMatchObject({ tenants: [TENANT_A], tenantNames: { [TENANT_A]: "Acme" } });
      expect(statusOf(core.store)).toEqual({ status: "suspended", statusVersion: 1 });
    });

    it("rolls the registration and the inbox entry back when applying fails, so the redelivery starts over", async () => {
      const memory = new MemoryStore();
      let broken = true;
      const flaky: Store = {
        repositories: memory.repositories,
        forTenant: (tenantId) => memory.forTenant(tenantId),
        withRelayLock: (work) => memory.withRelayLock(work),
        ping: () => memory.ping(),
        transaction: (work) =>
          memory.transaction((repositories: SharedRepositories) => {
            const applyStatus: SharedRepositories["tenants"]["applyStatus"] = (...args) =>
              broken ? Promise.reject(new Error("store error")) : repositories.tenants.applyStatus(...args);
            return work({ ...repositories, tenants: { ...repositories.tenants, applyStatus } });
          }),
      };
      const { handle } = handlerOn(memory, flaky);

      await expect(handle.execute(notice("event-1", "suspended", 1))).rejects.toThrow("store error");
      expect(memory.snapshot()).toMatchObject({ tenants: [], inbox: [], tenantStatuses: {} });

      broken = false;
      await expect(handle.execute(notice("event-1", "suspended", 1))).resolves.toBe("applied");
      expect(statusOf(memory)).toEqual({ status: "suspended", statusVersion: 1 });
    });
  });
});
