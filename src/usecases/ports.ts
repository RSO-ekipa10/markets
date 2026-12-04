import type { CloudEvent } from "../domain/events.js";
import type { Market, MarketRules, MarketStatus } from "../domain/market.js";

// Ports: everything a use case needs from the outside world. Adapters implement them (ADR-001).

/** Who is acting and which request it is, for the events a use case writes. */
export interface Caller {
  userId: string;
  correlationId: string;
  /** The id of the request that caused the work; it becomes "causationid" of the events. */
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

// Markets: kept in the tenant's own schema.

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
  /** With lock, the market is locked against other writers until the end of the transaction. */
  findById(id: string, options?: { lock: boolean }): Promise<Market | null>;
  /** Newest first: ordered by id descending (UUIDv7 ids grow with the creation time). */
  list(query: MarketListQuery): Promise<Market[]>;
  /**
   * Stores `market` (the result of a domain transition) only if the stored one still has the expected status and
   * version, so that of several concurrent writers one wins. False when nothing matched: someone changed it first.
   */
  update(market: Market, expected: { status: MarketStatus; version: number }): Promise<boolean>;
}

// Shared data: the outbox, the inbox, the tenant registry and the openings that wait for a funding answer.

export interface OutboxMessage {
  /** The id of the event; it is also the id a broker deduplicates by. */
  id: string;
  aggregateId: string;
  subject: string;
  type: string;
  /** The whole CloudEvent. */
  payload: CloudEvent<unknown>;
  createdAt: Date;
}

export interface OutboxRow extends OutboxMessage {
  publishedAt: Date | null;
  attempts: number;
  lastError: string | null;
}

export interface OutboxRepository {
  add(message: OutboxMessage): Promise<void>;
  /**
   * Unpublished rows, oldest first, held for the transaction. One instance publishes at a time, so that the events of
   * a tenant keep their order with several replicas: while another transaction holds the claim, this one gets no rows.
   * Call it inside a transaction.
   */
  claimBatch(limit: number): Promise<OutboxRow[]>;
  markPublished(id: string, at: Date): Promise<void>;
  markFailed(id: string, error: string): Promise<void>;
  /** Deletes the rows published before `olderThan`; unpublished rows stay however old they are. Returns how many went. */
  purgePublished(olderThan: Date): Promise<number>;
}

export interface InboxEntry {
  /** One consumer per kind of event, for example "tenant-created". */
  consumer: string;
  eventId: string;
  eventType: string;
  processedAt: Date;
}

/** Ids of consumed events, stored in the transaction of the change they caused: a redelivery changes nothing. */
export interface InboxRepository {
  /** Insert-if-absent: true when the entry is new, false when the event was processed before. */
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

/** A market in "opening" whose funding answer is not settled yet. */
export interface PendingOpening {
  tenantId: string;
  marketId: string;
  /** Of the request that began the opening; the event of a later retry carries them too. */
  correlationId: string;
  causationId: string;
  /** Funding calls whose outcome stayed unknown. */
  attempts: number;
  nextAttemptAt: Date;
  /** An instance works on the row until this time; null when nobody does. */
  leaseUntil: Date | null;
  lastError: string | null;
  createdAt: Date;
}

export interface PendingOpeningRepository {
  /**
   * Adds the row of a market that just became "opening": no attempts, due at `now`, leased until `leaseUntil`, because
   * the request that began the opening makes the first funding call itself. If that request dies, the lease ends and the
   * retry worker takes over. Call it in the transaction that changes the market's status.
   */
  add(row: { tenantId: string; marketId: string; correlationId: string; causationId: string; now: Date; leaseUntil: Date }): Promise<void>;
  /** The opening settled (open, or back to draft). No error when the row is gone already. */
  remove(tenantId: string, marketId: string): Promise<void>;
  /** The outcome is still unknown: one more attempt, due at `retryAt`, the lease cleared, the error kept. */
  reschedule(tenantId: string, marketId: string, retryAt: Date, error: string): Promise<void>;
  /**
   * Takes up to `limit` rows that are due at `now` and not leased at `now`, earliest due first, and leases them until
   * `leaseUntil` at once, so that two instances never get the same row. Call it outside a transaction.
   */
  claim(limit: number, leaseUntil: Date, now: Date): Promise<PendingOpening[]>;
}

export interface SharedRepositories {
  outbox: OutboxRepository;
  inbox: InboxRepository;
  tenants: TenantRegistry;
  pendingOpenings: PendingOpeningRepository;
}

/** The repositories of one tenant: its own schema's data and the shared data, in the same transaction. */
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
  /** The shared data outside a transaction: each call is on its own. */
  readonly repositories: SharedRepositories;
  /** A transaction on the shared data. */
  transaction<T>(work: (repositories: SharedRepositories) => Promise<T>): Promise<T>;
  /**
   * The store of a registered tenant, or null while the tenant has no schema yet: the use case then answers
   * TenantNotReady (503). An adapter may remember registered tenants, because a registration is never undone.
   */
  forTenant(tenantId: string): Promise<TenantStore | null>;
  /** Cheap check that the store answers (readiness). */
  ping(): Promise<void>;
}

// The funding call to trading.

export interface FundingRequest {
  marketId: string;
  tenantId: string;
  /** The creator of the market, whose credits fund it. */
  creatorId: string;
  /** Credits: the market's fundingAmount. */
  amount: number;
}

/**
 * Every outcome of one funding call. A client never throws: each failure is one of these, and the use case decides
 * what it means for the market.
 */
export type FundingResult =
  /** The credits were taken; a repeat with the same Idempotency-Key answers the same. */
  | { kind: "funded" }
  /** The creator has too few credits; nothing was taken. */
  | { kind: "insufficient_credits" }
  /**
   * Trading refused the request for another reason (a 4xx): nothing was taken by it. On a retry FinishOpening does not
   * trust a 401 or 403, which say nothing about an earlier call whose outcome was unknown.
   */
  | { kind: "rejected"; status: number; detail: string }
  /**
   * This call sent nothing (no service token, or the client refuses to call). On a retry an earlier call may still
   * have funded the market, so FinishOpening keeps the market opening there.
   */
  | { kind: "not_sent"; reason: string; retryAfterSeconds: number }
  /** Timeout, network error or a server error: trading may or may not have taken the credits. */
  | { kind: "unknown"; reason: string };

export interface FundingClient {
  /** The same idempotency key always means the same funding. */
  fund(request: FundingRequest, idempotencyKey: string): Promise<FundingResult>;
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

/** Publishes one event to the broker; the outbox relay uses it. */
export interface EventPublisher {
  publish(subject: string, event: CloudEvent<unknown>, messageId: string): Promise<void>;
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

/** The opening saga also calls trading. */
export interface OpeningDeps extends UseCaseDeps {
  funding: FundingClient;
}
