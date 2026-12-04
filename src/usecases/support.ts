import { MARKET_STATUSES, TRADER_VISIBLE_STATUSES } from "../domain/market.js";
import type { MarketStatus } from "../domain/market.js";
import { Forbidden, ValidationFailed } from "./errors.js";
import type { MarketRole } from "./ports.js";

export const DEFAULT_PAGE_SIZE = 20;
export const MAX_PAGE_SIZE = 100;

/** The inbox consumer name of the TenantCreated handler. */
export const TENANT_CREATED_CONSUMER = "tenant-created";

/** Whether a role may see a market in this status: traders see open, closed and resolved markets only. */
export function canSee(role: MarketRole, status: MarketStatus): boolean {
  return role === "tenant-admin" || TRADER_VISIBLE_STATUSES.includes(status);
}

/**
 * The statuses a list returns: the requested one, or every status the role may see. A trader who asks for draft or
 * opening is refused (403), so the filter cannot be used to learn about hidden markets.
 */
export function visibleStatuses(role: MarketRole, requested: MarketStatus | undefined): MarketStatus[] {
  if (requested === undefined) return role === "tenant-admin" ? [...MARKET_STATUSES] : [...TRADER_VISIBLE_STATUSES];
  if (!canSee(role, requested)) throw new Forbidden(`A trader cannot list ${requested} markets`);
  return [requested];
}

/** Writing is for tenant admins only. */
export function requireTenantAdmin(role: MarketRole): void {
  if (role !== "tenant-admin") throw new Forbidden("The tenant-admin role is required");
}

// A cursor is opaque to clients: base64url of {"k": the id of the last market of the page}. The list is ordered by id
// (newest first), so the id alone is the position. A client can craft one and the id ends up as an SQL parameter cast
// to uuid, so it is checked completely: a bad cursor is a 400, never a database error.
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function encodeCursor(lastId: string): string {
  return Buffer.from(JSON.stringify({ k: lastId }), "utf8").toString("base64url");
}

export function decodeCursor(cursor: string | undefined): string | null {
  if (cursor === undefined) return null;
  try {
    const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as { k?: unknown };
    if (typeof parsed.k === "string" && UUID_PATTERN.test(parsed.k)) return parsed.k.toLowerCase();
  } catch {
    // Falls through to the validation error below.
  }
  throw new ValidationFailed([{ field: "cursor", message: "The cursor is not valid" }]);
}

export interface PageInput {
  limit?: number | undefined;
  cursor?: string | undefined;
}

export interface PageOf<T> {
  items: T[];
  nextCursor: string | null;
}

/** Reads one page by asking for one row more than the limit; that row tells whether another page follows. */
export async function readPage<T>(
  input: PageInput,
  fetchRows: (limit: number, beforeId: string | null) => Promise<T[]>,
  idOf: (row: T) => string,
): Promise<PageOf<T>> {
  const limit = input.limit ?? DEFAULT_PAGE_SIZE;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE_SIZE) {
    throw new ValidationFailed([{ field: "limit", message: `limit must be an integer from 1 to ${MAX_PAGE_SIZE}` }]);
  }
  const rows = await fetchRows(limit + 1, decodeCursor(input.cursor));
  const items = rows.slice(0, limit);
  const last = items[items.length - 1];
  const nextCursor = rows.length > limit && last !== undefined ? encodeCursor(idOf(last)) : null;
  return { items, nextCursor };
}
