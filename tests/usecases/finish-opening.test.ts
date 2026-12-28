import { describe, expect, it } from "vitest";
import { beginOpening, completeOpening } from "../../src/domain/market.js";
import { FinishOpening } from "../../src/usecases/finish-opening.js";
import type { FundingClient, FundingResult, PendingOpening, Store } from "../../src/usecases/ports.js";
import { OPENING_MAX_RETRY_DELAY_MS } from "../../src/usecases/support.js";
import { TENANT_A, createCore, createDraft, tenantAdmin } from "./core.js";
import type { Core } from "./core.js";

const NOT_SENT: FundingResult = { kind: "not_sent", reason: "circuit open", retryAfterSeconds: 10 };

/** A market that is opening with its pending row, as the first transaction of OpenMarket leaves it. */
async function openingMarket(core: Core): Promise<string> {
  const draft = await createDraft(core);
  const tenant = (await core.store.forTenant(TENANT_A))!;
  const now = core.clock.now();
  await tenant.transaction(async (repositories) => {
    await repositories.markets.update(beginOpening(draft, now), { status: "draft", version: draft.version });
    await repositories.pendingOpenings.add({ tenantId: TENANT_A, marketId: draft.id, correlationId: "corr-admin-1", causationId: "req-admin-1", now, leaseUntil: now });
  });
  return draft.id;
}

const pendingOf = (core: Core, marketId: string): PendingOpening | undefined => core.store.snapshot().pendingOpenings.find((row) => row.marketId === marketId);
const marketOf = (core: Core, marketId: string) => core.store.snapshot().markets.find((market) => market.id === marketId);

const input = (marketId: string, overrides: Partial<{ attempts: number; firstCall: boolean }> = {}) => ({
  tenantId: TENANT_A,
  marketId,
  correlationId: "corr-1",
  causationId: "req-1",
  attempts: 0,
  firstCall: false,
  ...overrides,
});

describe("FinishOpening, nothing to settle", () => {
  it("answers missing for an unknown market, calls nothing and removes a leftover row", async () => {
    const core = await createCore();
    const marketId = "00000000-0000-7000-8000-0000000000aa";
    await core.store.repositories.pendingOpenings.add({ tenantId: TENANT_A, marketId, correlationId: "c", causationId: "r", now: core.clock.now(), leaseUntil: core.clock.now() });

    expect(await core.useCases.finishOpening.execute(input(marketId))).toEqual({ kind: "missing" });
    expect(core.funding.calls).toEqual([]);
    expect(core.store.snapshot().pendingOpenings).toEqual([]);
    expect(core.logger.messages("warn")).toEqual(["The market of a pending opening does not exist; its pending row was removed"]);
  });

  it("answers missing for a tenant that has no schema", async () => {
    const core = await createCore({ provision: false });
    expect(await core.useCases.finishOpening.execute(input("00000000-0000-7000-8000-000000000001"))).toEqual({ kind: "missing" });
  });

  it.each(["draft", "open"] as const)("answers settled_before for a %s market, calls nothing and removes the row", async (status) => {
    const core = await createCore();
    const draft = await createDraft(core);
    if (status === "open") await core.useCases.openMarket.execute({ actor: tenantAdmin(), marketId: draft.id });
    core.funding.calls.length = 0;
    await core.store.repositories.pendingOpenings.add({ tenantId: TENANT_A, marketId: draft.id, correlationId: "c", causationId: "r", now: core.clock.now(), leaseUntil: core.clock.now() });

    const outcome = await core.useCases.finishOpening.execute(input(draft.id));
    expect(outcome).toMatchObject({ kind: "settled_before", market: { status } });
    expect(core.funding.calls).toEqual([]);
    expect(core.store.snapshot().pendingOpenings).toEqual([]);
  });
});

describe("FinishOpening, one funding call", () => {
  it("funded: opens the market and writes MarketOpened with the correlation of the request that began the opening", async () => {
    const core = await createCore();
    const marketId = await openingMarket(core);
    const outcome = await core.useCases.finishOpening.execute(input(marketId, { attempts: 1 }));

    expect(outcome).toMatchObject({ kind: "opened", market: { status: "open", version: 3 } });
    expect(pendingOf(core, marketId)).toBeUndefined();
    const [event] = core.store.snapshot().outbox;
    expect(event?.payload).toMatchObject({ correlationid: "corr-1", causationid: "req-1", data: { marketId, version: 3 } });
  });

  it("insufficient credits, rejected and not sent: back to draft, the row goes, no event", async () => {
    const answers: Array<[FundingResult, string]> = [
      [{ kind: "insufficient_credits" }, "insufficient_credits"],
      [{ kind: "rejected", status: 404, detail: "no such account" }, "rejected"],
      [NOT_SENT, "not_sent"],
    ];
    for (const [answer, kind] of answers) {
      const core = await createCore();
      const marketId = await openingMarket(core);
      core.funding.enqueue(answer);
      const outcome = await core.useCases.finishOpening.execute(input(marketId, { firstCall: true }));

      expect(outcome.kind).toBe(kind);
      expect(marketOf(core, marketId)).toMatchObject({ status: "draft", version: 3 });
      expect(pendingOf(core, marketId)).toBeUndefined();
      expect(core.store.snapshot().outbox).toEqual([]);
    }
  });

  it("unknown: the market stays opening and the row waits 2, 4, 8 ... seconds, at most 300", async () => {
    const core = await createCore({ fundingMode: "unknown" });
    const marketId = await openingMarket(core);
    const waits: number[] = [];
    for (let attempt = 1; attempt <= 10; attempt += 1) {
      const outcome = await core.useCases.finishOpening.execute(input(marketId, { attempts: attempt - 1 }));
      expect(outcome.kind).toBe("unknown");
      waits.push(pendingOf(core, marketId)!.nextAttemptAt.getTime() - core.clock.now().getTime());
    }
    expect(waits).toEqual([2, 4, 8, 16, 32, 64, 128, 256, 300, 300].map((seconds) => seconds * 1000));
    expect(waits.at(-1)).toBe(OPENING_MAX_RETRY_DELAY_MS);
    expect(marketOf(core, marketId)?.status).toBe("opening");
    expect(core.store.snapshot().outbox).toEqual([]);
  });

  it("reads the clock after the call for the time of the settlement and of the retry", async () => {
    // The call takes five seconds on the core's clock, which is only known once the core exists.
    const clockOf: { current?: Core["clock"] } = {};
    const slow = (answer: FundingResult): FundingClient => ({
      fund: () => {
        clockOf.current?.advanceMs(5000);
        return Promise.resolve(answer);
      },
    });
    const unknown = await createCore({ funding: slow({ kind: "unknown", reason: "timeout" }) });
    clockOf.current = unknown.clock;
    const marketId = await openingMarket(unknown);
    await unknown.useCases.finishOpening.execute(input(marketId));
    expect(pendingOf(unknown, marketId)?.nextAttemptAt).toEqual(new Date(unknown.clock.now().getTime() + 2000));

    const funded = await createCore({ funding: slow({ kind: "funded" }) });
    clockOf.current = funded.clock;
    const other = await openingMarket(funded);
    const outcome = await funded.useCases.finishOpening.execute(input(other));
    expect(outcome).toMatchObject({ kind: "opened", market: { openedAt: funded.clock.now() } });
  });

  it("answers settled_before and writes nothing when another call settled the market during the call", async () => {
    const held: { core?: Core; marketId?: string } = {};
    const interfering: FundingClient = {
      fund: async () => {
        // Another instance funded and opened the market while this call was in flight.
        const { core, marketId } = held;
        const tenant = (await core!.store.forTenant(TENANT_A))!;
        const market = (await tenant.repositories.markets.findById(marketId!))!;
        await tenant.repositories.markets.update(completeOpening(market, core!.clock.now()), { status: "opening", version: market.version });
        return { kind: "insufficient_credits" };
      },
    };
    const core = await createCore({ funding: interfering });
    const marketId = await openingMarket(core);
    Object.assign(held, { core, marketId });

    const outcome = await core.useCases.finishOpening.execute(input(marketId));
    expect(outcome).toMatchObject({ kind: "settled_before", market: { status: "open" } });
    expect(marketOf(core, marketId)).toMatchObject({ status: "open", version: 3 });
    expect(core.store.snapshot().outbox).toEqual([]);
  });

  it("answers missing when the market cannot be read again after a lost race", async () => {
    const core = await createCore();
    const marketId = await openingMarket(core);
    let reads = 0;
    const vanishing: Store = {
      ...core.store,
      repositories: core.store.repositories,
      transaction: (work) => core.store.transaction(work),
      withRelayLock: (work) => core.store.withRelayLock(work),
      ping: () => core.store.ping(),
      async forTenant(tenantId) {
        const tenant = await core.store.forTenant(tenantId);
        if (!tenant) return null;
        const markets = {
          ...tenant.repositories.markets,
          findById: (id: string) => {
            reads += 1;
            return reads === 1 ? tenant.repositories.markets.findById(id) : Promise.resolve(null);
          },
        };
        return {
          tenantId,
          repositories: { ...tenant.repositories, markets },
          transaction: (work) => tenant.transaction((repositories) => work({ ...repositories, markets: { ...repositories.markets, update: () => Promise.resolve(false) } })),
        };
      },
    };
    const outcome = await new FinishOpening({ ...core.deps, store: vanishing, funding: core.funding }).execute(input(marketId));
    expect(outcome).toEqual({ kind: "missing" });
  });

  it("sends the same key and the same body on every attempt", async () => {
    const core = await createCore({ fundingMode: "unknown" });
    const marketId = await openingMarket(core);
    await core.useCases.finishOpening.execute(input(marketId));
    await core.useCases.finishOpening.execute(input(marketId, { attempts: 1 }));
    const [first, second] = core.funding.calls;
    expect(second).toEqual(first);
    expect(first?.idempotencyKey).toBe(marketId);
  });
});

describe("FinishOpening, a retry after an earlier call (firstCall false)", () => {
  it.each([0, 2])("not sent proves nothing: the market stays opening and waits at least what the client asked (attempts %i)", async (attempts) => {
    const core = await createCore();
    const marketId = await openingMarket(core);
    core.funding.enqueue(NOT_SENT);
    const outcome = await core.useCases.finishOpening.execute(input(marketId, { attempts }));

    expect(outcome.kind).toBe("unknown");
    expect(marketOf(core, marketId)?.status).toBe("opening");
    const wait = pendingOf(core, marketId)!.nextAttemptAt.getTime() - core.clock.now().getTime();
    expect(wait).toBeGreaterThanOrEqual(10_000);
  });

  it("lets a longer backoff win over the wait the client asked for", async () => {
    const core = await createCore();
    const marketId = await openingMarket(core);
    core.funding.enqueue({ kind: "not_sent", reason: "circuit open", retryAfterSeconds: 1 });
    await core.useCases.finishOpening.execute(input(marketId, { attempts: 4 }));
    expect(pendingOf(core, marketId)!.nextAttemptAt.getTime() - core.clock.now().getTime()).toBe(32_000);
  });

  it.each([401, 403])("rejected with %i is the authentication, not the key: stays opening, rescheduled, an error is logged", async (status) => {
    const core = await createCore();
    const marketId = await openingMarket(core);
    core.funding.enqueue({ kind: "rejected", status, detail: "no" });
    const outcome = await core.useCases.finishOpening.execute(input(marketId));

    expect(outcome.kind).toBe("unknown");
    expect(marketOf(core, marketId)?.status).toBe("opening");
    expect(pendingOf(core, marketId)?.lastError).toContain(String(status));
    expect(core.logger.lines.filter((line) => line.level === "error")).toHaveLength(1);
  });

  describe("asks for a person", () => {
    const refused = (status: number): FundingResult => ({ kind: "rejected", status, detail: "no" });
    /** One attempt for a market of its own; whether its line asks for a person. */
    async function asksFor(core: Core, answer: FundingResult, firstCall = false): Promise<boolean> {
      const marketId = await openingMarket(core);
      const before = core.logger.lines.length;
      core.funding.enqueue(answer);
      await core.useCases.finishOpening.execute(input(marketId, { firstCall }));
      return core.logger.lines.slice(before).some((line) => line.level === "error" && line.fields["needsPerson"] === true);
    }

    it("once while trading refuses the service, whatever market it is about, and again when that begins anew", async () => {
      const core = await createCore();
      expect(await asksFor(core, refused(401))).toBe(true);
      expect(await asksFor(core, refused(401))).toBe(false);
      expect(await asksFor(core, refused(403), true)).toBe(false);
      expect(await asksFor(core, NOT_SENT)).toBe(false);
      expect(await asksFor(core, refused(401))).toBe(false);
      expect(core.logger.messages("error")).toHaveLength(4);

      expect(await asksFor(core, { kind: "funded" })).toBe(false);
      expect(await asksFor(core, refused(401))).toBe(true);
    });

    it("once for each status with which trading refuses the requests, also when it takes others in between", async () => {
      const core = await createCore();
      expect(await asksFor(core, refused(422))).toBe(true);
      expect(await asksFor(core, { kind: "funded" })).toBe(false);
      expect(await asksFor(core, refused(422))).toBe(false);
      expect(await asksFor(core, refused(404))).toBe(true);
      expect(await asksFor(core, { kind: "insufficient_credits" })).toBe(false);
      expect(core.logger.messages("error")).toHaveLength(3);
    });
  });

  it("still settles what is certain: 404 and 422 revert to draft, insufficient credits reverts, funded opens", async () => {
    const cases: Array<[FundingResult, string]> = [
      [{ kind: "rejected", status: 404, detail: "x" }, "draft"],
      [{ kind: "rejected", status: 422, detail: "x" }, "draft"],
      [{ kind: "insufficient_credits" }, "draft"],
      [{ kind: "funded" }, "open"],
    ];
    for (const [answer, status] of cases) {
      const core = await createCore();
      const marketId = await openingMarket(core);
      core.funding.enqueue(answer);
      await core.useCases.finishOpening.execute(input(marketId));
      expect(marketOf(core, marketId)?.status).toBe(status);
    }
  });

  it("a first call that is not sent, or refused with 401, still goes back to draft: nothing was sent before", async () => {
    for (const answer of [NOT_SENT, { kind: "rejected", status: 401, detail: "x" } as const]) {
      const core = await createCore();
      const marketId = await openingMarket(core);
      core.funding.enqueue(answer);
      await core.useCases.finishOpening.execute(input(marketId, { firstCall: true }));
      expect(marketOf(core, marketId)?.status).toBe("draft");
    }
  });

  it("an unknown outcome, a retry that is not sent and a funded retry open the market once", async () => {
    const core = await createCore();
    const marketId = await openingMarket(core);
    core.funding.enqueue({ kind: "unknown", reason: "timeout" }, NOT_SENT, { kind: "funded" });
    for (const attempts of [0, 1, 2]) await core.useCases.finishOpening.execute(input(marketId, { attempts }));

    expect(marketOf(core, marketId)).toMatchObject({ status: "open", version: 3 });
    expect(core.store.snapshot().outbox).toHaveLength(1);
    expect(new Set(core.funding.calls.map((call) => call.idempotencyKey))).toEqual(new Set([marketId]));
  });
});

describe("RetryOpening", () => {
  it("runs FinishOpening for a claimed row with the row's own ids and attempts, and logs the attempt", async () => {
    const core = await createCore();
    const marketId = await openingMarket(core);
    const row = pendingOf(core, marketId)!;
    core.funding.enqueue({ kind: "funded" });
    const outcome = await core.useCases.retryOpening.execute(row);

    expect(outcome.kind).toBe("opened");
    expect(core.store.snapshot().outbox[0]?.payload).toMatchObject({ correlationid: row.correlationId, causationid: row.causationId });
    expect(core.logger.lines.at(-1)).toMatchObject({ level: "info", message: "Opening retry attempt finished", fields: { marketId, outcome: "opened" } });
  });

  it("is never a first call: a row whose request died mid-call (attempts 0) stays opening when nothing was sent", async () => {
    const core = await createCore();
    // The request began the opening and died before it called trading.
    const marketId = await openingMarket(core);
    core.funding.enqueue(NOT_SENT);
    const outcome = await core.useCases.retryOpening.execute(pendingOf(core, marketId)!);

    expect(outcome.kind).toBe("unknown");
    expect(marketOf(core, marketId)?.status).toBe("opening");
  });

  it("keeps retrying while the outcome stays unknown: the attempts grow and the wait doubles", async () => {
    const core = await createCore({ fundingMode: "unknown" });
    const marketId = await openingMarket(core);
    const attempts: number[] = [];
    for (let round = 0; round < 3; round += 1) {
      await core.useCases.retryOpening.execute(pendingOf(core, marketId)!);
      attempts.push(pendingOf(core, marketId)!.attempts);
    }
    expect(attempts).toEqual([1, 2, 3]);
  });
});
