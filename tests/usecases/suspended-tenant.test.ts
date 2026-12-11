import { describe, expect, it } from "vitest";
import { TenantSuspended } from "../../src/usecases/errors.js";
import { requireActiveTenant } from "../../src/usecases/support.js";
import { TENANT_A, TENANT_B, createCore, createDraft, createClosedMarket, createOpenMarket, tenantAdmin, trader } from "./core.js";
import type { Core } from "./core.js";

// While an organization is suspended, creating, opening, closing and resolving its markets are refused and nothing is
// written; reads keep working, and other tenants are not affected.

let version = 0;
async function setStatus(core: Core, status: "suspended" | "active", tenantId = TENANT_A): Promise<void> {
  version += 1;
  await core.useCases.changeTenantStatus.execute({
    eventId: `00000000-0000-7000-8000-${String(version).padStart(12, "0")}`,
    eventType: `si.chance.tenants.${status === "suspended" ? "TenantSuspended" : "TenantReactivated"}.v1`,
    tenantId,
    correlationId: null,
    status,
    statusVersion: version,
  });
}

const refused = { kind: "forbidden", code: "tenant_suspended" };

describe("TenantSuspended", () => {
  it("is a 403 kind with the code tenant_suspended", () => {
    expect(new TenantSuspended()).toMatchObject({ kind: "forbidden", code: "tenant_suspended", name: "TenantSuspended" });
  });
});

describe("a suspended tenant", () => {
  it("cannot create a market, and nothing is stored", async () => {
    const core = await createCore();
    await setStatus(core, "suspended");

    await expect(core.useCases.createMarket.execute({ actor: tenantAdmin(), question: "Will the new bridge open before 2027?", closeTime: "2026-11-02T10:00:00.000Z", startingPrice: 0.4, fundingAmount: 500 })).rejects.toMatchObject(refused);

    expect(core.store.snapshot().markets).toEqual([]);
  });

  it("cannot open a market: trading is not called and the draft stays a draft", async () => {
    const core = await createCore();
    const draft = await createDraft(core);
    await setStatus(core, "suspended");

    await expect(core.useCases.openMarket.execute({ actor: tenantAdmin(), marketId: draft.id })).rejects.toMatchObject(refused);

    expect(core.funding.calls).toEqual([]);
    expect(core.store.snapshot().markets).toMatchObject([{ id: draft.id, status: "draft", version: 1 }]);
    expect(core.store.snapshot().pendingOpenings).toEqual([]);
  });

  it("cannot close a market: it stays open and no event is written", async () => {
    const core = await createCore();
    const open = await createOpenMarket(core);
    const eventsBefore = core.store.snapshot().outbox.length;
    await setStatus(core, "suspended");

    await expect(core.useCases.closeMarket.execute({ actor: tenantAdmin(), marketId: open.id })).rejects.toMatchObject(refused);

    expect(core.store.snapshot().markets).toMatchObject([{ id: open.id, status: "open", version: open.version }]);
    expect(core.store.snapshot().outbox).toHaveLength(eventsBefore);
  });

  it("cannot resolve a market: it stays closed and no event is written", async () => {
    const core = await createCore();
    const closed = await createClosedMarket(core);
    const eventsBefore = core.store.snapshot().outbox.length;
    await setStatus(core, "suspended");

    await expect(core.useCases.resolveMarket.execute({ actor: tenantAdmin(), marketId: closed.id, outcome: "YES" })).rejects.toMatchObject(refused);

    expect(core.store.snapshot().markets).toMatchObject([{ id: closed.id, status: "closed" }]);
    expect(core.store.snapshot().outbox).toHaveLength(eventsBefore);
  });

  it("is refused before the market is looked up, so a missing market answers the same", async () => {
    const core = await createCore();
    await setStatus(core, "suspended");

    await expect(core.useCases.closeMarket.execute({ actor: tenantAdmin(), marketId: "00000000-0000-7000-8000-0000000000ff" })).rejects.toMatchObject(refused);
  });

  it("still turns a trader away with forbidden, not tenant_suspended", async () => {
    const core = await createCore();
    await setStatus(core, "suspended");

    await expect(core.useCases.closeMarket.execute({ actor: trader(), marketId: "x" })).rejects.toMatchObject({ kind: "forbidden", code: "forbidden" });
  });

  it("can still list and read its markets, admins and traders alike", async () => {
    const core = await createCore();
    const open = await createOpenMarket(core);
    await setStatus(core, "suspended");

    await expect(core.useCases.listMarkets.execute({ actor: tenantAdmin() })).resolves.toMatchObject({ items: [{ id: open.id }] });
    await expect(core.useCases.listMarkets.execute({ actor: trader() })).resolves.toMatchObject({ items: [{ id: open.id }] });
    await expect(core.useCases.getMarket.execute({ actor: trader(), marketId: open.id })).resolves.toMatchObject({ id: open.id });
  });

  it("leaves another tenant alone", async () => {
    const core = await createCore();
    await setStatus(core, "suspended", TENANT_A);

    const other = await createOpenMarket(core, tenantAdmin("admin-1", TENANT_B));

    expect(other).toMatchObject({ tenantId: TENANT_B, status: "open" });
  });

  it("works again after TenantReactivated, with the markets it had", async () => {
    const core = await createCore();
    const open = await createOpenMarket(core);
    await setStatus(core, "suspended");
    await setStatus(core, "active");

    await expect(core.useCases.closeMarket.execute({ actor: tenantAdmin(), marketId: open.id })).resolves.toMatchObject({ status: "closed" });
  });

  it("is ignored by an event of an older version: a late reactivation does not lift a newer suspension", async () => {
    const core = await createCore();
    await core.useCases.changeTenantStatus.execute({ eventId: "e-new", eventType: "si.chance.tenants.TenantSuspended.v1", tenantId: TENANT_A, correlationId: null, status: "suspended", statusVersion: 5 });
    await core.useCases.changeTenantStatus.execute({ eventId: "e-old", eventType: "si.chance.tenants.TenantReactivated.v1", tenantId: TENANT_A, correlationId: null, status: "active", statusVersion: 4 });

    await expect(createDraft(core)).rejects.toMatchObject(refused);
  });

  it("settles an opening that began before the suspension: the retry still funds and opens the market", async () => {
    const core = await createCore();
    core.funding.enqueue({ kind: "unknown", reason: "timeout" });
    const draft = await createDraft(core);
    const { state } = await core.useCases.openMarket.execute({ actor: tenantAdmin(), marketId: draft.id });
    expect(state).toBe("opening");
    await setStatus(core, "suspended");
    const [row] = core.store.snapshot().pendingOpenings;

    const outcome = await core.useCases.retryOpening.execute(row!);

    expect(outcome).toMatchObject({ kind: "opened" });
    expect(core.store.snapshot().markets).toMatchObject([{ id: draft.id, status: "open" }]);
  });
});

describe("requireActiveTenant", () => {
  it("returns the tenant's store while it is active, and refuses it once suspended", async () => {
    const core = await createCore();
    await expect(requireActiveTenant(core.store, TENANT_A)).resolves.toMatchObject({ tenantId: TENANT_A });

    await setStatus(core, "suspended");

    await expect(requireActiveTenant(core.store, TENANT_A)).rejects.toBeInstanceOf(TenantSuspended);
    await expect(requireActiveTenant(core.store, TENANT_B)).resolves.toMatchObject({ tenantId: TENANT_B });
  });

  it("still says tenant_not_ready for a tenant without a schema", async () => {
    const core = await createCore({ provision: false });

    await expect(requireActiveTenant(core.store, TENANT_A)).rejects.toMatchObject({ code: "tenant_not_ready" });
  });
});
