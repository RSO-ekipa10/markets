import type { Market, MarketRules, MarketStatus } from "../domain/market.js";

// Ports: everything a use case needs from the outside world. Adapters implement them (ADR-001).

/** Who is acting and which request it is. */
export interface Caller {
  userId: string;
  correlationId: string;
  /** The id of the request that caused the work. */
  causationId: string;
}

/** The two roles of a tenant that may use markets. A platform admin is refused by the web layer before any use case. */
export type MarketRole = "trader" | "tenant-admin";

/** A caller of a tenant's market endpoints: the tenant and the role come only from the token. */
export interface Actor extends Caller {
  /** The tenant of the token, a UUID in lower case. */
  tenantId: string;
  role: MarketRole;
}

// Markets: the table "markets" of the tenant's own schema.

export interface MarketListQuery {
  /** Only markets with one of these statuses; never empty. */
  statuses: readonly MarketStatus[];
  /** Rows to return (the use case asks for one more than the page size). */
  limit: number;
  /** Only markets whose id is lower than this one (the last id of the previous page); null for the first page. */
  beforeId: string | null;
}

export interface MarketRepository {
  insert(market: Market): Promise<void>;
  /** With lock, the row stays locked until the end of the transaction (SELECT ... FOR UPDATE). */
  findById(id: string, options?: { lock: boolean }): Promise<Market | null>;
  /** Newest first: ordered by id descending (UUIDv7 ids grow with the creation time). */
  list(query: MarketListQuery): Promise<Market[]>;
}

// Shared tables: the inbox and the tenant registry.

export interface InboxEntry {
  /** One consumer per kind of event, for example "tenant-created". */
  consumer: string;
  eventId: string;
  eventType: string;
  processedAt: Date;
}

/** Ids of consumed events, stored in the transaction of the change they caused: a redelivery changes nothing. */
export interface InboxRepository {
  /** INSERT ... ON CONFLICT DO NOTHING: true when the entry is new, false when the event was processed before. */
  record(entry: InboxEntry): Promise<boolean>;
  /** Deletes the entries processed before `olderThan` (DM-06). Returns how many went. */
  purge(olderThan: Date): Promise<number>;
}

/** The tenants this service has a schema for. */
export interface TenantRegistry {
  /**
   * Creates the tenant's schema if it is missing, applies every tenant migration it lacks and registers the tenant.
   * Idempotent. Call it inside a transaction: when that rolls back, no schema and no registration are left behind.
   */
  provision(tenantId: string, now: Date): Promise<void>;
  isRegistered(tenantId: string): Promise<boolean>;
}

export interface SharedRepositories {
  inbox: InboxRepository;
  tenants: TenantRegistry;
}

/** The repositories of one tenant: its own schema's tables and the shared ones, in the same transaction. */
export interface TenantRepositories extends SharedRepositories {
  markets: MarketRepository;
}

export interface TenantStore {
  readonly tenantId: string;
  /** Repositories outside a transaction: each call is on its own. */
  readonly repositories: TenantRepositories;
  /** Everything the callback does through the given repositories commits together or not at all. */
  transaction<T>(work: (repositories: TenantRepositories) => Promise<T>): Promise<T>;
}

export interface Store {
  /** The shared tables outside a transaction: each call is on its own. */
  readonly repositories: SharedRepositories;
  /** A transaction on the shared tables. */
  transaction<T>(work: (repositories: SharedRepositories) => Promise<T>): Promise<T>;
  /**
   * The store of a registered tenant, or null while the tenant has no schema yet: the use case then answers
   * TenantNotReady (503). An adapter may remember registered tenants, because a registration is never undone.
   */
  forTenant(tenantId: string): Promise<TenantStore | null>;
  /** Cheap check that the store answers (readiness). */
  ping(): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  /** A UUIDv7. */
  newId(): string;
}

/** The limits of new markets, read on every request. */
export interface MarketRulesSource {
  current(): MarketRules;
}

/** What shutdown, the web layer and the use cases log through. */
export interface Logger {
  info(fields: object, message?: string): void;
  warn(fields: object, message?: string): void;
  error(fields: object, message?: string): void;
}

/** What the use cases of the requests need. */
export interface UseCaseDeps {
  store: Store;
  clock: Clock;
  ids: IdGenerator;
  logger: Logger;
}
