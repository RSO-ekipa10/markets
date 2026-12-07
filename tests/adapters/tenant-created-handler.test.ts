import { describe, expect, it } from "vitest";
import { MemoryStore } from "../../src/adapters/memory/memory-store.js";
import { handleTenantCreatedMessage } from "../../src/adapters/nats/tenant-created-handler.js";
import { TENANT_CREATED_TYPE } from "../../src/domain/tenant.js";
import { ProvisionTenant } from "../../src/usecases/provision-tenant.js";
import type { ProvisionTenantUseCase } from "../../src/usecases/use-cases.js";
import { RecordingLogger, TENANT_A, TENANT_B, TestClock } from "../support/fakes.js";

const FIRST = "018f3c1e-7a00-7000-8000-000000000e01";
const SECOND = "018f3c1e-7a00-7000-8000-000000000e02";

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

const bytes = (body: unknown): Uint8Array => new TextEncoder().encode(typeof body === "string" ? body : JSON.stringify(body));

function service() {
  const store = new MemoryStore();
  const logger = new RecordingLogger();
  const provision = new ProvisionTenant({ store, clock: new TestClock(), logger });
  const deliver = (body: unknown, useCase: ProvisionTenantUseCase = provision) => handleTenantCreatedMessage(bytes(body), useCase, logger);
  return { store, logger, provision, deliver };
}

describe("handleTenantCreatedMessage", () => {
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
  ])("logs a message that %s and acknowledges it, so that it cannot block the ones behind it", async (_what, body) => {
    const { store, logger, deliver } = service();

    expect(await deliver(body)).toBe("ack");

    expect(store.snapshot()).toEqual({ tenants: [], markets: [], outbox: [], inbox: [], pendingOpenings: [] });
    expect(logger.lines.map((line) => line.level)).toEqual(["warn"]);
  });

  it("asks for a new delivery when the use case fails, and logs the ids of the event", async () => {
    const { store, logger, provision, deliver } = service();
    const down: ProvisionTenantUseCase = { execute: () => Promise.reject(new Error("database is down")) };

    expect(await deliver(tenantCreated(), down)).toBe("redeliver");

    const [failure, ...others] = logger.lines;
    expect(others).toEqual([]);
    expect(failure).toMatchObject({ level: "error", fields: { tenantId: TENANT_A, eventId: FIRST, correlationId: "corr-1" } });
    // The broker delivers it again once the database is back.
    expect(await deliver(tenantCreated(), provision)).toBe("ack");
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
});
