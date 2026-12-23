import type { TenantCreatedNotice } from "../domain/tenant.js";
import type { Clock, Logger, SharedRepositories, Store } from "./ports.js";
import { TENANT_CREATED_CONSUMER } from "./support.js";
import type { ProvisionTenantResult, ProvisionTenantUseCase } from "./use-cases.js";

const MESSAGES: Record<ProvisionTenantResult, string> = {
  provisioned: "Tenant provisioned",
  named: "TenantCreated was processed before; the tenant had no name and has one now",
  duplicate: "TenantCreated was processed before; nothing changed",
};

/**
 * Handles one TenantCreated event of the tenants service. The inbox entry, the tenant's schema with its migrations and
 * the registration commit together or not at all. A redelivered event is found in the inbox and changes nothing
 * (DM-06); an error propagates so the delivery is repeated, and a crash never leaves a half-provisioned tenant.
 *
 * One thing a repeat may still do is to name a tenant that has no name: a version of this service that did not keep
 * names has handled the event, and its inbox entry would stand in the way for a month.
 */
export class ProvisionTenant implements ProvisionTenantUseCase {
  constructor(private readonly deps: { store: Store; clock: Clock; logger: Logger }) {}

  async execute(notice: TenantCreatedNotice): Promise<ProvisionTenantResult> {
    const { store, clock, logger } = this.deps;
    const now = clock.now();
    const result = await store.transaction((repositories) => this.register(repositories, notice, now));

    const { tenantId, eventId, correlationId } = notice;
    logger.info({ tenantId, eventId, correlationId }, MESSAGES[result]);
    return result;
  }

  private async register({ inbox, tenants }: SharedRepositories, notice: TenantCreatedNotice, now: Date): Promise<ProvisionTenantResult> {
    const { eventId, eventType, tenantId, name } = notice;
    const isNew = await inbox.record({ consumer: TENANT_CREATED_CONSUMER, eventId, eventType, processedAt: now });
    if (!isNew) return name !== null && (await tenants.nameIfUnnamed(tenantId, name)) ? "named" : "duplicate";
    await tenants.provision(tenantId, now, name);
    return "provisioned";
  }
}
