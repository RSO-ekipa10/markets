import { describe, expect, it } from "vitest";
import { MemoryStore } from "../../src/adapters/memory/memory-store.js";
import type { TenantCreatedNotice } from "../../src/domain/tenant.js";
import { ProvisionTenant } from "../../src/usecases/provision-tenant.js";
import type { SharedRepositories, Store } from "../../src/usecases/ports.js";
import { TENANT_CREATED_CONSUMER } from "../../src/usecases/support.js";
import { RecordingLogger, TENANT_A, TENANT_B, TestClock } from "../support/fakes.js";
import { createCore, tenantAdmin } from "./core.js";

const TYPE = "si.chance.tenants.TenantCreated.v1";

function tenantCreated(eventId: string, tenantId = TENANT_A, name: string | null = "Acme"): TenantCreatedNotice {
  return { eventId, eventType: TYPE, tenantId, correlationId: "corr-1", name };
}

/** A handler on `memory`, or on a store wrapped around it. */
function handlerOn(memory: MemoryStore, store: Store = memory) {
  const clock = new TestClock();
  const logger = new RecordingLogger();
  return { clock, logger, handle: new ProvisionTenant({ store, clock, logger }) };
}

/** Wraps the store so that `tenants.provision` of its transactions fails while `broken.on` is set. */
function withFlakyProvisioning(memory: MemoryStore, broken: { on: boolean }): Store {
  return {
    repositories: memory.repositories,
    forTenant: (tenantId) => memory.forTenant(tenantId),
    withRelayLock: (work) => memory.withRelayLock(work),
    ping: () => memory.ping(),
    transaction: (work) =>
      memory.transaction((repositories: SharedRepositories) => {
        const provision: SharedRepositories["tenants"]["provision"] = (tenantId, now) =>
          broken.on ? Promise.reject(new Error("migration failed")) : repositories.tenants.provision(tenantId, now);
        return work({ ...repositories, tenants: { ...repositories.tenants, provision } });
      }),
  };
}

describe("ProvisionTenant", () => {
  it("registers the tenant and records the event in the inbox in one commit", async () => {
    const memory = new MemoryStore();
    const { handle, clock, logger } = handlerOn(memory);
    expect(await memory.forTenant(TENANT_A)).toBeNull();

    await expect(handle.execute(tenantCreated("event-1"))).resolves.toBe("provisioned");

    expect(memory.snapshot().tenants).toEqual([TENANT_A]);
    expect(memory.snapshot().tenantNames).toEqual({ [TENANT_A]: "Acme" });
    expect(memory.snapshot().inbox).toEqual([{ consumer: TENANT_CREATED_CONSUMER, eventId: "event-1", eventType: TYPE, processedAt: clock.now() }]);
    expect(await memory.forTenant(TENANT_A)).not.toBeNull();
    expect(logger.lines).toEqual([expect.objectContaining({ level: "info", fields: { tenantId: TENANT_A, eventId: "event-1", correlationId: "corr-1" } })]);
  });

  it("registers a tenant whose event has no usable name", async () => {
    const memory = new MemoryStore();

    await expect(handlerOn(memory).handle.execute(tenantCreated("event-1", TENANT_A, null))).resolves.toBe("provisioned");

    expect(memory.snapshot()).toMatchObject({ tenants: [TENANT_A], tenantNames: {} });
  });

  describe("repeated events", () => {
    it("changes nothing when the same event is delivered again", async () => {
      const memory = new MemoryStore();
      const { handle } = handlerOn(memory);
      await handle.execute(tenantCreated("event-1"));
      const afterFirst = memory.snapshot();

      await expect(handle.execute(tenantCreated("event-1"))).resolves.toBe("duplicate");

      expect(memory.snapshot()).toEqual(afterFirst);
    });

    it("provisions the tenant only once when a second event names it again", async () => {
      const memory = new MemoryStore();
      const { handle } = handlerOn(memory);
      await handle.execute(tenantCreated("event-1"));

      await expect(handle.execute(tenantCreated("event-2"))).resolves.toBe("provisioned");

      expect(memory.snapshot().tenants).toEqual([TENANT_A]);
      expect(memory.snapshot().inbox.map((entry) => entry.eventId)).toEqual(["event-1", "event-2"]);
    });

    describe("for a tenant that has no name, whose event an older version of the service has handled", () => {
      /** The event is in the inbox and the tenant is registered, but the name was not kept. */
      async function handledWithoutName() {
        const memory = new MemoryStore();
        const older = handlerOn(memory);
        await older.handle.execute(tenantCreated("event-1", TENANT_A, null));
        return { memory, ...handlerOn(memory) };
      }

      it("adds the name and nothing else: no second provisioning, inbox entry or event", async () => {
        const { memory, handle, logger } = await handledWithoutName();
        const before = memory.snapshot();

        await expect(handle.execute(tenantCreated("event-1"))).resolves.toBe("named");

        expect(memory.snapshot()).toEqual({ ...before, tenantNames: { [TENANT_A]: "Acme" } });
        expect(logger.messages("info")).toEqual(["TenantCreated was processed before; the tenant had no name and has one now"]);
      });

      it("does so once: the next repeat changes nothing, not even with another name", async () => {
        const { memory, handle } = await handledWithoutName();
        await handle.execute(tenantCreated("event-1"));
        const named = memory.snapshot();

        await expect(handle.execute(tenantCreated("event-1"))).resolves.toBe("duplicate");
        await expect(handle.execute(tenantCreated("event-1", TENANT_A, "Acme before"))).resolves.toBe("duplicate");

        expect(memory.snapshot()).toEqual(named);
      });

      it("changes nothing when the repeat has no usable name either", async () => {
        const { memory, handle } = await handledWithoutName();
        const before = memory.snapshot();

        await expect(handle.execute(tenantCreated("event-1", TENANT_A, null))).resolves.toBe("duplicate");

        expect(memory.snapshot()).toEqual(before);
      });
    });

    it("logs the duplicate as such", async () => {
      const { handle, logger } = handlerOn(new MemoryStore());
      await handle.execute(tenantCreated("event-1"));

      await handle.execute(tenantCreated("event-1"));

      expect(logger.messages("info")).toEqual(["Tenant provisioned", "TenantCreated was processed before; nothing changed"]);
    });
  });

  it("provisions two tenants independently", async () => {
    const memory = new MemoryStore();
    const { handle } = handlerOn(memory);

    await handle.execute(tenantCreated("event-a", TENANT_A));
    await handle.execute(tenantCreated("event-b", TENANT_B));

    expect(memory.snapshot().tenants).toEqual([TENANT_A, TENANT_B]);
  });

  it("makes the tenant usable: its use cases stop answering 503", async () => {
    const core = await createCore({ provision: false });
    await expect(core.useCases.listMarkets.execute({ actor: tenantAdmin() })).rejects.toMatchObject({ code: "tenant_not_ready" });

    await core.useCases.provisionTenant.execute(tenantCreated("event-1"));

    await expect(core.useCases.listMarkets.execute({ actor: tenantAdmin() })).resolves.toEqual({ items: [], nextCursor: null });
  });

  it("rolls the inbox entry back when provisioning fails, so the redelivery provisions the tenant", async () => {
    const memory = new MemoryStore();
    const broken = { on: true };
    const { handle } = handlerOn(memory, withFlakyProvisioning(memory, broken));

    await expect(handle.execute(tenantCreated("event-1"))).rejects.toThrow("migration failed");
    expect(memory.snapshot()).toMatchObject({ tenants: [], inbox: [] });

    broken.on = false;
    await expect(handle.execute(tenantCreated("event-1"))).resolves.toBe("provisioned");
    expect(memory.snapshot().tenants).toEqual([TENANT_A]);
  });
});
