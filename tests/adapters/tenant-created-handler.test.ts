import { describe, expect, it } from "vitest";
import { MemoryStore } from "../../src/adapters/memory/memory-store.js";
import { handleTenantMessage } from "../../src/adapters/nats/tenant-created-handler.js";
import { TENANT_CREATED_TYPE, TENANT_REACTIVATED_TYPE, TENANT_SUSPENDED_TYPE } from "../../src/domain/tenant.js";
import { ChangeTenantStatus } from "../../src/usecases/change-tenant-status.js";
import { ProvisionTenant } from "../../src/usecases/provision-tenant.js";
import type { ChangeTenantStatusUseCase, ProvisionTenantUseCase } from "../../src/usecases/use-cases.js";
import { RecordingLogger, TENANT_A, TENANT_B, TestClock } from "../support/fakes.js";

const FIRST = "018f3c1e-7a00-7000-8000-000000000e01";
const SECOND = "018f3c1e-7a00-7000-8000-000000000e02";
const THIRD = "018f3c1e-7a00-7000-8000-000000000e03";

/** A TenantCreated message of the tenants service; a changed field that is undefined is left out. */
function tenantCreated(changes: Record<string, unknown> = {}): Record<string, unknown> {
  const message: Record<string, unknown> = {
    specversion: "1.0",
    id: FIRST,
    source: "/chance/tenants",
    type: TENANT_CREATED_TYPE,
    subject: `tenant/${TENANT_A}`,
    time: "2026-11-01T10:00:00.000Z",
    datacontenttype: "application/json",
    tenantid: TENANT_A,
    correlationid: "corr-1",
    causationid: "req-1",
    data: { tenantId: TENANT_A, slug: "acme" },
    ...changes,
  };
  for (const [field, value] of Object.entries(changes)) if (value === undefined) delete message[field];
  return message;
}

/** A TenantSuspended message (version 1) or, with `reactivated`, a TenantReactivated one (version 2). */
function statusEvent(reactivated: boolean, changes: Record<string, unknown> = {}): Record<string, unknown> {
  return tenantCreated({
    id: reactivated ? THIRD : SECOND,
    type: reactivated ? TENANT_REACTIVATED_TYPE : TENANT_SUSPENDED_TYPE,
    data: reactivated
      ? { tenantId: TENANT_A, statusVersion: 2, reactivatedAt: "2026-11-02T10:00:00.000Z" }
      : { tenantId: TENANT_A, reason: "spam", statusVersion: 1, suspendedAt: "2026-11-01T11:00:00.000Z" },
    ...changes,
  });
}

const bytes = (body: unknown): Uint8Array => new TextEncoder().encode(typeof body === "string" ? body : JSON.stringify(body));

function service() {
  const store = new MemoryStore();
  const logger = new RecordingLogger();
  const clock = new TestClock();
  const provision = new ProvisionTenant({ store, clock, logger });
  const changeStatus = new ChangeTenantStatus({ store, clock, logger });
  const deliver = (
    body: unknown,
    useCases: { provision?: ProvisionTenantUseCase; changeStatus?: ChangeTenantStatusUseCase } = {},
  ) => handleTenantMessage(bytes(body), { provision, changeStatus, ...useCases }, logger);
  return { store, logger, provision, changeStatus, deliver };
}

describe("handleTenantMessage", () => {
  it("provisions the tenant and notes the event in the inbox before it says ack", async () => {
    const { store, deliver } = service();

    expect(await deliver(tenantCreated())).toBe("ack");

    expect(store.snapshot().tenants).toEqual([TENANT_A]);
    expect(store.snapshot().inbox).toEqual([{ consumer: "tenant-created", eventId: FIRST, eventType: TENANT_CREATED_TYPE, processedAt: new TestClock().now() }]);
  });

  it("registers the tenant of the tenantid attribute, in lower case", async () => {
    const { store, deliver } = service();

    await deliver(tenantCreated({ tenantid: TENANT_A.toUpperCase(), data: {} }));

    expect(store.snapshot().tenants).toEqual([TENANT_A]);
  });

  it("acknowledges an event that arrives a second time and changes nothing", async () => {
    const { store, logger, deliver } = service();
    await deliver(tenantCreated());
    const before = store.snapshot();

    expect(await deliver(tenantCreated())).toBe("ack");

    expect(store.snapshot()).toEqual(before);
    expect(logger.messages("info")).toContain("TenantCreated was processed before; nothing changed");
  });

  it("keeps events of two tenants apart", async () => {
    const { store, deliver } = service();

    await deliver(tenantCreated());
    await deliver(tenantCreated({ id: SECOND, tenantid: TENANT_B, data: { tenantId: TENANT_B } }));

    expect(store.snapshot().tenants).toEqual([TENANT_A, TENANT_B]);
    expect(store.snapshot().inbox.map((entry) => entry.eventId)).toEqual([FIRST, SECOND]);
  });

  it.each([
    ["is not JSON", "{broken"],
    ["is an empty body", ""],
    ["is a JSON array", "[1, 2]"],
    ["is JSON null", "null"],
    ["is no CloudEvent 1.0", tenantCreated({ specversion: "0.3" })],
    ["is of another type", tenantCreated({ type: "si.chance.tenants.MemberJoined.v1" })],
    ["is of a newer version", tenantCreated({ type: "si.chance.tenants.TenantCreated.v2" })],
    ["has no id", tenantCreated({ id: undefined })],
    ["has an id that is no UUID", tenantCreated({ id: "event-1" })],
    ["has no tenantid", tenantCreated({ tenantid: undefined })],
    ["has a tenantid that is no UUID", tenantCreated({ tenantid: "acme" })],
    ["names another tenant in its data", tenantCreated({ data: { tenantId: TENANT_B } })],
    ["is a TenantSuspended without a status version", statusEvent(false, { data: { tenantId: TENANT_A } })],
    ["is a TenantReactivated of a newer version", statusEvent(true, { type: "si.chance.tenants.TenantReactivated.v2" })],
    ["is a TenantSuspended that names another tenant in its data", statusEvent(false, { data: { tenantId: TENANT_B, statusVersion: 1 } })],
  ])("logs a message that %s and acknowledges it, so that it cannot block the ones behind it", async (_what, body) => {
    const { store, logger, deliver } = service();

    expect(await deliver(body)).toBe("ack");

    expect(store.snapshot()).toEqual({ tenants: [], tenantStatuses: {}, markets: [], outbox: [], inbox: [], pendingOpenings: [] });
    expect(logger.lines.map((line) => line.level)).toEqual(["warn"]);
  });

  it("asks for a new delivery when the use case fails, and logs the ids of the event", async () => {
    const { store, logger, deliver } = service();
    const down: ProvisionTenantUseCase = { execute: () => Promise.reject(new Error("database is down")) };

    expect(await deliver(tenantCreated(), { provision: down })).toBe("redeliver");

    const [failure, ...others] = logger.lines;
    expect(others).toEqual([]);
    expect(failure).toMatchObject({ level: "error", fields: { tenantId: TENANT_A, eventId: FIRST, eventType: TENANT_CREATED_TYPE, correlationId: "corr-1" } });
    // The broker delivers it again once the database is back.
    expect(await deliver(tenantCreated())).toBe("ack");
    expect(store.snapshot().tenants).toEqual([TENANT_A]);
  });

  it("leaves no inbox entry when the registration fails inside the transaction", async () => {
    const { store, logger, deliver } = service();
    const transaction = store.transaction.bind(store);
    store.transaction = ((work: Parameters<typeof transaction>[0]) =>
      transaction((repositories) => work({ ...repositories, tenants: { ...repositories.tenants, provision: () => Promise.reject(new Error("a migration failed")) } }))) as typeof store.transaction;

    expect(await deliver(tenantCreated())).toBe("redeliver");

    expect(store.snapshot().inbox).toEqual([]);
    expect(store.snapshot().tenants).toEqual([]);
    expect(logger.lines.at(-1)?.level).toBe("error");
  });

  describe("TenantSuspended and TenantReactivated", () => {
    it("freezes the tenant and notes the event under the status consumer before it says ack", async () => {
      const { store, deliver } = service();
      await deliver(tenantCreated());

      expect(await deliver(statusEvent(false))).toBe("ack");

      expect(store.snapshot().tenantStatuses).toEqual({ [TENANT_A]: { status: "suspended", statusVersion: 1 } });
      expect(store.snapshot().inbox.map((entry) => [entry.consumer, entry.eventId, entry.eventType])).toEqual([
        ["tenant-created", FIRST, TENANT_CREATED_TYPE],
        ["tenant-status", SECOND, TENANT_SUSPENDED_TYPE],
      ]);
    });

    it("lets the tenant work again after TenantReactivated", async () => {
      const { store, deliver } = service();
      await deliver(statusEvent(false));

      expect(await deliver(statusEvent(true))).toBe("ack");

      expect(store.snapshot().tenantStatuses).toEqual({ [TENANT_A]: { status: "active", statusVersion: 2 } });
    });

    it("acknowledges an event that arrives a second time and changes nothing", async () => {
      const { store, logger, deliver } = service();
      await deliver(statusEvent(false));
      const before = store.snapshot();

      expect(await deliver(statusEvent(false))).toBe("ack");

      expect(store.snapshot()).toEqual(before);
      expect(logger.messages("info")).toContain("The status event was processed before; nothing changed");
    });

    it("asks for a new delivery when the use case fails, and applies the event once the store is back", async () => {
      const { store, logger, deliver } = service();
      const down: ChangeTenantStatusUseCase = { execute: () => Promise.reject(new Error("database is down")) };

      expect(await deliver(statusEvent(false), { changeStatus: down })).toBe("redeliver");

      expect(logger.lines).toEqual([
        expect.objectContaining({ level: "error", fields: expect.objectContaining({ tenantId: TENANT_A, eventId: SECOND, eventType: TENANT_SUSPENDED_TYPE, correlationId: "corr-1" }) }),
      ]);
      expect(await deliver(statusEvent(false))).toBe("ack");
      expect(store.snapshot().tenantStatuses[TENANT_A]?.status).toBe("suspended");
    });
  });
});
