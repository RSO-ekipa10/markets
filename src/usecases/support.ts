import { eventSubject } from "../domain/events.js";
import type { CloudEvent, EventContext, EventName } from "../domain/events.js";
import { MARKET_STATUSES, TRADER_VISIBLE_STATUSES } from "../domain/market.js";
import type { MarketStatus } from "../domain/market.js";
import { Forbidden, TenantNotReady, TenantSuspended, ValidationFailed } from "./errors.js";
import type { Caller, IdGenerator, MarketRole, OutboxMessage, Store, TenantStore } from "./ports.js";

// ---------------------------------------------------------------------------------------------------------------
// Names shared by the use cases and the workers

export const DEFAULT_PAGE_SIZE = 20;
export const MAX_PAGE_SIZE = 100;

/** Inbox name under which the TenantCreated handler records its events. */
export const TENANT_CREATED_CONSUMER = "tenant-created";

/** Inbox name of TenantSuspended and TenantReactivated; their event ids are UUIDs, so one name serves both. */
export const TENANT_STATUS_CONSUMER = "tenant-status";

// Opening saga: a worker claims PENDING_OPENING_BATCH rows per tick and leases them for OPENING_LEASE_MS; the
// request that starts an opening leases its own row for just as long.
export const OPENING_LEASE_MS = 60_000;
export const PENDING_OPENING_BATCH = 5;
/** The most markets of one tenant that one run of the automatic close takes on, so that no tenant holds up the others. */
export const AUTO_CLOSE_BATCH = 50;
/** The longest pause between two funding calls whose outcome stayed unknown. */
export const OPENING_MAX_RETRY_DELAY_MS = 300_000;

/**
 * Pause before the next funding call of a market whose last outcome is unknown. `attempts` counts the unknown outcomes
 * so far, this one included: 2 s, 4 s, 8 s, ... capped at 300 s. It never gives up, since the idempotency key makes
 * a repeat harmless and the credits may already be gone.
 */
export function openingRetryDelayMs(attempts: number): number {
  const doublings = Math.min(Math.max(attempts, 1), 30);
  return Math.min(1000 * 2 ** doublings, OPENING_MAX_RETRY_DELAY_MS);
}

/** A market is funded under its own id, for the request as for every retry. */
export const fundingIdempotencyKey = (marketId: string): string => marketId;

// ---------------------------------------------------------------------------------------------------------------
// Events and the outbox

/** The context of the next event of a request: a fresh event id plus the ids that tie it to the request. */
export function eventContext(source: { ids: IdGenerator }, via: Pick<Caller, "correlationId" | "causationId">, at: Date): EventContext {
  const { correlationId, causationId } = via;
  return { eventId: source.ids.newId(), now: at, correlationId, causationId };
}

/** The outbox row of an event: stored under the event's own id so a broker can drop duplicates. */
export function outboxMessage(name: EventName, event: CloudEvent<unknown>, aggregateId: string, at: Date): OutboxMessage {
  const { id, type } = event;
  return { id, type, aggregateId, payload: event, createdAt: at, subject: eventSubject(name, event.tenantid) };
}

// ---------------------------------------------------------------------------------------------------------------
// Who may do and see what

/** Admins see every market; traders only those that are open, closed or resolved. */
export function canSee(role: MarketRole, marketStatus: MarketStatus): boolean {
  return role === "tenant-admin" ? true : TRADER_VISIBLE_STATUSES.includes(marketStatus);
}

/**
 * Statuses a list covers: the one asked for, or everything the role may see. A trader asking for draft or opening gets
 * a 403, so the filter cannot be used to find out about hidden markets.
 */
export function visibleStatuses(role: MarketRole, wanted: MarketStatus | undefined): MarketStatus[] {
  if (wanted === undefined) return MARKET_STATUSES.filter((one) => canSee(role, one));
  if (canSee(role, wanted)) return [wanted];
  throw new Forbidden(`Traders cannot list ${wanted} markets`);
}

/** Creating, opening, closing and resolving are for tenant admins. */
export function requireTenantAdmin(role: MarketRole): void {
  if (role === "tenant-admin") return;
  throw new Forbidden("Only a tenant admin may do this (role tenant-admin is required)");
}

/** The caller's tenant store, or TenantNotReady while the tenant has no schema here. */
export async function requireTenantStore(store: Store, tenantId: string): Promise<TenantStore> {
  const tenantStore = await store.forTenant(tenantId);
  if (tenantStore === null) throw new TenantNotReady();
  return tenantStore;
}

/**
 * The caller's tenant store for a use case that changes markets: TenantNotReady while the tenant has no schema here,
 * TenantSuspended while its organization is suspended. Reads use requireTenantStore and are never refused. The status is
 * read per call, so a suspension applies from the next request; work that was already started (an opening whose funding
 * is settling) does not ask.
 */
export async function requireActiveTenant(store: Store, tenantId: string): Promise<TenantStore> {
  const tenant = await requireTenantStore(store, tenantId);
  if (await tenant.repositories.tenants.isSuspended(tenant.tenantId)) throw new TenantSuspended();
  return tenant;
}

// ---------------------------------------------------------------------------------------------------------------
// Paging
//
// A cursor is opaque to clients: base64url of {"k": id of the last market on the page}. Lists run newest first by id,
// so that id is the whole position. Clients can forge a cursor and its id ends up as a query value, hence the strict
// check: a bad cursor is a 400, never a store error.

const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const encodeCursor = (lastId: string): string => Buffer.from(JSON.stringify({ k: lastId }), "utf8").toString("base64url");

function cursorKey(cursor: string): string | null {
  try {
    const { k } = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as { k?: unknown };
    return typeof k === "string" && UUID_SHAPE.test(k) ? k.toLowerCase() : null;
  } catch {
    return null;
  }
}

export function decodeCursor(token: string | undefined): string | null {
  if (token === undefined) return null;
  const key = cursorKey(token);
  if (key !== null) return key;
  throw new ValidationFailed([{ field: "cursor", message: "The cursor is not valid" }]);
}

export type PageInput = { limit?: number | undefined; cursor?: string | undefined };

export type PageOf<T> = { items: T[]; nextCursor: string | null };

/** Fetches one row beyond the page size; its presence is what says that another page follows. */
export async function readPage<T>(
  paging: PageInput,
  load: (limit: number, beforeId: string | null) => Promise<T[]>,
  idOf: (row: T) => string,
): Promise<PageOf<T>> {
  const size = paging.limit ?? DEFAULT_PAGE_SIZE;
  if (!Number.isInteger(size) || size < 1 || size > MAX_PAGE_SIZE) {
    throw new ValidationFailed([{ field: "limit", message: `limit has to be a whole number between 1 and ${MAX_PAGE_SIZE}` }]);
  }
  const rows = await load(size + 1, decodeCursor(paging.cursor));
  const items = rows.slice(0, size);
  const lastItem = items.at(-1);
  const hasMore = rows.length > size && lastItem !== undefined;
  return { items, nextCursor: hasMore ? encodeCursor(idOf(lastItem)) : null };
}
