import { describe, expect, it } from "vitest";
import { Forbidden, TenantNotReady, ValidationFailed } from "../../src/usecases/errors.js";
import { TENANT_A, TENANT_B, createCore, createDraft, createInput, tenantAdmin, trader } from "./core.js";
import type { Core } from "./core.js";

type Overrides = Parameters<typeof createInput>[1];

const submit = (core: Core, overrides: Overrides = {}, by = tenantAdmin()) => core.useCases.createMarket.execute({ actor: by, ...createInput(core, overrides) });

describe("CreateMarket", () => {
  describe("a valid request", () => {
    it("stores a draft at version 1, owned by the token's user and tenant", async () => {
      const core = await createCore();

      const market = await submit(core, {}, tenantAdmin("admin-1"));

      expect(market).toMatchObject({ id: "00000000-0000-7000-8000-000000000001", tenantId: TENANT_A, createdBy: "admin-1" });
      expect(market).toMatchObject({ question: "Will the new bridge open before 2027?", description: "", startingPrice: 0.4, fundingAmount: 500 });
      expect(market).toMatchObject({ status: "draft", outcome: null, version: 1, openedAt: null, createdAt: core.clock.now(), updatedAt: core.clock.now() });
      expect(market.closeTime.toISOString()).toBe("2026-11-02T10:00:00.000Z");
      expect(core.store.snapshot().markets).toEqual([market]);
      expect(core.logger.lines).toContainEqual(
        expect.objectContaining({ level: "info", fields: expect.objectContaining({ tenantId: TENANT_A, marketId: market.id, correlationId: "corr-admin-1" }) }),
      );
    });

    it("trims the question and the description", async () => {
      const core = await createCore();

      const market = await submit(core, { question: "  Will it rain on Sunday?  ", description: "\n Judged by the national weather service. " });

      expect(market).toMatchObject({ question: "Will it rain on Sunday?", description: "Judged by the national weather service." });
    });

    it("takes the edges of every range: 10 and 200 characters, the funding limits, a price of 0.01 and of 0.99", async () => {
      const core = await createCore();

      const lowest = await createDraft(core, tenantAdmin(), { question: "q".repeat(10), fundingAmount: 100, startingPrice: 0.01 });
      const highest = await createDraft(core, tenantAdmin(), { question: "q".repeat(200), fundingAmount: 100_000, startingPrice: 0.99 });

      expect([lowest.startingPrice, highest.startingPrice]).toEqual([0.01, 0.99]);
      expect(core.store.snapshot().markets).toHaveLength(2);
    });

    it("applies a limit that changes between two requests, because the rules are read on every call", async () => {
      const core = await createCore();
      await expect(submit(core, { fundingAmount: 50_000 })).resolves.toMatchObject({ fundingAmount: 50_000 });

      core.rules.rules = { ...core.rules.rules, fundingMax: 1000 };

      await expect(submit(core, { fundingAmount: 50_000 })).rejects.toBeInstanceOf(ValidationFailed);
    });

    it("lets an organization make 50 markets in 24 hours, whoever of its admins asks, and the next once the first is a day old", async () => {
      const core = await createCore();
      const admins = [tenantAdmin("admin-1"), tenantAdmin("admin-2")];
      await submit(core);
      core.clock.advanceMs(3_600_000);
      for (let n = 2; n <= 50; n += 1) await submit(core, {}, admins[n % 2]);

      const refused = { kind: "too_many", code: "market_limit_reached", message: "This organization has made 50 markets in the last 24 hours; try again later" };
      for (const admin of admins) await expect(submit(core, {}, admin)).rejects.toMatchObject({ ...refused, retryAfterSeconds: 23 * 3600 });
      expect(core.store.snapshot().markets).toHaveLength(50);
      await expect(submit(core, {}, tenantAdmin("admin-1", TENANT_B))).resolves.toBeDefined();

      core.clock.advanceMs(23 * 3_600_000 - 1);
      await expect(submit(core)).rejects.toMatchObject({ ...refused, retryAfterSeconds: 1 });
      core.clock.advanceMs(1);
      await submit(core);
      await expect(submit(core)).rejects.toMatchObject({ ...refused, retryAfterSeconds: 3600 });
    });

    it("applies a daily limit that changes between two requests", async () => {
      const core = await createCore();
      core.rules.limits = { ...core.rules.limits, markets: 1 };
      await submit(core);
      await expect(submit(core)).rejects.toMatchObject({ code: "market_limit_reached" });

      core.rules.limits = { ...core.rules.limits, markets: 2 };

      await expect(submit(core)).resolves.toBeDefined();
    });

    it("keeps the markets of two tenants apart", async () => {
      const core = await createCore();

      const inA = await createDraft(core, tenantAdmin("admin-1", TENANT_A));
      const inB = await createDraft(core, tenantAdmin("admin-9", TENANT_B));

      const [tenantA, tenantB] = await Promise.all([core.store.forTenant(TENANT_A), core.store.forTenant(TENANT_B)]);
      expect(await tenantA?.repositories.markets.findById(inA.id)).not.toBeNull();
      expect(await tenantA?.repositories.markets.findById(inB.id)).toBeNull();
      expect(await tenantB?.repositories.markets.findById(inB.id)).toMatchObject({ tenantId: TENANT_B, createdBy: "admin-9" });
    });
  });

  describe("refusals", () => {
    it("turns a trader away before it looks at the tenant or at the input", async () => {
      const core = await createCore({ provision: false });

      await expect(submit(core, { question: "short" }, trader())).rejects.toBeInstanceOf(Forbidden);
      expect(core.store.snapshot().markets).toEqual([]);
    });

    it("answers TenantNotReady (503, Retry-After 5) for a tenant without a schema, before it validates", async () => {
      const core = await createCore({ provision: false });

      await expect(submit(core, { question: "short" })).rejects.toMatchObject({ kind: "unavailable", code: "tenant_not_ready", retryAfterSeconds: 5 });
      await expect(submit(core)).rejects.toBeInstanceOf(TenantNotReady);
    });

    const invalidByField: Record<string, Array<[what: string, overrides: Overrides]>> = {
      question: [
        ["a question under 10 characters", { question: "Too short" }],
        ["a question over 200 characters", { question: "q".repeat(201) }],
      ],
      description: [["a description over 2000 characters", { description: "d".repeat(2001) }]],
      closeTime: [
        ["a close time without a time zone", { closeTime: "2026-12-01T10:00:00" }],
        ["a close time inside the minimum lead (5 minutes)", { closeTime: "2026-11-01T10:05:00.000Z" }],
        ["a close time more than 366 days ahead", { closeTime: "2027-11-03T10:00:00.000Z" }],
      ],
      startingPrice: [
        ["a price of 0.295", { startingPrice: 0.295 }],
        ["a price of 1", { startingPrice: 1 }],
        ["a price of 0", { startingPrice: 0 }],
      ],
      fundingAmount: [
        ["a funding amount under the minimum", { fundingAmount: 99 }],
        ["a funding amount over the maximum", { fundingAmount: 100_001 }],
        ["a funding amount with decimals", { fundingAmount: 150.5 }],
      ],
    };
    const invalidRequests = Object.entries(invalidByField).flatMap(([field, cases]) => cases.map(([what, overrides]) => ({ what, overrides, field })));

    it.each(invalidRequests)("rejects $what, names $field, and stores nothing", async ({ overrides, field }) => {
      const core = await createCore();

      const failure = submit(core, overrides);

      await expect(failure).rejects.toBeInstanceOf(ValidationFailed);
      await expect(failure).rejects.toMatchObject({ kind: "validation", fields: [expect.objectContaining({ field })] });
      expect(core.store.snapshot().markets).toEqual([]);
    });
  });
});
