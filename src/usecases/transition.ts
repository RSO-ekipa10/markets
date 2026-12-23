import type { CloudEvent, EventName } from "../domain/events.js";
import type { Market } from "../domain/market.js";
import { NotFound, invalidState } from "./errors.js";
import type { TenantRepositories, TenantStore, UseCaseDeps } from "./ports.js";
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

/**
 * The new state and its event, both written through the repositories of one transaction. The update matches only the
 * status and version of `from`, the market as it was read; false, with no event, when the row has moved on.
 */
export async function writeTransition(repositories: TenantRepositories, from: Market, plan: TransitionPlan, at: Date): Promise<boolean> {
  const matched = await repositories.markets.update(plan.next, { status: from.status, version: from.version });
  if (matched) await repositories.outbox.add(outboxMessage(plan.eventName, plan.event, from.id, at));
  return matched;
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
 * transaction.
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
  const transition = plan(current, now);
  const { next, logMessage, logFields } = transition;
  const written = await tenant.transaction((repositories) => writeTransition(repositories, current, transition, now));
  if (!written) throw await lostRace(tenant, marketId);

  deps.logger.info({ tenantId: actor.tenantId, marketId, correlationId: actor.correlationId, version: next.version, ...logFields }, logMessage);
  return next;
}
