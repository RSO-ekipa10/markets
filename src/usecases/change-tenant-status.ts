import type { TenantStatusNotice } from "../domain/tenant.js";
import type { Clock, Logger, SharedRepositories, Store } from "./ports.js";
import { TENANT_STATUS_CONSUMER } from "./support.js";
import type { ChangeTenantStatusResult, ChangeTenantStatusUseCase } from "./use-cases.js";

/**
 * Handles one TenantSuspended or TenantReactivated event. Inbox entry, registration and new status commit together or
 * not at all; an error propagates so the delivery is repeated.
 *
 * A suspension may reach this service before TenantCreated (a redelivery can reorder them). The tenant is then
 * registered first, schema included but without a name; the later TenantCreated finds it there, adds the name and
 * leaves the status alone. Holding the event back until TenantCreated is handled would keep redelivering it with the
 * consumer's one message in flight.
 */
export class ChangeTenantStatus implements ChangeTenantStatusUseCase {
  constructor(private readonly deps: { store: Store; clock: Clock; logger: Logger }) {}

  async execute(notice: TenantStatusNotice): Promise<ChangeTenantStatusResult> {
    const { store, clock, logger } = this.deps;
    const now = clock.now();
    const result = await store.transaction((repositories) => this.change(repositories, notice, now));

    const { tenantId, eventId, correlationId, status, statusVersion } = notice;
    const fields = { tenantId, eventId, correlationId, status, statusVersion };
    if (result === "applied") logger.info(fields, "Tenant status changed");
    else logger.info(fields, result === "duplicate" ? "The status event was processed before; nothing changed" : "The status event is older than the status held; nothing changed");
    return result;
  }

  private async change({ inbox, tenants }: SharedRepositories, notice: TenantStatusNotice, now: Date): Promise<ChangeTenantStatusResult> {
    const { eventId, eventType, tenantId, status, statusVersion } = notice;
    const isNew = await inbox.record({ consumer: TENANT_STATUS_CONSUMER, eventId, eventType, processedAt: now });
    if (!isNew) return "duplicate";
    if (!(await tenants.isRegistered(tenantId))) await tenants.provision(tenantId, now);
    return (await tenants.applyStatus(tenantId, status, statusVersion)) ? "applied" : "stale";
  }
}
