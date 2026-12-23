import { describe, expect, it } from "vitest";
import { CloseMarket } from "../../src/usecases/close-market.js";
import { Conflict, NotFound, TenantNotReady } from "../../src/usecases/errors.js";
import { ResolveMarket } from "../../src/usecases/resolve-market.js";
import { TENANT_A, TENANT_B, createClosedMarket, createCore, createDraft, createOpenMarket, failingOutboxFor, racing, tenantAdmin, trader } from "./core.js";

const MISSING = "00000000-0000-7000-8000-0000000000ff";

describe("CloseMarket", () => {
  it("closes an open market: version 4, closedAt and closedBy, and one MarketClosed event in the same commit", async () => {
    const core = await createCore();
    const open = await createOpenMarket(core);
    core.clock.advanceMs(60_000);
    const closed = await core.useCases.closeMarket.execute({ actor: tenantAdmin("admin-2"), marketId: open.id });

    expect(closed).toMatchObject({ status: "closed", version: 4, closedAt: core.clock.now(), closedBy: "admin-2", updatedAt: core.clock.now() });
    const events = core.store.snapshot().outbox.filter((row) => row.type.endsWith("MarketClosed.v1"));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ aggregateId: open.id, subject: `chance.markets.MarketClosed.${TENANT_A}` });
    expect(events[0]?.payload).toMatchObject({
      correlationid: "corr-admin-2",
      causationid: "req-admin-2",
      data: { marketId: open.id, version: 4, closedBy: "admin-2", closedAt: core.clock.now().toISOString() },
    });
  });

  it("refuses a trader before it looks for the market", async () => {
    const core = await createCore({ provision: false });
    await expect(core.useCases.closeMarket.execute({ actor: trader(), marketId: MISSING })).rejects.toMatchObject({ kind: "forbidden" });
  });

  it("answers 404 for an unknown market and for another tenant's, and 503 while the tenant has no schema", async () => {
    const core = await createCore();
    const open = await createOpenMarket(core);
    await expect(core.useCases.closeMarket.execute({ actor: tenantAdmin(), marketId: MISSING })).rejects.toBeInstanceOf(NotFound);
    await expect(core.useCases.closeMarket.execute({ actor: tenantAdmin("admin-1", TENANT_B), marketId: open.id })).rejects.toBeInstanceOf(NotFound);

    const cold = await createCore({ provision: false });
    await expect(cold.useCases.closeMarket.execute({ actor: tenantAdmin(), marketId: MISSING })).rejects.toBeInstanceOf(TenantNotReady);
  });

  it.each(["draft", "closed", "resolved"] as const)("answers 409 invalid_state for a %s market and writes no event", async (status) => {
    const core = await createCore();
    const draft = await createDraft(core);
    if (status !== "draft") await core.useCases.openMarket.execute({ actor: tenantAdmin(), marketId: draft.id });
    if (status !== "draft") await core.useCases.closeMarket.execute({ actor: tenantAdmin(), marketId: draft.id });
    if (status === "resolved") await core.useCases.resolveMarket.execute({ actor: tenantAdmin(), marketId: draft.id, outcome: "NO" });
    const events = core.store.snapshot().outbox.length;

    const error = await core.useCases.closeMarket.execute({ actor: tenantAdmin(), marketId: draft.id }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Conflict);
    expect(error).toMatchObject({ code: "invalid_state" });
    expect(core.store.snapshot().outbox).toHaveLength(events);
  });

  it("answers 409 for an opening market", async () => {
    const core = await createCore({ fundingMode: "unknown" });
    const draft = await createDraft(core);
    await core.useCases.openMarket.execute({ actor: tenantAdmin(), marketId: draft.id });
    await expect(core.useCases.closeMarket.execute({ actor: tenantAdmin(), marketId: draft.id })).rejects.toMatchObject({ code: "invalid_state" });
  });

  it("lets one of two concurrent closes win: the loser gets 409 naming the new status and writes no event", async () => {
    const core = await createCore();
    const open = await createOpenMarket(core);
    let competing = true;
    const store = racing(core.store, async () => {
      if (!competing) return;
      competing = false;
      await core.useCases.closeMarket.execute({ actor: tenantAdmin("admin-2"), marketId: open.id });
    });
    const slow = new CloseMarket({ ...core.deps, store });

    const error = await slow.execute({ actor: tenantAdmin(), marketId: open.id }).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: "invalid_state", message: expect.stringContaining("now closed") });
    expect(core.store.snapshot().markets[0]).toMatchObject({ status: "closed", closedBy: "admin-2" });
    expect(core.store.snapshot().outbox.filter((row) => row.type.endsWith("MarketClosed.v1"))).toHaveLength(1);
  });

  it("closes in one transaction with its event: a failing outbox leaves the market open", async () => {
    const core = await createCore();
    const open = await createOpenMarket(core);
    const broken = new CloseMarket({ ...core.deps, store: failingOutboxFor(core.store, open.id) });
    await expect(broken.execute({ actor: tenantAdmin(), marketId: open.id })).rejects.toThrow("store error");
    expect(core.store.snapshot().markets[0]).toMatchObject({ status: "open", version: 3 });
  });
});

describe("ResolveMarket", () => {
  it.each(["YES", "NO", "INVALID"] as const)("resolves a closed market as %s: version 5, the resolver and one MarketResolved event with the creator", async (outcome) => {
    const core = await createCore();
    const closed = await createClosedMarket(core);
    core.clock.advanceMs(1000);
    const resolved = await core.useCases.resolveMarket.execute({ actor: tenantAdmin("admin-2"), marketId: closed.id, outcome });

    expect(resolved).toMatchObject({ status: "resolved", outcome, version: 5, resolvedBy: "admin-2", resolvedAt: core.clock.now() });
    const events = core.store.snapshot().outbox.filter((row) => row.type.endsWith("MarketResolved.v1"));
    expect(events).toHaveLength(1);
    expect(events[0]?.payload).toMatchObject({
      correlationid: "corr-admin-2",
      data: { marketId: closed.id, outcome, version: 5, resolvedBy: "admin-2", creatorId: "admin-1" },
    });
  });

  it("never resolves a market resolved as INVALID again", async () => {
    const core = await createCore();
    const closed = await createClosedMarket(core);
    await core.useCases.resolveMarket.execute({ actor: tenantAdmin(), marketId: closed.id, outcome: "INVALID" });

    await expect(core.useCases.resolveMarket.execute({ actor: tenantAdmin(), marketId: closed.id, outcome: "YES" })).rejects.toMatchObject({ code: "invalid_state" });
    expect(core.store.snapshot().markets[0]).toMatchObject({ outcome: "INVALID", version: 5 });
  });

  it("raises the version once per transition and every event carries the version of its market", async () => {
    const core = await createCore();
    const closed = await createClosedMarket(core);
    await core.useCases.resolveMarket.execute({ actor: tenantAdmin(), marketId: closed.id, outcome: "YES" });
    const versions = core.store.snapshot().outbox.map((row) => (row.payload.data as { version: number }).version);
    expect(versions).toEqual([3, 4, 5]);
  });

  it.each(["MAYBE", "yes", "", "1", "DRAW"])("rejects the outcome %j as a validation error on the field outcome, even for a market that is not closed", async (outcome) => {
    const core = await createCore();
    const draft = await createDraft(core);
    const error = await core.useCases.resolveMarket.execute({ actor: tenantAdmin(), marketId: draft.id, outcome }).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ kind: "validation", fields: [{ field: "outcome" }] });
  });

  it.each(["draft", "open"] as const)("answers 409 invalid_state for a %s market", async (status) => {
    const core = await createCore();
    const draft = await createDraft(core);
    if (status === "open") await core.useCases.openMarket.execute({ actor: tenantAdmin(), marketId: draft.id });
    const error = await core.useCases.resolveMarket.execute({ actor: tenantAdmin(), marketId: draft.id, outcome: "YES" }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Conflict);
    expect(core.store.snapshot().outbox.filter((row) => row.type.endsWith("MarketResolved.v1"))).toEqual([]);
  });

  it("cannot resolve twice: the second call is 409 and the outcome stays", async () => {
    const core = await createCore();
    const closed = await createClosedMarket(core);
    await core.useCases.resolveMarket.execute({ actor: tenantAdmin(), marketId: closed.id, outcome: "YES" });
    await expect(core.useCases.resolveMarket.execute({ actor: tenantAdmin(), marketId: closed.id, outcome: "NO" })).rejects.toMatchObject({ code: "invalid_state" });
    expect(core.store.snapshot().markets[0]).toMatchObject({ outcome: "YES", version: 5 });
  });

  it("refuses a trader, answers 404 for another tenant's market and 503 while the tenant has no schema", async () => {
    const core = await createCore();
    const closed = await createClosedMarket(core);
    await expect(core.useCases.resolveMarket.execute({ actor: trader(), marketId: closed.id, outcome: "YES" })).rejects.toMatchObject({ kind: "forbidden" });
    await expect(core.useCases.resolveMarket.execute({ actor: tenantAdmin("admin-1", TENANT_B), marketId: closed.id, outcome: "YES" })).rejects.toBeInstanceOf(NotFound);
    await expect(core.useCases.resolveMarket.execute({ actor: tenantAdmin(), marketId: MISSING, outcome: "YES" })).rejects.toBeInstanceOf(NotFound);

    const cold = await createCore({ provision: false });
    await expect(cold.useCases.resolveMarket.execute({ actor: tenantAdmin(), marketId: MISSING, outcome: "YES" })).rejects.toBeInstanceOf(TenantNotReady);
  });

  it("lets one of two concurrent resolves win: the loser gets 409 naming the new status, with no second event", async () => {
    const core = await createCore();
    const closed = await createClosedMarket(core);
    let competing = true;
    const store = racing(core.store, async () => {
      if (!competing) return;
      competing = false;
      await core.useCases.resolveMarket.execute({ actor: tenantAdmin("admin-2"), marketId: closed.id, outcome: "NO" });
    });
    const slow = new ResolveMarket({ ...core.deps, store });

    const error = await slow.execute({ actor: tenantAdmin(), marketId: closed.id, outcome: "YES" }).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: "invalid_state", message: expect.stringContaining("now resolved") });
    expect(core.store.snapshot().markets[0]).toMatchObject({ outcome: "NO" });
    expect(core.store.snapshot().outbox.filter((row) => row.type.endsWith("MarketResolved.v1"))).toHaveLength(1);
  });
});
