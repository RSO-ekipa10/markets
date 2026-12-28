import { FakeFundingClient } from "../../src/adapters/memory/fake-funding-client.js";
import { MemoryStore } from "../../src/adapters/memory/memory-store.js";
import { RuntimeSettingsHolder } from "../../src/adapters/runtime-config.js";
import { DEFAULT_RUNTIME_SETTINGS } from "../../src/config.js";
import type { FakeFundingMode } from "../../src/config.js";
import { randomShareTokens } from "../../src/adapters/system.js";
import { AdmitShareLink } from "../../src/usecases/admit-share-link.js";
import { CloseMarket } from "../../src/usecases/close-market.js";
import { CreateMarket } from "../../src/usecases/create-market.js";
import { CreateShareLink } from "../../src/usecases/create-share-link.js";
import { FinishOpening } from "../../src/usecases/finish-opening.js";
import { GetMarket } from "../../src/usecases/get-market.js";
import { ListMarkets } from "../../src/usecases/list-markets.js";
import { ListShareLinks } from "../../src/usecases/list-share-links.js";
import { LookupSharedMarket } from "../../src/usecases/lookup-shared-market.js";
import { OpenMarket } from "../../src/usecases/open-market.js";
import { ChangeTenantStatus } from "../../src/usecases/change-tenant-status.js";
import { ProvisionTenant } from "../../src/usecases/provision-tenant.js";
import { ResolveMarket } from "../../src/usecases/resolve-market.js";
import { RetryOpening } from "../../src/usecases/retry-opening.js";
import { RevokeShareLink } from "../../src/usecases/revoke-share-link.js";
import type { ChangeTenantStatusUseCase, MarketUseCases, ProvisionTenantUseCase, RetryOpeningUseCase, ShareLinkUseCases } from "../../src/usecases/use-cases.js";
import { RecordingLogger, SequentialIds, TENANT_A, TENANT_B, TestClock, organizationName } from "./fakes.js";

export interface CoreOptions {
  /** The store registers an unknown tenant on its first use (APP_ENV=local); default false: it answers tenant_not_ready. */
  autoProvision?: boolean;
  /** How the fake funding client answers; default "funded". */
  fundingMode?: FakeFundingMode;
}

/**
 * The use cases over the in-memory adapters. Nothing is provisioned yet: `provisionTenants(core)` registers TENANT_A and
 * TENANT_B through the use case that handles TenantCreated, so that the tests start like a service that has processed
 * two such events. A test of the 503 tenant_not_ready uses a tenant that is not among them.
 */
export function createCore({ autoProvision = false, fundingMode = "funded" }: CoreOptions = {}) {
  const logger = new RecordingLogger();
  const clock = new TestClock();
  const ids = new SequentialIds();
  const store = new MemoryStore({ logger, autoProvision });
  const rules = new RuntimeSettingsHolder(DEFAULT_RUNTIME_SETTINGS);
  const funding = new FakeFundingClient(fundingMode);
  const shared = { store, clock, ids, logger };

  const finishOpening = new FinishOpening({ ...shared, funding });
  const retryOpening: RetryOpeningUseCase = new RetryOpening(finishOpening, logger);
  const useCases: MarketUseCases & ShareLinkUseCases & { provisionTenant: ProvisionTenantUseCase; changeTenantStatus: ChangeTenantStatusUseCase } = {
    createMarket: new CreateMarket(shared, rules),
    listMarkets: new ListMarkets(store),
    getMarket: new GetMarket(store),
    openMarket: new OpenMarket(shared, finishOpening),
    closeMarket: new CloseMarket(shared),
    resolveMarket: new ResolveMarket(shared),
    createShareLink: new CreateShareLink({ ...shared, tokens: randomShareTokens }, rules),
    listShareLinks: new ListShareLinks(shared),
    revokeShareLink: new RevokeShareLink(shared),
    lookupSharedMarket: new LookupSharedMarket(shared),
    admitShareLink: new AdmitShareLink(shared),
    provisionTenant: new ProvisionTenant({ store, clock, logger }),
    changeTenantStatus: new ChangeTenantStatus({ store, clock, logger }),
  };
  return { store, clock, ids, logger, rules, funding, finishOpening, retryOpening, useCases };
}

export type Core = ReturnType<typeof createCore>;

/** Registers the tenants as TenantCreated events do (default TENANT_A and TENANT_B), one event id each. */
export async function provisionTenants(core: Core, tenantIds: readonly string[] = [TENANT_A, TENANT_B]): Promise<void> {
  const events = tenantIds.map((tenantId) => ({
    eventId: `00000000-0000-7000-8000-${tenantId.slice(-12)}`,
    eventType: "si.chance.tenants.TenantCreated.v1",
    tenantId,
    correlationId: `provision-${tenantId.slice(-2)}`,
    name: organizationName(tenantId),
  }));
  for (const event of events) await core.useCases.provisionTenant.execute(event);
}

/** Applies a TenantSuspended (status "suspended") or TenantReactivated (status "active") event of the given version. */
export function changeTenantStatus(core: Core, tenantId: string, status: "suspended" | "active", statusVersion: number) {
  return core.useCases.changeTenantStatus.execute({
    eventId: `00000000-0000-7000-8000-${String(statusVersion).padStart(12, "0")}`,
    eventType: status === "suspended" ? "si.chance.tenants.TenantSuspended.v1" : "si.chance.tenants.TenantReactivated.v1",
    tenantId,
    correlationId: null,
    status,
    statusVersion,
  });
}
