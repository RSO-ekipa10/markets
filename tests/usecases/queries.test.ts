import { describe, expect, it } from "vitest";
import { MAX_PAGE_SIZE } from "../../src/usecases/support.js";
import { TENANT_B, createClosedMarket, createCore, createDraft, createOpenMarket, tenantAdmin, trader } from "./core.js";
import type { Core } from "./core.js";

/** One market per status, oldest first: draft, opening, open, closed, resolved. */
async function marketsOfEveryStatus(core: Core) {
  const draft = await createDraft(core);
  core.funding.mode = "unknown";
  const opening = await createDraft(core);
  await core.useCases.openMarket.execute({ actor: tenantAdmin(), marketId: opening.id });
  core.funding.mode = "funded";
  const open = await createOpenMarket(core);
  const closed = await createClosedMarket(core);
  const resolving = await createClosedMarket(core);
  const resolved = await core.useCases.resolveMarket.execute({ actor: tenantAdmin(), marketId: resolving.id, outcome: "YES" });
  return { draft, opening, open, closed, resolved };
}

const idsOf = (page: { items: Array<{ id: string }> }) => page.items.map((market) => market.id);

describe("ListMarkets", () => {
  it("shows a tenant admin every status, newest first", async () => {
    const core = await createCore();
    const all = await marketsOfEveryStatus(core);
    const page = await core.useCases.listMarkets.execute({ actor: tenantAdmin() });
    expect(idsOf(page)).toEqual([all.resolved.id, all.closed.id, all.open.id, all.opening.id, all.draft.id].sort().reverse());
    expect(page.nextCursor).toBeNull();
  });

  it("leaves draft and opening markets out of a trader's list", async () => {
    const core = await createCore();
    const all = await marketsOfEveryStatus(core);
    const page = await core.useCases.listMarkets.execute({ actor: trader() });
    expect(new Set(idsOf(page))).toEqual(new Set([all.open.id, all.closed.id, all.resolved.id]));
  });

  it("filters by one status, for an admin and for a trader", async () => {
    const core = await createCore();
    const all = await marketsOfEveryStatus(core);
    expect(idsOf(await core.useCases.listMarkets.execute({ actor: tenantAdmin(), status: "draft" }))).toEqual([all.draft.id]);
    expect(idsOf(await core.useCases.listMarkets.execute({ actor: trader(), status: "closed" }))).toEqual([all.closed.id]);
  });

  it.each(["draft", "opening"] as const)("refuses a trader who asks for %s markets with 403", async (status) => {
    const core = await createCore();
    await expect(core.useCases.listMarkets.execute({ actor: trader(), status })).rejects.toMatchObject({ kind: "forbidden" });
  });

  it("pages with a cursor: a page of two, then the rest, with no market twice", async () => {
    const core = await createCore();
    for (let index = 0; index < 5; index += 1) await createDraft(core);
    const first = await core.useCases.listMarkets.execute({ actor: tenantAdmin(), limit: 2 });
    const second = await core.useCases.listMarkets.execute({ actor: tenantAdmin(), limit: 2, cursor: first.nextCursor ?? undefined });
    const third = await core.useCases.listMarkets.execute({ actor: tenantAdmin(), limit: 2, cursor: second.nextCursor ?? undefined });

    expect([first.items.length, second.items.length, third.items.length]).toEqual([2, 2, 1]);
    expect(third.nextCursor).toBeNull();
    const ids = [...idsOf(first), ...idsOf(second), ...idsOf(third)];
    expect(new Set(ids).size).toBe(5);
    expect(ids).toEqual([...ids].sort().reverse());
  });

  it("returns an empty page for a tenant without markets", async () => {
    const core = await createCore();
    expect(await core.useCases.listMarkets.execute({ actor: tenantAdmin() })).toEqual({ items: [], nextCursor: null });
  });

  it.each([{ limit: 0 }, { limit: MAX_PAGE_SIZE + 1 }, { limit: 1.5 }, { cursor: "not-a-cursor" }])("rejects the page input %j with a validation error", async (page) => {
    const core = await createCore();
    await expect(core.useCases.listMarkets.execute({ actor: tenantAdmin(), ...page })).rejects.toMatchObject({ kind: "validation" });
  });

  it("never shows another tenant's markets", async () => {
    const core = await createCore();
    await createDraft(core);
    const page = await core.useCases.listMarkets.execute({ actor: tenantAdmin("admin-9", TENANT_B) });
    expect(page.items).toEqual([]);
  });

  it("answers TenantNotReady while the tenant has no schema", async () => {
    const core = await createCore({ provision: false });
    await expect(core.useCases.listMarkets.execute({ actor: tenantAdmin() })).rejects.toMatchObject({ code: "tenant_not_ready" });
  });
});

describe("GetMarket", () => {
  it("returns any market to a tenant admin, a draft included", async () => {
    const core = await createCore();
    const draft = await createDraft(core);
    expect(await core.useCases.getMarket.execute({ actor: tenantAdmin(), marketId: draft.id })).toEqual(draft);
  });

  it("returns open, closed and resolved markets to a trader", async () => {
    const core = await createCore();
    const all = await marketsOfEveryStatus(core);
    for (const market of [all.open, all.closed, all.resolved]) {
      expect((await core.useCases.getMarket.execute({ actor: trader(), marketId: market.id })).id).toBe(market.id);
    }
  });

  it("answers 404 to a trader for a draft and for an opening market, as for a missing one", async () => {
    const core = await createCore();
    const all = await marketsOfEveryStatus(core);
    for (const id of [all.draft.id, all.opening.id, "00000000-0000-7000-8000-0000000000ff"]) {
      await expect(core.useCases.getMarket.execute({ actor: trader(), marketId: id })).rejects.toMatchObject({ kind: "not_found" });
    }
  });

  it("answers 404 for a market of another tenant and TenantNotReady without a schema", async () => {
    const core = await createCore();
    const draft = await createDraft(core);
    await expect(core.useCases.getMarket.execute({ actor: tenantAdmin("admin-9", TENANT_B), marketId: draft.id })).rejects.toMatchObject({ kind: "not_found" });
    const cold = await createCore({ provision: false });
    await expect(cold.useCases.getMarket.execute({ actor: tenantAdmin(), marketId: draft.id })).rejects.toMatchObject({ code: "tenant_not_ready" });
  });
});
