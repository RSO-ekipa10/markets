import { describe, expect, it } from "vitest";
import type { Market } from "../../src/domain/market.js";
import { FinishOpening } from "../../src/usecases/finish-opening.js";
import { OpenMarket } from "../../src/usecases/open-market.js";
import { Conflict, FundingRejected, InsufficientCredits, NotFound, TenantNotReady, TradingUnavailable, UseCaseError } from "../../src/usecases/errors.js";
import type { FundingClient, FundingResult } from "../../src/usecases/ports.js";
import { OPENING_LEASE_MS } from "../../src/usecases/support.js";
import { actor } from "../support/fakes.js";
import { ADMIN, OTHER_ADMIN, TENANT_A, TENANT_B, createCore, createDraft, racing, tenantAdmin, trader } from "./core.js";
import type { Core } from "./core.js";

const open = (core: Core, marketId: string, by = tenantAdmin()) => core.useCases.openMarket.execute({ actor: by, marketId });

/** A client that holds every call until the test lets it answer. */
function heldFunding(): { client: FundingClient; release: (result: FundingResult) => void; calls: number } {
  let release: (result: FundingResult) => void = () => undefined;
  const state = { calls: 0 };
  const client: FundingClient = {
    fund: () => {
      state.calls += 1;
      return new Promise((resolve) => {
        release = resolve;
      });
    },
  };
  return {
    client,
    release: (result) => release(result),
    get calls() {
      return state.calls;
    },
  };
}

/** Waits until a condition holds; the promise queue of the memory store needs a few turns. */
async function waitUntil(condition: () => boolean): Promise<void> {
  for (let turn = 0; turn < 100 && !condition(); turn += 1) await new Promise((resolve) => setImmediate(resolve));
  expect(condition()).toBe(true);
}

describe("OpenMarket, funded", () => {
  it("opens the market: version 3, openedAt, one MarketOpened event and no pending row left", async () => {
    const core = await createCore();
    const draft = await createDraft(core);
    core.clock.advanceMs(1000);
    const result = await open(core, draft.id);

    expect(result.state).toBe("open");
    expect(result.market).toMatchObject({ status: "open", version: 3, openedAt: core.clock.now() });
    const snapshot = core.store.snapshot();
    expect(snapshot.markets[0]).toMatchObject({ status: "open", version: 3 });
    expect(snapshot.pendingOpenings).toEqual([]);
    expect(snapshot.outbox).toHaveLength(1);
    const [row] = snapshot.outbox;
    expect(row).toMatchObject({ aggregateId: draft.id, type: "si.chance.markets.MarketOpened.v1", subject: `chance.markets.MarketOpened.${TENANT_A}`, publishedAt: null });
    expect(row?.payload).toMatchObject({
      tenantid: TENANT_A,
      correlationid: "corr-admin-1",
      causationid: "req-admin-1",
      data: { marketId: draft.id, creatorId: ADMIN, version: 3, fundingAmount: 500, startingPrice: 0.4 },
    });
  });

  it("calls trading once, with the market id as idempotency key and the creator's funding", async () => {
    const core = await createCore();
    const draft = await createDraft(core);
    await open(core, draft.id);
    expect(core.funding.calls).toEqual([{ idempotencyKey: draft.id, request: { marketId: draft.id, tenantId: TENANT_A, creatorId: ADMIN, amount: 500 } }]);
  });

  it("keeps the market opening, with a pending row leased for the lease time, while the funding call runs", async () => {
    const held = heldFunding();
    const core = await createCore({ funding: held.client });
    const draft = await createDraft(core);
    const request = open(core, draft.id);
    await waitUntil(() => held.calls === 1);

    const during = core.store.snapshot();
    expect(during.markets[0]?.status).toBe("opening");
    expect(during.pendingOpenings).toEqual([
      expect.objectContaining({ marketId: draft.id, attempts: 0, correlationId: "corr-admin-1", leaseUntil: new Date(core.clock.now().getTime() + OPENING_LEASE_MS) }),
    ]);
    held.release({ kind: "funded" });
    expect((await request).state).toBe("open");
  });

  it("reads the time of the opening after the funding call", async () => {
    const held = heldFunding();
    const core = await createCore({ funding: held.client });
    const draft = await createDraft(core);
    const request = open(core, draft.id);
    await waitUntil(() => held.calls === 1);
    core.clock.advanceMs(4000);
    held.release({ kind: "funded" });

    const { market } = await request;
    expect(market.openedAt).toEqual(core.clock.now());
    expect(core.store.snapshot().outbox[0]?.payload.time).toBe(core.clock.now().toISOString());
  });
});

describe("OpenMarket, close time passed", () => {
  it("refuses a draft from its close time on, before anything is written or any credits are asked for", async () => {
    const core = await createCore();
    const draft = await createDraft(core);
    core.clock.advanceMs(draft.closeTime.getTime() - core.clock.now().getTime());

    await expect(open(core, draft.id)).rejects.toMatchObject({ kind: "validation", code: "validation_failed", fields: [{ field: "closeTime" }] });

    expect(core.store.snapshot()).toMatchObject({ markets: [{ status: "draft", version: 1 }], pendingOpenings: [], outbox: [] });
    expect(core.funding.calls).toEqual([]);
  });

  it("opens a draft up to the last millisecond", async () => {
    const core = await createCore();
    const draft = await createDraft(core);
    core.clock.advanceMs(draft.closeTime.getTime() - core.clock.now().getTime() - 1);

    expect((await open(core, draft.id)).state).toBe("open");
  });

  it("still answers opening for a market that began to open in time, and lets the retry open it", async () => {
    const core = await createCore({ fundingMode: "unknown" });
    const draft = await createDraft(core);
    await open(core, draft.id);
    core.clock.advanceMs(draft.closeTime.getTime() - core.clock.now().getTime());
    expect((await open(core, draft.id)).state).toBe("opening");

    core.funding.mode = "funded";
    const finish = new FinishOpening({ ...core.deps, funding: core.funding });
    const outcome = await finish.execute({ tenantId: TENANT_A, marketId: draft.id, correlationId: "corr-1", causationId: "req-1", attempts: 1, firstCall: false });

    expect(outcome).toMatchObject({ kind: "opened", market: { status: "open" } });
  });
});

describe("OpenMarket, funding refused or not possible", () => {
  it("insufficient credits: 409, back in draft at version 3, no row, no event, and a new try works", async () => {
    const core = await createCore({ fundingMode: "insufficient" });
    const draft = await createDraft(core);
    await expect(open(core, draft.id)).rejects.toBeInstanceOf(InsufficientCredits);

    const snapshot = core.store.snapshot();
    expect(snapshot.markets[0]).toMatchObject({ status: "draft", version: 3, openedAt: null });
    expect(snapshot.pendingOpenings).toEqual([]);
    expect(snapshot.outbox).toEqual([]);

    core.funding.mode = "funded";
    expect((await open(core, draft.id)).market).toMatchObject({ status: "open", version: 5 });
    expect(core.funding.calls.map((call) => call.idempotencyKey)).toEqual([draft.id, draft.id]);
  });

  it("rejected by trading: 502 with the upstream status, back in draft, an error is logged", async () => {
    const core = await createCore();
    const draft = await createDraft(core);
    core.funding.enqueue({ kind: "rejected", status: 422, detail: "amount is not allowed" });
    const error = await open(core, draft.id).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(FundingRejected);
    expect(error).toMatchObject({ kind: "bad_gateway", code: "funding_rejected", upstreamStatus: 422 });
    expect(core.store.snapshot().markets[0]?.status).toBe("draft");
    expect(core.store.snapshot().pendingOpenings).toEqual([]);
    expect(core.logger.lines.filter((line) => line.level === "error")).toHaveLength(1);
  });

  it("not sent: 503 with Retry-After, back in draft, no event", async () => {
    const core = await createCore();
    const draft = await createDraft(core);
    core.funding.enqueue({ kind: "not_sent", reason: "no token", retryAfterSeconds: 7 });
    const error = await open(core, draft.id).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(TradingUnavailable);
    expect(error).toMatchObject({ kind: "unavailable", code: "trading_unavailable", retryAfterSeconds: 7 });
    expect(core.store.snapshot().markets[0]?.status).toBe("draft");
    expect(core.store.snapshot().outbox).toEqual([]);
  });
});

describe("OpenMarket, outcome unknown", () => {
  it("stays opening: the row is due again in 2 seconds with the error, its lease released, no event", async () => {
    const core = await createCore({ fundingMode: "unknown" });
    const draft = await createDraft(core);
    const result = await open(core, draft.id);

    expect(result.state).toBe("opening");
    expect(result.market.status).toBe("opening");
    const snapshot = core.store.snapshot();
    expect(snapshot.outbox).toEqual([]);
    expect(snapshot.pendingOpenings).toEqual([
      expect.objectContaining({ marketId: draft.id, attempts: 1, leaseUntil: null, lastError: "FAKE_FUNDING_MODE=unknown", nextAttemptAt: new Date(core.clock.now().getTime() + 2000) }),
    ]);
  });

  it("answers opening, without a call or a second row, for a market that is opening already", async () => {
    const core = await createCore({ fundingMode: "unknown" });
    const draft = await createDraft(core);
    await open(core, draft.id);
    const again = await open(core, draft.id);

    expect(again.state).toBe("opening");
    expect(core.funding.calls).toHaveLength(1);
    expect(core.store.snapshot().pendingOpenings).toHaveLength(1);
  });

  it("answers opening, without a call, when a concurrent opener won the first transaction", async () => {
    const core = await createCore({ fundingMode: "unknown" });
    const draft = await createDraft(core);
    // A competing opener commits between this request's read and its write.
    let competing = true;
    const racingStore = racing(core.store, async () => {
      if (!competing) return;
      competing = false;
      await open(core, draft.id);
    });
    const slow = new OpenMarket({ ...core.deps, store: racingStore }, new FinishOpening({ ...core.deps, funding: core.funding }));
    const result = await slow.execute({ actor: tenantAdmin(), marketId: draft.id });

    expect(result.state).toBe("opening");
    expect(core.funding.calls).toHaveLength(1);
    expect(core.store.snapshot().pendingOpenings).toHaveLength(1);
  });

  it("answers 409 when the concurrent opener has finished already: the market is open and nothing is called again", async () => {
    const core = await createCore();
    const draft = await createDraft(core);
    let competing = true;
    const racingStore = racing(core.store, async () => {
      if (!competing) return;
      competing = false;
      await open(core, draft.id);
    });
    const slow = new OpenMarket({ ...core.deps, store: racingStore }, new FinishOpening({ ...core.deps, funding: core.funding }));

    const error = await slow.execute({ actor: tenantAdmin(), marketId: draft.id }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Conflict);
    expect(error).toMatchObject({ code: "invalid_state" });
    expect(core.funding.calls).toHaveLength(1);
    expect(core.store.snapshot().outbox).toHaveLength(1);
  });

  it("funds a market once when two requests arrive together", async () => {
    const core = await createCore();
    const draft = await createDraft(core);
    const [first, second] = await Promise.allSettled([open(core, draft.id), open(core, draft.id)]);

    expect(core.funding.calls).toHaveLength(1);
    expect(core.store.snapshot().outbox).toHaveLength(1);
    expect(first.status).toBe("fulfilled");
    // The second one saw the market open already: a state conflict, or opening while the first still ran.
    if (second.status === "rejected") expect(second.reason).toBeInstanceOf(Conflict);
  });
});

describe("OpenMarket, who may open what", () => {
  it("refuses a trader", async () => {
    const core = await createCore();
    const draft = await createDraft(core);
    await expect(open(core, draft.id, trader())).rejects.toMatchObject({ kind: "forbidden" });
  });

  it("refuses another tenant admin, because the creator's credits fund the market, and changes nothing", async () => {
    const core = await createCore();
    const draft = await createDraft(core);
    await expect(open(core, draft.id, tenantAdmin(OTHER_ADMIN))).rejects.toMatchObject({ kind: "forbidden" });
    expect(core.funding.calls).toEqual([]);
    expect(core.store.snapshot().markets[0]).toMatchObject({ status: "draft", version: 1 });
  });

  it("checks the creator before the state: another admin gets 403 for an opening market and for an open one", async () => {
    const core = await createCore({ fundingMode: "unknown" });
    const opening = await createDraft(core);
    await open(core, opening.id);
    await expect(open(core, opening.id, tenantAdmin(OTHER_ADMIN))).rejects.toMatchObject({ kind: "forbidden" });

    const funded = await createCore();
    const market = await createDraft(funded);
    await open(funded, market.id);
    await expect(open(funded, market.id, tenantAdmin(OTHER_ADMIN))).rejects.toMatchObject({ kind: "forbidden" });
  });

  it("answers 404 for an unknown market and for a market of another tenant", async () => {
    const core = await createCore();
    const draft = await createDraft(core);
    await expect(open(core, "00000000-0000-7000-8000-0000000000ff")).rejects.toBeInstanceOf(NotFound);
    await expect(open(core, draft.id, tenantAdmin(ADMIN, TENANT_B))).rejects.toBeInstanceOf(NotFound);
  });

  it("answers TenantNotReady, after the role check, while the tenant has no schema", async () => {
    const core = await createCore({ provision: false });
    const id = "00000000-0000-7000-8000-000000000001";
    await expect(open(core, id, trader())).rejects.toMatchObject({ kind: "forbidden" });
    await expect(open(core, id)).rejects.toBeInstanceOf(TenantNotReady);
  });

  it.each(["open", "closed", "resolved"] as const)("answers 409 invalid_state for a %s market", async (status) => {
    const core = await createCore();
    const draft = await createDraft(core);
    await open(core, draft.id);
    if (status !== "open") await core.useCases.closeMarket.execute({ actor: tenantAdmin(), marketId: draft.id });
    if (status === "resolved") await core.useCases.resolveMarket.execute({ actor: tenantAdmin(), marketId: draft.id, outcome: "YES" });

    const error = await open(core, draft.id).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Conflict);
    expect(error).toMatchObject({ kind: "conflict", code: "invalid_state" });
    expect(core.funding.calls).toHaveLength(1);
  });
});

describe("OpenMarket, mapping the end of FinishOpening", () => {
  it("answers the state of a market that another call settled as open or opening, and refuses any other", async () => {
    const core = await createCore();
    const settledAs = async (status: Market["status"]) => {
      const draft = await createDraft(core);
      const finishing = { execute: () => Promise.resolve({ kind: "settled_before" as const, market: { ...draft, status } }) };
      return new OpenMarket(core.deps, finishing).execute({ actor: tenantAdmin(), marketId: draft.id });
    };

    expect((await settledAs("open")).state).toBe("open");
    expect((await settledAs("opening")).state).toBe("opening");
    await expect(settledAs("closed")).rejects.toMatchObject({ code: "invalid_state" });
  });

  it("answers 404 when the market disappeared during the saga", async () => {
    const core = await createCore();
    const draft = await createDraft(core);
    const missing = new OpenMarket(core.deps, { execute: () => Promise.resolve({ kind: "missing" as const }) });
    const error = await missing.execute({ actor: actor(ADMIN), marketId: draft.id }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(UseCaseError);
    expect(error).toMatchObject({ kind: "not_found" });
  });
});
