import { MemoryStore } from "../../src/adapters/memory/memory-store.js";
import type { Market, MarketRules } from "../../src/domain/market.js";
import { CreateMarket } from "../../src/usecases/create-market.js";
import { GetMarket } from "../../src/usecases/get-market.js";
import { ListMarkets } from "../../src/usecases/list-markets.js";
import { ProvisionTenant } from "../../src/usecases/provision-tenant.js";
import type { Actor, MarketRulesSource } from "../../src/usecases/ports.js";
import { RecordingLogger, SequentialIds, TENANT_A, TENANT_B, TestClock, actor, closeTimeIn } from "../support/fakes.js";

// The use cases over the in-memory adapters, for the tests of this folder (the web tests have their own harness).

export const RULES: MarketRules = { fundingMin: 100, fundingMax: 100_000, minLeadMs: 5 * 60_000 };

/** The market rules as a mutable holder, so that a test can change them while the "service" runs. */
export class MutableRules implements MarketRulesSource {
  constructor(public rules: MarketRules = RULES) {}
  current(): MarketRules {
    return this.rules;
  }
}

export interface CoreOptions {
  /** Register TENANT_A and TENANT_B (the default); false leaves the store empty, like a service that got no TenantCreated yet. */
  provision?: boolean;
}

export async function createCore(options: CoreOptions = {}) {
  const store = new MemoryStore();
  const clock = new TestClock();
  const ids = new SequentialIds();
  const logger = new RecordingLogger();
  const rules = new MutableRules();
  if (options.provision !== false) {
    await store.repositories.tenants.provision(TENANT_A, clock.now());
    await store.repositories.tenants.provision(TENANT_B, clock.now());
  }
  const deps = { store, clock, ids, logger };
  const useCases = {
    createMarket: new CreateMarket(deps, rules),
    listMarkets: new ListMarkets(store),
    getMarket: new GetMarket(store),
    provisionTenant: new ProvisionTenant({ store, clock, logger }),
  };
  return { store, clock, ids, logger, rules, deps, useCases };
}

export type Core = Awaited<ReturnType<typeof createCore>>;

export const ADMIN = "admin-1";
export const OTHER_ADMIN = "admin-2";
export const TRADER = "trader-1";

/** A valid create request; override a field to test one rule at a time. */
export function createInput(core: Core, overrides: Partial<{ question: string; description: string; closeTime: string; startingPrice: number; fundingAmount: number }> = {}) {
  return {
    question: "Will the new bridge open before 2027?",
    closeTime: closeTimeIn(core.clock, 24),
    startingPrice: 0.4,
    fundingAmount: 500,
    ...overrides,
  };
}

export async function createDraft(core: Core, by: Actor = actor(ADMIN), overrides: Parameters<typeof createInput>[1] = {}): Promise<Market> {
  core.clock.tick();
  return core.useCases.createMarket.execute({ actor: by, ...createInput(core, overrides) });
}

export const tenantAdmin = (userId = ADMIN, tenantId = TENANT_A) => actor(userId, "tenant-admin", tenantId);
export const trader = (userId = TRADER, tenantId = TENANT_A) => actor(userId, "trader", tenantId);
export { TENANT_A, TENANT_B };
