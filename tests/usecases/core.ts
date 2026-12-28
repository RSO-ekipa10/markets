import type { FakeFundingMode } from "../../src/config.js";
import type { Market, MarketRules } from "../../src/domain/market.js";
import { FakeFundingClient } from "../../src/adapters/memory/fake-funding-client.js";
import { MemoryStore } from "../../src/adapters/memory/memory-store.js";
import { ChangeTenantStatus } from "../../src/usecases/change-tenant-status.js";
import { ProvisionTenant } from "../../src/usecases/provision-tenant.js";
import { RetryOpening } from "../../src/usecases/retry-opening.js";
import { FinishOpening } from "../../src/usecases/finish-opening.js";
import { CreateMarket } from "../../src/usecases/create-market.js";
import { ListMarkets } from "../../src/usecases/list-markets.js";
import { GetMarket } from "../../src/usecases/get-market.js";
import { OpenMarket } from "../../src/usecases/open-market.js";
import { CloseMarket } from "../../src/usecases/close-market.js";
import { ResolveMarket } from "../../src/usecases/resolve-market.js";
import type { Actor, DailyLimits, DailyLimitsSource, FundingClient, MarketRulesSource, Store, TenantRepositories, TenantStore } from "../../src/usecases/ports.js";
import { AdmitShareLink } from "../../src/usecases/admit-share-link.js";
import { CreateShareLink } from "../../src/usecases/create-share-link.js";
import { ListShareLinks } from "../../src/usecases/list-share-links.js";
import { LookupSharedMarket } from "../../src/usecases/lookup-shared-market.js";
import { RevokeShareLink } from "../../src/usecases/revoke-share-link.js";
import { randomShareTokens } from "../../src/adapters/system.js";
import type { SharingInput } from "../../src/domain/sharing.js";
import type { CreateShareLinkInput, CreatedShareLink } from "../../src/usecases/use-cases.js";
import { RecordingLogger, SequentialIds, TENANT_A, TENANT_B, TestClock, actor, closeTimeIn, organizationName } from "../support/fakes.js";

// The use cases over the in-memory adapters, for the tests of this folder. The web tests have a harness of their own.

export const ADMIN = "admin-1";
export const OTHER_ADMIN = "admin-2";
export const TRADER = "trader-1";
export { TENANT_A, TENANT_B };

export const RULES: MarketRules = { fundingMin: 100, fundingMax: 100_000, minLeadMs: 5 * 60_000 };

/** Market rules and daily limits a test can swap while the "service" is running. */
export class MutableRules implements MarketRulesSource, DailyLimitsSource {
  limits: DailyLimits = { markets: 50, shareLinks: 50 };

  constructor(public rules: MarketRules = RULES) {}

  current(): MarketRules {
    return this.rules;
  }

  dailyLimits(): DailyLimits {
    return this.limits;
  }
}

export interface CoreOptions {
  /** How the fake funding client answers; "funded" if not given. */
  fundingMode?: FakeFundingMode;
  /** false leaves the store without tenants, like a service that has not seen a TenantCreated yet; true if not given. */
  provision?: boolean;
  /** Replaces the fake funding client in the use cases (the returned `funding` stays the fake). */
  funding?: FundingClient;
}

export async function createCore({ fundingMode = "funded", provision = true, funding }: CoreOptions = {}) {
  const clock = new TestClock();
  const store = new MemoryStore();
  if (provision) {
    for (const tenantId of [TENANT_A, TENANT_B]) await store.repositories.tenants.provision(tenantId, clock.now(), organizationName(tenantId));
  }

  const logger = new RecordingLogger();
  const rules = new MutableRules();
  const fake = new FakeFundingClient(fundingMode);
  const deps = { store, clock, ids: new SequentialIds(), logger };

  const finishOpening = new FinishOpening({ ...deps, funding: funding ?? fake });
  const readers = { getMarket: new GetMarket(store), listMarkets: new ListMarkets(store) };
  const useCases = {
    provisionTenant: new ProvisionTenant({ store, clock, logger }),
    changeTenantStatus: new ChangeTenantStatus({ store, clock, logger }),
    ...readers,
    createMarket: new CreateMarket(deps, rules),
    openMarket: new OpenMarket(deps, finishOpening),
    finishOpening,
    retryOpening: new RetryOpening(finishOpening, logger),
    closeMarket: new CloseMarket(deps),
    resolveMarket: new ResolveMarket(deps),
    createShareLink: new CreateShareLink({ ...deps, tokens: randomShareTokens }, rules),
    listShareLinks: new ListShareLinks(deps),
    revokeShareLink: new RevokeShareLink(deps),
    lookupSharedMarket: new LookupSharedMarket(deps),
    admitShareLink: new AdmitShareLink(deps),
  };
  return { clock, store, logger, rules, funding: fake, ids: deps.ids, deps, useCases };
}

export type Core = Awaited<ReturnType<typeof createCore>>;

export const tenantAdmin = (userId = ADMIN, tenantId = TENANT_A) => actor(userId, "tenant-admin", tenantId);
export const trader = (userId = TRADER, tenantId = TENANT_A) => actor(userId, "trader", tenantId);

/** Applies a TenantSuspended or TenantReactivated event of the given version. */
export function setStatus(core: Core, status: "suspended" | "active", version: number, tenantId = TENANT_A) {
  return core.useCases.changeTenantStatus.execute({
    eventId: `00000000-0000-7000-8000-${String(version).padStart(12, "0")}`,
    eventType: `si.chance.tenants.${status === "suspended" ? "TenantSuspended" : "TenantReactivated"}.v1`,
    tenantId,
    correlationId: null,
    status,
    statusVersion: version,
  });
}

type InputOverrides = Partial<{ question: string; description: string; closeTime: string; startingPrice: number; fundingAmount: number; sharing: SharingInput }>;

/** A valid create request. Override one field to test one rule. */
export function createInput(core: Core, overrides: InputOverrides = {}) {
  return {
    question: "Will the new bridge open before 2027?",
    closeTime: closeTimeIn(core.clock, 24),
    startingPrice: 0.4,
    fundingAmount: 500,
    ...overrides,
  };
}

/** Creates a draft one millisecond after the previous action, so that ids and timestamps order the same way. */
export async function createDraft(core: Core, by: Actor = actor(ADMIN), overrides: InputOverrides = {}): Promise<Market> {
  core.clock.tick();
  return core.useCases.createMarket.execute({ actor: by, ...createInput(core, overrides) });
}

export async function createOpenMarket(core: Core, by: Actor = actor(ADMIN), overrides: InputOverrides = {}): Promise<Market> {
  const { id } = await createDraft(core, by, overrides);
  const { market } = await core.useCases.openMarket.execute({ actor: by, marketId: id });
  return market;
}

/** An open market whose policy stands in the way of no link. */
export const createSharedMarket = (core: Core, by: Actor = actor(ADMIN)): Promise<Market> =>
  createOpenMarket(core, by, { sharing: { whoMayShare: "members", linkTypes: ["members", "profiles", "everyone"] } });

/** Makes a link of the market, for everyone unless `link` says otherwise. */
export function share(core: Core, market: Market, by: Actor = actor(ADMIN), link: Partial<Omit<CreateShareLinkInput, "actor" | "marketId">> = {}): Promise<CreatedShareLink> {
  core.clock.tick();
  return core.useCases.createShareLink.execute({ type: "everyone", ...link, actor: by, marketId: market.id });
}

export async function createClosedMarket(core: Core, by: Actor = actor(ADMIN)): Promise<Market> {
  const { id } = await createOpenMarket(core, by);
  return core.useCases.closeMarket.execute({ actor: by, marketId: id });
}

/** A store whose tenant stores use `transactionOf(tenant)` as their `transaction`; everything else is passed through. */
function interceptTenantTransactions(store: Store, transactionOf: (tenant: TenantStore) => TenantStore["transaction"]): Store {
  return {
    repositories: store.repositories,
    transaction: (work) => store.transaction(work),
    withRelayLock: (work) => store.withRelayLock(work),
    ping: () => store.ping(),
    async forTenant(tenantId) {
      const tenant = await store.forTenant(tenantId);
      if (tenant === null) return null;
      return { tenantId: tenant.tenantId, repositories: tenant.repositories, transaction: transactionOf(tenant) };
    },
  };
}

/** The store with the outbox of the given markets broken: adding their events fails as a store error would. */
export function failingOutboxFor(store: Store, ...marketIds: string[]): Store {
  const withBrokenOutbox = (repositories: TenantRepositories): TenantRepositories => ({
    ...repositories,
    outbox: {
      ...repositories.outbox,
      add: (message) => (marketIds.includes(message.aggregateId) ? Promise.reject(new Error("store error")) : repositories.outbox.add(message)),
    },
  });
  return interceptTenantTransactions(store, (tenant) => (work) => tenant.transaction((repositories) => work(withBrokenOutbox(repositories))));
}

/**
 * A store that runs `beforeTransaction` ahead of every tenant transaction: a competing request that commits between a
 * use case's read and its write, which is what the version checks guard against.
 */
export function racing(store: Store, beforeTransaction: () => Promise<void>): Store {
  return interceptTenantTransactions(store, (tenant) => async (work) => {
    await beforeTransaction();
    return tenant.transaction(work);
  });
}
