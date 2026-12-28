import { isDueForClose } from "../../domain/market.js";
import type { Market } from "../../domain/market.js";
import { endOfLink, shareLinkStatus } from "../../domain/share-link.js";
import type { ShareLink } from "../../domain/share-link.js";
import { INITIAL_STATUS_VERSION } from "../../domain/tenant.js";
import type { TenantStatus } from "../../domain/tenant.js";
import type {
  InboxEntry,
  InboxRepository,
  Logger,
  MarketRepository,
  OutboxRepository,
  OutboxRow,
  PendingOpening,
  PendingOpeningRepository,
  ShareLinkIndex,
  ShareLinkRepository,
  SharedRepositories,
  Store,
  TenantRegistry,
  TenantRepositories,
  TenantStore,
} from "../../usecases/ports.js";
import { DAY_MS } from "../retention.js";
import { currentTraceparent } from "../tracing/events.js";

/** Everything the store holds, of all tenants. */
export interface MemorySnapshot {
  tenants: string[];
  /** The status of the tenants an event has changed; a tenant that is absent is active at version 0. */
  tenantStatuses: Record<string, { status: TenantStatus; statusVersion: number }>;
  /** Display names; a tenant that is absent has none. */
  tenantNames: Record<string, string>;
  markets: Market[];
  shareLinks: ShareLink[];
  outbox: OutboxRow[];
  inbox: InboxEntry[];
  pendingOpenings: PendingOpening[];
}

/**
 * Where a repository runs its operations. On the live data every operation waits its turn behind the running
 * transaction; inside a transaction it runs at once on that transaction's draft, because the turn is already ours.
 */
interface Lane {
  exec<T>(operation: (data: MemorySnapshot) => T): Promise<T>;
}

const blankData = (): MemorySnapshot => ({
  tenants: [], tenantStatuses: {}, tenantNames: {}, markets: [], shareLinks: [], outbox: [], inbox: [], pendingOpenings: [],
});

const millis = (moment: Date): number => moment.getTime();
const ascending = (a: string, b: string): number => (a === b ? 0 : a < b ? -1 : 1);

/** When there is room for one more after `max` in any 24 hours, or null when there is now. */
function roomAfter(made: readonly Date[], max: number, now: Date): Date | null {
  const recent = made.filter((moment) => millis(moment) > millis(now) - DAY_MS).sort((a, b) => millis(b) - millis(a));
  const leaving = recent[max - 1];
  return leaving === undefined ? null : new Date(millis(leaving) + DAY_MS);
}

/** Removes the items that match from the array itself and counts them. */
function removeFrom<T>(items: T[], matches: (item: T) => boolean): number {
  let removed = 0;
  for (let at = items.length - 1; at >= 0; at -= 1) {
    const item = items[at];
    if (item !== undefined && matches(item)) {
      items.splice(at, 1);
      removed += 1;
    }
  }
  return removed;
}

const sameOpening = (tenantId: string, marketId: string) => (row: PendingOpening) => row.tenantId === tenantId && row.marketId === marketId;

function outboxOn(lane: Lane): OutboxRepository {
  const byId = (data: MemorySnapshot, id: string) => data.outbox.find((row) => row.id === id);
  return {
    add: (message) => {
      // Asked for now: the lane may run the change in another request's turn.
      const traceparent = currentTraceparent();
      return lane.exec((data) => {
        data.outbox.push({ ...message, publishedAt: null, attempts: 0, lastError: null, traceparent });
      });
    },
    oldestWaiting: () =>
      lane.exec((data) => {
        const waiting = data.outbox.filter((row) => row.publishedAt === null).map((row) => millis(row.createdAt));
        return waiting.length === 0 ? null : new Date(Math.min(...waiting));
      }),
    // The relay polls one batch at a time, so a claim needs no hold on the rows.
    claimBatch: (max) =>
      lane.exec((data) => {
        const unsent = data.outbox.filter((row) => row.publishedAt === null);
        unsent.sort((a, b) => millis(a.createdAt) - millis(b.createdAt));
        return unsent.slice(0, max).map((row) => structuredClone(row));
      }),
    markPublished: (id, when) =>
      lane.exec((data) => {
        const row = byId(data, id);
        if (row) row.publishedAt = when;
      }),
    markFailed: (id, reason) =>
      lane.exec((data) => {
        const row = byId(data, id);
        if (!row) return;
        row.attempts += 1;
        row.lastError = reason;
      }),
    purgePublished: (cutoff) =>
      lane.exec((data) => removeFrom(data.outbox, (row) => row.publishedAt !== null && millis(row.publishedAt) < millis(cutoff))),
  };
}

function inboxOn(lane: Lane): InboxRepository {
  return {
    // An entry is identified by (consumer, event id); writing the same pair twice keeps the first.
    record: (item) =>
      lane.exec((data) => {
        const seen = data.inbox.some((entry) => entry.consumer === item.consumer && entry.eventId === item.eventId);
        if (!seen) data.inbox.push({ ...item });
        return !seen;
      }),
    purge: (cutoff) => lane.exec((data) => removeFrom(data.inbox, (entry) => millis(entry.processedAt) < millis(cutoff))),
  };
}

function registryOn(lane: Lane): TenantRegistry {
  return {
    provision: (tenantId, _now, name = null) =>
      lane.exec((data) => {
        if (!data.tenants.includes(tenantId)) data.tenants.push(tenantId);
        if (name !== null) data.tenantNames[tenantId] = name;
      }),
    isRegistered: (id) => lane.exec((data) => data.tenants.includes(id)),
    listIds: () => lane.exec((data) => [...data.tenants].sort(ascending)),
    applyStatus: (tenantId, status, statusVersion) =>
      lane.exec((data) => {
        if (!data.tenants.includes(tenantId)) throw new Error(`The tenant ${tenantId} is not registered`);
        if (statusVersion <= (data.tenantStatuses[tenantId]?.statusVersion ?? INITIAL_STATUS_VERSION)) return false;
        data.tenantStatuses[tenantId] = { status, statusVersion };
        return true;
      }),
    isSuspended: (id) => lane.exec((data) => data.tenantStatuses[id.toLowerCase()]?.status === "suspended"),
    displayNameOf: (id) => lane.exec((data) => data.tenantNames[id.toLowerCase()] ?? null),
    nameIfUnnamed: (tenantId, name) =>
      lane.exec((data) => {
        if (!data.tenants.includes(tenantId) || data.tenantNames[tenantId] !== undefined) return false;
        data.tenantNames[tenantId] = name;
        return true;
      }),
  };
}

function pendingOpeningsOn(lane: Lane): PendingOpeningRepository {
  return {
    add: (row) =>
      lane.exec((data) => {
        if (!data.tenants.includes(row.tenantId)) throw new Error(`The tenant ${row.tenantId} is not registered`);
        if (data.pendingOpenings.some(sameOpening(row.tenantId, row.marketId))) {
          throw new Error(`The market ${row.marketId} has a pending opening already`);
        }
        const { tenantId, marketId, correlationId, causationId } = row;
        data.pendingOpenings.push({
          tenantId, marketId, correlationId, causationId,
          attempts: 0,
          lastError: null,
          nextAttemptAt: row.now,
          createdAt: row.now,
          leaseUntil: row.leaseUntil,
        });
      }),
    remove: (tenantId, marketId) =>
      lane.exec((data) => {
        removeFrom(data.pendingOpenings, sameOpening(tenantId, marketId));
      }),
    reschedule: (tenantId, marketId, retryAt, reason) =>
      lane.exec((data) => {
        const row = data.pendingOpenings.find(sameOpening(tenantId, marketId));
        if (!row) return;
        Object.assign(row, { attempts: row.attempts + 1, nextAttemptAt: retryAt, leaseUntil: null, lastError: reason });
      }),
    // Takes the due rows nobody holds at `at`, earliest first, and leases them in the same step.
    claim: (max, until, at) =>
      lane.exec((data) => {
        const free = (row: PendingOpening) => row.leaseUntil === null || millis(row.leaseUntil) <= millis(at);
        const due = data.pendingOpenings.filter((row) => millis(row.nextAttemptAt) <= millis(at) && free(row));
        due.sort((a, b) => millis(a.nextAttemptAt) - millis(b.nextAttemptAt) || ascending(a.tenantId + a.marketId, b.tenantId + b.marketId));
        const taken = due.slice(0, max);
        taken.forEach((row) => {
          row.leaseUntil = until;
        });
        return taken.map((row) => structuredClone(row));
      }),
  };
}

function shareLinkIndexOn(lane: Lane): ShareLinkIndex {
  return {
    findByTokenHash: (tokenHash) => lane.exec((data) => structuredClone(data.shareLinks.find((link) => link.tokenHash === tokenHash) ?? null)),
    purgeEnded: (olderThan) =>
      lane.exec((data) =>
        removeFrom(data.shareLinks, (link) => {
          const end = endOfLink(link);
          return end !== null && millis(end) < millis(olderThan);
        }),
      ),
  };
}

function sharedOn(lane: Lane): SharedRepositories {
  return {
    outbox: outboxOn(lane), inbox: inboxOn(lane), tenants: registryOn(lane), pendingOpenings: pendingOpeningsOn(lane),
    shareLinkIndex: shareLinkIndexOn(lane),
  };
}

/** One tenant's markets. Markets of other tenants are invisible to it. */
function marketsOf(tenantId: string, lane: Lane): MarketRepository {
  const visible = (data: MemorySnapshot): Market[] => data.markets.filter((market) => market.tenantId === tenantId);
  return {
    insert: (market) =>
      lane.exec((data) => {
        if (market.tenantId !== tenantId) throw new Error(`The market belongs to tenant ${market.tenantId}, not to ${tenantId}`);
        if (data.markets.some((other) => other.id === market.id)) throw new Error(`The market ${market.id} exists already`);
        data.markets.push(structuredClone(market));
      }),
    roomAfter: (max, now) => lane.exec((data) => roomAfter(visible(data).map((market) => market.createdAt), max, now)),
    // A lock would need no work here: transactions run one at a time.
    findById: (id) => lane.exec((data) => structuredClone(visible(data).find((market) => market.id === id) ?? null)),
    list: ({ statuses, beforeId, limit }) =>
      lane.exec((data) => {
        const page = visible(data).filter((market) => statuses.includes(market.status) && (beforeId === null || market.id < beforeId));
        return page
          .sort((a, b) => ascending(b.id, a.id))
          .slice(0, limit)
          .map((market) => structuredClone(market));
      }),
    update: (market, expected) =>
      lane.exec((data) => {
        const slot = data.markets.findIndex(
          (stored) => stored.tenantId === tenantId && stored.id === market.id && stored.status === expected.status && stored.version === expected.version,
        );
        if (slot < 0) return false;
        data.markets[slot] = structuredClone(market);
        return true;
      }),
    hasDue: (now) => lane.exec((data) => visible(data).some((market) => isDueForClose(market, now))),
    // Transactions run one at a time, so no market is ever held by another one.
    claimDue: (now, skip) =>
      lane.exec((data) => {
        const due = visible(data).filter((market) => isDueForClose(market, now) && !skip.includes(market.id));
        due.sort((a, b) => millis(a.closeTime) - millis(b.closeTime) || ascending(a.id, b.id));
        return structuredClone(due[0] ?? null);
      }),
  };
}

/** The share links of one tenant's markets; it does not see or change the links of others. */
function shareLinksOf(tenantId: string, lane: Lane): ShareLinkRepository {
  const own = (data: MemorySnapshot): ShareLink[] => data.shareLinks.filter((link) => link.tenantId === tenantId);
  return {
    insert: (link) =>
      lane.exec((data) => {
        if (link.tenantId !== tenantId) throw new Error(`The share link belongs to tenant ${link.tenantId}, not to ${tenantId}`);
        if (data.shareLinks.some((other) => other.id === link.id || other.tokenHash === link.tokenHash)) throw new Error(`The share link ${link.id} exists already`);
        data.shareLinks.push(structuredClone(link));
      }),
    exceededLimit: ({ marketId, createdBy, createdAt }, limits) =>
      lane.exec((data) => {
        const toMarket = own(data).filter((link) => link.marketId === marketId && link.createdBy === createdBy);
        if (toMarket.filter((link) => shareLinkStatus(link, createdAt) === "active").length >= limits.active) return { limit: "active" };
        const made = data.shareLinks.filter((link) => link.createdBy === createdBy);
        const roomAt = roomAfter(made.map((link) => link.createdAt), limits.lastDay, createdAt);
        return roomAt === null ? null : { limit: "lastDay", roomAt };
      }),
    findById: (id) => lane.exec((data) => structuredClone(own(data).find((link) => link.id === id) ?? null)),
    list: ({ marketId, createdBy, limit, beforeId }) =>
      lane.exec((data) => {
        const listed = own(data).filter(
          (link) => link.marketId === marketId && (createdBy === null || link.createdBy === createdBy) && (beforeId === null || link.id < beforeId),
        );
        return listed
          .sort((a, b) => ascending(b.id, a.id))
          .slice(0, limit)
          .map((link) => structuredClone(link));
      }),
    revoke: (id, at) =>
      lane.exec((data) => {
        const slot = data.shareLinks.findIndex((link) => link.tenantId === tenantId && link.id === id && link.revokedAt === null);
        const link = data.shareLinks[slot];
        if (link === undefined) return false;
        data.shareLinks[slot] = { ...link, revokedAt: at };
        return true;
      }),
  };
}

/**
 * In-memory store for unit tests and for local runs that need no persistence. A transaction works on a copy of the
 * data and swaps it in on success, so a failed one leaves nothing behind. Transactions run one at a time, and a call
 * outside a transaction waits for the running one, so it never writes into data that is about to be replaced. Do not
 * call the store's own repositories from inside a transaction callback; use the callback's, or the call waits for a
 * transaction that is waiting for it.
 *
 * With `autoProvision` (APP_ENV=local only) a tenant is registered on first use, so local development needs no
 * TenantCreated event. Off by default: an unknown tenant gets null (HTTP 503).
 */
export class MemoryStore implements Store {
  private data: MemorySnapshot = blankData();
  private tail: Promise<unknown> = Promise.resolve();
  private readonly autoProvision: boolean;
  private readonly logger: Logger | undefined;

  constructor(options: { autoProvision?: boolean; logger?: Logger } = {}) {
    this.autoProvision = options.autoProvision ?? false;
    this.logger = options.logger;
  }

  private readonly queued: Lane = { exec: (operation) => this.serialized(() => operation(this.data)) };

  readonly repositories: SharedRepositories = sharedOn(this.queued);

  transaction<T>(work: (repositories: SharedRepositories) => Promise<T>): Promise<T> {
    return this.transact((lane) => work(sharedOn(lane)));
  }

  // One relay per process, and its operations already queue behind transactions.
  withRelayLock<T>(work: (outbox: OutboxRepository) => Promise<T>): Promise<T | null> {
    return work(outboxOn(this.queued));
  }

  async forTenant(tenantId: string): Promise<TenantStore | null> {
    const standing = await this.enrol(tenantId);
    if (standing === "unknown") return null;
    if (standing === "added") this.logger?.info({ tenantId }, "APP_ENV=local: tenant provisioned on first use");
    const reposOn = (lane: Lane): TenantRepositories => ({ ...sharedOn(lane), markets: marketsOf(tenantId, lane), shareLinks: shareLinksOf(tenantId, lane) });
    return {
      tenantId,
      repositories: reposOn(this.queued),
      transaction: (work) => this.transact((lane) => work(reposOn(lane))),
    };
  }

  ping(): Promise<void> {
    return Promise.resolve();
  }

  /** A deep copy of everything stored, for assertions in tests. */
  snapshot(): MemorySnapshot {
    return structuredClone(this.data);
  }

  private enrol(tenantId: string): Promise<"known" | "added" | "unknown"> {
    return this.serialized(() => {
      if (this.data.tenants.includes(tenantId)) return "known";
      if (!this.autoProvision) return "unknown";
      this.data.tenants.push(tenantId);
      return "added";
    });
  }

  private transact<T>(body: (lane: Lane) => Promise<T>): Promise<T> {
    return this.serialized(async () => {
      const draft = structuredClone(this.data);
      // The turn is already ours here, so operations run at once; a throw becomes a rejection.
      const inDraft: Lane = { exec: (operation) => new Promise((resolve) => resolve(operation(draft))) };
      const outcome = await body(inDraft);
      this.data = draft;
      return outcome;
    });
  }

  private serialized<T>(job: () => T | Promise<T>): Promise<T> {
    const result = this.tail.then(job);
    this.tail = result.catch(() => undefined);
    return result;
  }
}
