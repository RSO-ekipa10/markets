import { describe, expect, it } from "vitest";
import { AUTO_CLOSE_ACTOR } from "../../src/domain/market.js";
import { CloseDueMarkets } from "../../src/usecases/close-due-markets.js";
import { CloseMarket } from "../../src/usecases/close-market.js";
import type { Store } from "../../src/usecases/ports.js";
import type { CloseDueMarketsInput } from "../../src/usecases/use-cases.js";
import { eventErrors } from "../support/contracts.js";
import { closeTimeIn } from "../support/fakes.js";
import { TENANT_A, TENANT_B, createCore, createDraft, createOpenMarket, failingOutboxFor, racing, setStatus, tenantAdmin } from "./core.js";
import type { Core } from "./core.js";

const HOUR_MS = 3_600_000;

/** An open market that closes `hours` from now. */
const closingIn = (core: Core, hours: number, tenantId = TENANT_A) =>
  createOpenMarket(core, tenantAdmin("admin-1", tenantId), { closeTime: closeTimeIn(core.clock, hours) });

function run(core: Core, input: Partial<CloseDueMarketsInput> = {}, store: Store = core.store) {
  return new CloseDueMarkets({ ...core.deps, store }).execute({ tenantId: TENANT_A, limit: 10, ...input });
}

const marketOf = (core: Core, id: string) => core.store.snapshot().markets.find((market) => market.id === id)!;
const closedEvents = (core: Core) => core.store.snapshot().outbox.filter((row) => row.type === "si.chance.markets.MarketClosed.v1");

describe("CloseDueMarkets", () => {
  it("closes the open markets whose close time has come, with a MarketClosed event for each, and no other", async () => {
    const core = await createCore();
    const due = await closingIn(core, 1);
    const later = await closingIn(core, 3);
    const draft = await createDraft(core, tenantAdmin(), { closeTime: closeTimeIn(core.clock, 1) });
    core.clock.advanceMs(2 * HOUR_MS);

    expect(await run(core)).toEqual({ closed: 1, failed: 0, more: false });

    expect(marketOf(core, due.id)).toMatchObject({ status: "closed", version: due.version + 1, closedBy: AUTO_CLOSE_ACTOR, closedAt: core.clock.now() });
    expect([marketOf(core, later.id).status, marketOf(core, draft.id).status]).toEqual(["open", "draft"]);
    const [event, ...others] = closedEvents(core);
    expect(others).toEqual([]);
    expect(eventErrors("MarketClosedEvent", event?.payload)).toEqual([]);
    expect(event?.payload).toMatchObject({ data: { marketId: due.id, closedBy: AUTO_CLOSE_ACTOR, version: due.version + 1 } });
    // Nothing asked for it, so the event is its own cause.
    expect(event?.payload.causationid).toBe(event?.payload.correlationid);
  });

  it("leaves a market that an admin closed alone, also when the close lands just before the claim", async () => {
    const core = await createCore();
    const market = await closingIn(core, 1);
    core.clock.advanceMs(HOUR_MS);
    const admin = new CloseMarket(core.deps);
    const store = racing(core.store, async () => void (await admin.execute({ actor: tenantAdmin(), marketId: market.id })));

    expect(await run(core, {}, store)).toEqual({ closed: 0, failed: 0, more: false });

    expect(marketOf(core, market.id)).toMatchObject({ closedBy: "admin-1", version: market.version + 1 });
    expect(closedEvents(core)).toHaveLength(1);
  });

  it("keeps the markets of a suspended tenant open, as it refuses an admin, and closes them after the reactivation", async () => {
    const core = await createCore();
    const market = await closingIn(core, 1);
    core.clock.advanceMs(HOUR_MS);
    await setStatus(core, "suspended", 1);

    expect(await run(core)).toEqual({ closed: 0, failed: 0, more: false });
    expect(marketOf(core, market.id).status).toBe("open");

    await setStatus(core, "active", 2);
    expect(await run(core)).toMatchObject({ closed: 1 });
  });

  it("leaves a market whose event cannot be written open, and closes the others", async () => {
    const core = await createCore();
    const broken = await closingIn(core, 1);
    const fine = await closingIn(core, 2);
    core.clock.advanceMs(2 * HOUR_MS);

    expect(await run(core, { limit: 2 }, failingOutboxFor(core.store, broken.id))).toEqual({ closed: 1, failed: 1, more: false });

    expect(marketOf(core, broken.id)).toMatchObject({ status: "open", version: broken.version });
    expect(marketOf(core, fine.id).status).toBe("closed");
    expect(core.logger.lines.filter((line) => line.level === "error").map((line) => line.fields)).toMatchObject([{ marketId: broken.id }]);
  });

  it("takes on no more than the limit, the longest due first, and says that more may be due", async () => {
    const core = await createCore();
    const third = await closingIn(core, 3);
    const first = await closingIn(core, 1);
    const second = await closingIn(core, 2);
    core.clock.advanceMs(4 * HOUR_MS);

    expect(await run(core, { limit: 2 })).toEqual({ closed: 2, failed: 0, more: true });
    expect([first, second, third].map((market) => marketOf(core, market.id).status)).toEqual(["closed", "closed", "open"]);
    expect(await run(core, { limit: 2 })).toEqual({ closed: 1, failed: 0, more: false });
  });

  it("stops between two markets when told to", async () => {
    const core = await createCore();
    await closingIn(core, 1);
    await closingIn(core, 1);
    core.clock.advanceMs(HOUR_MS);

    expect(await run(core, { shouldStop: () => closedEvents(core).length > 0 })).toMatchObject({ closed: 1 });
    expect(closedEvents(core)).toHaveLength(1);
  });

  it("keeps to the tenant it is given, and does nothing for one that is not registered", async () => {
    const core = await createCore();
    const other = await closingIn(core, 1, TENANT_B);
    core.clock.advanceMs(HOUR_MS);

    expect(await run(core)).toMatchObject({ closed: 0 });
    expect(await run(core, { tenantId: "00000000-0000-7000-8000-0000000000ff" })).toMatchObject({ closed: 0 });
    expect(marketOf(core, other.id).status).toBe("open");
  });
});
