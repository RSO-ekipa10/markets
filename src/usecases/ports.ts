import type { CloudEvent } from "../domain/events.js";
import type { Market, MarketRules, MarketStatus } from "../domain/market.js";
import type { ShareLink } from "../domain/share-link.js";
import type { TenantStatus } from "../domain/tenant.js";

// The edge of the use cases: what they ask of the outside world. Adapters supply the implementations (ADR-001).

// ---------------------------------------------------------------------------------------------------------------
// Platform services

type Done = Promise<void>;

export type Clock = { now(): Date };

export type IdGenerator = {
  /** A fresh UUIDv7. */
  newId(): string;
};

/** Makes the secret of a share link. */
export type ShareTokenGenerator = {
  /** 32 bytes from a cryptographic source, in base64url: 43 characters. */
  newToken(): string;
};

/** One log call: structured fields first, then an optional sentence. */
type LogCall = (fields: object, message?: string) => void;

/** Where the use cases, the web layer and shutdown write their log lines. */
export interface Logger { info: LogCall; warn: LogCall; error: LogCall }

/** The limits for new markets; asked again on each request so a changed setting applies at once. */
export type MarketRulesSource = { current(): MarketRules };

/** How many may be made in any 24 hours: markets by an organization, share links by a person. */
export type DailyLimits = { markets: number; shareLinks: number };

/** The daily limits in force; asked at every request, like the market rules. */
export type DailyLimitsSource = { dailyLimits(): DailyLimits };

/** Hands one event to the broker on behalf of the outbox relay; `headers` go with the message, beside the event. */
export type EventPublisher = {
  publish(subject: string, event: CloudEvent<unknown>, messageId: string, headers?: Readonly<Record<string, string>>): Done;
};

// ---------------------------------------------------------------------------------------------------------------
// Callers

export type Caller = {
  userId: string; correlationId: string;
  /** Id of the request that set the work going; events carry it as "causationid". */
  causationId: string;
};

/** Roles that can reach the market endpoints. The web layer turns a platform admin away before a use case runs. */
export type MarketRole = "tenant-admin" | "trader";

/** Someone calling a tenant's market endpoints. Tenant and role are read from the token and nowhere else. */
export type Actor = Caller & { tenantId: string /* lower-case UUID of the token's tenant */; role: MarketRole };

// ---------------------------------------------------------------------------------------------------------------
// Trading: funding a market

/** `creatorId` is the market's creator, whose credits pay; `amount` is its fundingAmount. */
export type FundingRequest = { marketId: string; tenantId: string; creatorId: string; amount: number };

/**
 * How one funding call ended. A client never throws; each way it can fail is a member here, and the use case decides
 * what that means for the market.
 */
export type FundingResult =
  /** Credits were taken. Repeating the call with the same Idempotency-Key answers the same. */
  | { kind: "funded" }
  /** The creator cannot pay and nothing was taken. */
  | { kind: "insufficient_credits" }
  /**
   * A 4xx for any other reason; this call took nothing. On a repeat FinishOpening does not trust a 401 or 403,
   * because those say nothing about an earlier call whose answer was lost.
   */
  | { kind: "rejected"; status: number; detail: string }
  /**
   * The call went nowhere (no service token, or the client declined to call). After a repeat an earlier call might
   * have funded the market, so FinishOpening leaves it opening then.
   */
  | { kind: "not_sent"; reason: string; retryAfterSeconds: number }
  /** A timeout, a network error or a 5xx: trading may or may not have taken the credits. */
  | { kind: "unknown"; reason: string };

export type FundingClient = {
  /** Calls with the same idempotency key are one and the same funding. */
  fund(call: FundingRequest, key: string): Promise<FundingResult>;
};

// ---------------------------------------------------------------------------------------------------------------
// Storage of one tenant: markets

export type MarketListQuery = {
  /** Markets in any of these statuses; the list is never empty. */
  statuses: readonly MarketStatus[];
  /** How many rows to return; the use case asks for one more than a page holds. */
  limit: number;
  /** Only ids below this one (the last id of the page before); null on the first page. */
  beforeId: string | null;
};

export type MarketRepository = {
  insert(market: Market): Done;
  /**
   * When the tenant may make a market again after `max` in the 24 hours before `now`, whatever became of them; null when
   * it may now. Only inside a transaction: whoever asks for the same tenant next waits until it ends, and so counts what
   * it inserted.
   */
  roomAfter(max: number, now: Date): Promise<Date | null>;
  /** With `lock`, no other writer touches the row until the transaction ends. */
  findById(id: string, options?: LockOption): Promise<Market | null>;
  /** Newest first, by id descending; UUIDv7 ids grow with time. */
  list(filter: MarketListQuery): Promise<Market[]>;
  /**
   * Writes `market`, a domain transition's result, only when the stored row still has the expected status and version.
   * With several writers racing, exactly one wins; false means the row had already changed.
   */
  update(market: Market, expected: Pick<Market, "status" | "version">): Promise<boolean>;
  /** Whether an open market has reached its close time at `now`. All that a tenant with nothing due costs. */
  hasDue(now: Date): Promise<boolean>;
  /**
   * The open market that has been due the longest at `now`, locked until the transaction ends; null when there is none.
   * A market that another transaction holds is passed over, not waited for, and so are the ids in `skip`. Only inside
   * a transaction.
   */
  claimDue(now: Date, skip: readonly string[]): Promise<Market | null>;
};

export type LockOption = { lock: boolean };

// ---------------------------------------------------------------------------------------------------------------
// Storage of one tenant: share links

export type ShareLinkListQuery = {
  marketId: string;
  /** Only the links this user made; null lists everybody's. */
  createdBy: string | null;
  limit: number;
  beforeId: string | null;
};

export type ShareLinkLimits = Readonly<{ active: number; lastDay: number }>;

/** The limit a new link would exceed, and for that of the day the moment when there is room again. */
export type ExceededLinkLimit = { limit: "active" } | { limit: "lastDay"; roomAt: Date };

/**
 * The links of one tenant. All tenants' links are in one table (see ShareLinkIndex), so the tenant is part of the
 * repository and not of a call: there is no call that could leave it out.
 */
export type ShareLinkRepository = {
  insert(link: ShareLink): Done;
  /**
   * Which limit of its maker the link would exceed, or null when there is room: `active` counts the links to its market
   * that are active when it is made, `lastDay` all that its maker made in the 24 hours before, to whatever market of
   * whatever tenant, ended ones included. Only inside a transaction: whoever asks for the same person next waits until it
   * ends, and so counts what it inserted.
   */
  exceededLimit(link: ShareLink, limits: ShareLinkLimits): Promise<ExceededLinkLimit | null>;
  findById(id: string): Promise<ShareLink | null>;
  /** Newest first, by id descending. */
  list(filter: ShareLinkListQuery): Promise<ShareLink[]>;
  /** Of several calls for one link exactly one gets true: the one that revoked it. */
  revoke(id: string, at: Date): Promise<boolean>;
};

// ---------------------------------------------------------------------------------------------------------------
// Storage shared by all tenants: outbox, inbox, registry, pending openings, share links by token

export type OutboxMessage = {
  /** The event's id, which a broker also uses to drop duplicates. */
  id: string;
  aggregateId: string; subject: string; type: string;
  /** The complete CloudEvent. */
  payload: CloudEvent<unknown>;
  createdAt: Date;
};

export type OutboxRow = OutboxMessage & {
  publishedAt: Date | null; attempts: number; lastError: string | null;
  /** The trace the event was written in, as the W3C header of that name; null without one. The store adds it by itself. */
  traceparent: string | null;
};

export type OutboxRepository = {
  /** When the oldest event that is not published yet was stored, or null when none waits. */
  oldestWaiting(): Promise<Date | null>;
  add(message: OutboxMessage): Done;
  /**
   * The oldest unpublished rows. Not locked: use it inside `Store.withRelayLock`, which keeps other instances from
   * publishing the same rows meanwhile.
   */
  claimBatch(max: number): Promise<OutboxRow[]>;
  markPublished(id: string, when: Date): Done;
  markFailed(id: string, reason: string): Done;
  /** Removes rows published before `olderThan`, however many; rows never published stay. Returns how many were removed. */
  purgePublished(cutoff: Date): Promise<number>;
};

export type InboxEntry = {
  /** One consumer per kind of event, e.g. "tenant-created". */
  consumer: string;
  eventId: string; eventType: string; processedAt: Date;
};

/** Ids of events already handled, written in the same transaction as their effect, so a redelivery does nothing. */
export type InboxRepository = {
  /** Writes the entry unless present: true if it was new, false if the event was handled earlier. */
  record(item: InboxEntry): Promise<boolean>;
  /** Removes entries processed before `olderThan` and returns how many. */
  purge(cutoff: Date): Promise<number>;
};

/** Which tenants have a schema here, and whether each one may change its markets. */
export type TenantRegistry = {
  /**
   * Makes the tenant's schema if absent, applies the tenant migrations it misses and registers the tenant. Repeating
   * it changes nothing but the name. Use inside a transaction so a rollback leaves neither schema nor registration.
   * `name` is the organization's display name; without one the stored name stays.
   */
  provision(tenantId: string, now: Date, name?: string | null): Done;
  isRegistered(id: string): Promise<boolean>;
  /** Every registered tenant, in the order of their ids. */
  listIds(): Promise<string[]>;
  /**
   * Moves the tenant to `status` only when `statusVersion` is above the version it holds; a late or repeated
   * event changes nothing. True if it was applied. The tenant must be registered. A tenant no event has changed is
   * active at version 0.
   */
  applyStatus(tenantId: string, status: TenantStatus, statusVersion: number): Promise<boolean>;
  /** True while the tenant is suspended. A tenant that is not registered is not suspended. */
  isSuspended(id: string): Promise<boolean>;
  /** Null when no event has told it. */
  displayNameOf(id: string): Promise<string | null>;
  /** Names a registered tenant that has no name, and says whether it did. A name that is there stays. */
  nameIfUnnamed(tenantId: string, name: string): Promise<boolean>;
};

/** What is done with links without knowing their tenant: opening one, for which people bring its token only, and cleaning up. */
export type ShareLinkIndex = {
  findByTokenHash(tokenHash: string): Promise<ShareLink | null>;
  /** Deletes the links of all tenants that were revoked or expired before `olderThan`, whichever came first, and returns how many. */
  purgeEnded(olderThan: Date): Promise<number>;
};

/** The ids that tie a pending opening to the request that began it; a retry's event repeats them. */
type OpeningTrail = { tenantId: string; marketId: string; correlationId: string; causationId: string };

/** A market stuck in "opening" until trading's funding answer is settled. */
export type PendingOpening = OpeningTrail & {
  /** How many funding calls ended unknown. */
  attempts: number;
  nextAttemptAt: Date;
  /** Some instance owns the row until then; null if none does. */
  leaseUntil: Date | null;
  lastError: string | null;
  createdAt: Date;
};

export type NewPendingOpening = OpeningTrail & { now: Date; leaseUntil: Date };

export type PendingOpeningRepository = {
  /**
   * Records a market that has just become "opening": zero attempts, due `now`, leased until `leaseUntil` because the
   * requesting call makes the first funding call itself. If it dies, the lease lapses and the retry worker takes over.
   * Write it in the transaction that changes the market's status.
   */
  add(row: NewPendingOpening): Done;
  /** The opening is settled, either open or back in draft. Fine if the row is already gone. */
  remove(tenantId: string, marketId: string): Done;
  /** Still unknown: counts one more attempt, due at `retryAt`, frees the lease and keeps the error. */
  reschedule(tenantId: string, marketId: string, retryAt: Date, reason: string): Done;
  /**
   * Picks up to `limit` rows due at `now` and not leased then, earliest due first, and leases them until `leaseUntil`
   * in the same step so two instances never hold one row. Not for use inside a transaction.
   */
  claim(max: number, until: Date, at: Date): Promise<PendingOpening[]>;
};

export type SharedRepositories = {
  outbox: OutboxRepository; inbox: InboxRepository;
  tenants: TenantRegistry; pendingOpenings: PendingOpeningRepository;
  shareLinkIndex: ShareLinkIndex;
};

/** One tenant's own data together with the shared data, usable in a single transaction. */
export type TenantRepositories = SharedRepositories & { markets: MarketRepository; shareLinks: ShareLinkRepository };

// ---------------------------------------------------------------------------------------------------------------
// Stores

/** Runs `work` in one transaction: what it does through the repositories it is given commits together or not at all. */
type InTransaction<R> = <T>(work: (repositories: R) => Promise<T>) => Promise<T>;

export type TenantStore = {
  readonly tenantId: string;
  /** Standalone repositories: every call is its own transaction. */
  readonly repositories: TenantRepositories;
  readonly transaction: InTransaction<TenantRepositories>;
};

export type Store = {
  /** Shared data, each call on its own. */
  readonly repositories: SharedRepositories;
  /** A transaction over the shared data. */
  readonly transaction: InTransaction<SharedRepositories>;
  /**
   * The store of a registered tenant, or null for one that is not registered; a use case then answers TenantNotReady
   * (503). Throws TenantNotReady while the schema of a registered tenant is lost or cannot be brought up to date: its
   * markets exist, so nothing about them may be concluded or cleaned up.
   * An operator can remove a tenant at any time, so an adapter may not remember that one was registered.
   */
  forTenant(id: string): Promise<TenantStore | null>;
  /**
   * Runs `work` on the outbox while this instance holds the relay lock, outside any transaction, so a slow broker keeps
   * no transaction open. Only one instance publishes at a time, so two do not send the same batch.
   * Returns null, without running `work`, while another instance holds the lock.
   */
  withRelayLock<T>(work: (outbox: OutboxRepository) => Promise<T>): Promise<T | null>;
  /** A cheap round trip to show the store is answering (readiness). */
  ping(): Done;
};

// ---------------------------------------------------------------------------------------------------------------
// What the use cases are constructed with

/** The services every use case of a request needs. */
export type UseCaseDeps = { store: Store; clock: Clock; ids: IdGenerator; logger: Logger };

export type ShareLinkDeps = UseCaseDeps & { tokens: ShareTokenGenerator };

/** The opening saga calls trading as well. */
export type OpeningDeps = UseCaseDeps & { funding: FundingClient };
