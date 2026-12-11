import type { CloudEvent, EventName } from "../domain/events.js";
import type { Market } from "../domain/market.js";
import { NotFound, invalidState } from "./errors.js";
import type { TenantStore, UseCaseDeps } from "./ports.js";
import { outboxMessage, requireActiveTenant, requireTenantAdmin } from "./support.js";
import type { MarketInput } from "./use-cases.js";

/** What an admin transition decided for one market: its new state, the event that announces it and what to log. */
export interface TransitionPlan {
  next: Market;
  eventName: EventName;
  event: CloudEvent<unknown>;
  logMessage: string;
  logFields?: object;
}

/** The 409 for a conditional update that matched nothing; says what the market became if it can still be read. */
async function lostRace(tenant: TenantStore, marketId: string) {
  const latest = await tenant.repositories.markets.findById(marketId);
  const suffix = latest ? ` and is now ${latest.status}` : "";
  return invalidState(`The market was changed by another request${suffix}`);
}

/**
 * The part close and resolve have in common: admin only, the tenant not suspended, the market has to exist, the
 * caller's `plan` applies the domain rule and builds the event, and then the new state and the event are stored in one
 * transaction (REL-01).
 * The update only matches the status and version that were read, so of two racing calls one wins and the other gets
 * a 409.
 */
export async function runAdminTransition(
  deps: UseCaseDeps,
  input: MarketInput,
  plan: (market: Market, now: Date) => TransitionPlan,
): Promise<Market> {
  const { actor, marketId } = input;
  requireTenantAdmin(actor.role);
  const tenant = await requireActiveTenant(deps.store, actor.tenantId);
  const current = await tenant.repositories.markets.findById(marketId);
  if (current === null) throw new NotFound();

  const now = deps.clock.now();
  const { next, eventName, event, logMessage, logFields } = plan(current, now);
  const written = await tenant.transaction(async (repositories) => {
    const matched = await repositories.markets.update(next, { status: current.status, version: current.version });
    if (matched) await repositories.outbox.add(outboxMessage(eventName, event, current.id, now));
    return matched;
  });
  if (!written) throw await lostRace(tenant, marketId);

  deps.logger.info({ tenantId: actor.tenantId, marketId, correlationId: actor.correlationId, version: next.version, ...logFields }, logMessage);
  return next;
}
