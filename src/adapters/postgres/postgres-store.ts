import pg from "pg";
import type { CloudEvent } from "../../domain/events.js";
import type { Market, MarketStatus, Outcome } from "../../domain/market.js";
import type { ShareLink } from "../../domain/share-link.js";
import { parseSharing } from "../../domain/sharing.js";
import type { LinkType } from "../../domain/sharing.js";
import { isTenantId, tenantSchemaIdentifier } from "../../domain/tenant.js";
import { TenantNotReady } from "../../usecases/errors.js";
import type {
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
import { whileLocked, withClient } from "./connection.js";
import { MIGRATIONS_DIRS, MigrationLockTimeout, findTenantSchema, migrateTenantSchema, provisionTenantSchema } from "./migrate.js";
import type { MigrationFolders } from "./migrate.js";
import { connectionSilent } from "./unavailable.js";

/** A pool, or a connection that belongs to one open transaction. */
type Db = Pick<pg.Pool, "query">;

/** Advisory lock that lets one relay at a time publish outbox rows. The migration lock (migrate.ts) is the number before. */
export const OUTBOX_RELAY_LOCK_KEY = 727_002;

/** First half of the advisory locks under which one person's links are counted; the second is a hash of the person. */
const SHARE_LINK_LOCK_CLASS = 727_003;
/** The same for the new markets of one tenant. */
const NEW_MARKET_LOCK_CLASS = 727_004;

/** A stored error text is cut here, so a long message cannot bloat a row. */
const ERROR_TEXT_LIMIT = 2000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const quiet: Logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

const affected = (result: pg.QueryResult): number => result.rowCount ?? 0;

const clip = (text: string): string => text.slice(0, ERROR_TEXT_LIMIT);

// Shared tables are always named with the prefix "shared."; a tenant's tables with the quoted schema name that
// tenantSchemaIdentifier builds from a validated tenant id. Request text never becomes part of a statement.

// ---------------------------------------------------------------------------------------------------------------
// Outbox

type OutboxColumns = {
  id: string; aggregate_id: string; subject: string; type: string; payload: CloudEvent<unknown>;
  created_at: Date; published_at: Date | null; attempts: number; last_error: string | null; traceparent: string | null;
};

function outboxRowOf(row: OutboxColumns): OutboxRow {
  return {
    id: row.id, aggregateId: row.aggregate_id, subject: row.subject, type: row.type, payload: row.payload,
    createdAt: row.created_at, publishedAt: row.published_at, attempts: row.attempts, lastError: row.last_error,
    traceparent: row.traceparent,
  };
}

function outboxOver(db: Db): OutboxRepository {
  return {
    async add(message) {
      await db.query("INSERT INTO shared.outbox (id, aggregate_id, subject, type, payload, created_at, traceparent) VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7)", [
        message.id, message.aggregateId, message.subject, message.type, JSON.stringify(message.payload), message.createdAt, currentTraceparent(),
      ]);
    },
    async oldestWaiting() {
      const oldest = await db.query<{ created_at: Date }>("SELECT created_at FROM shared.outbox WHERE published_at IS NULL ORDER BY created_at LIMIT 1");
      return oldest.rows[0]?.created_at ?? null;
    },
    async claimBatch(max) {
      // No row lock: the caller holds the relay lock (withRelayLock), and a row that is published twice is dropped
      // downstream by its event id.
      const unsent = await db.query<OutboxColumns>(
        "SELECT * FROM shared.outbox WHERE published_at IS NULL ORDER BY created_at, id LIMIT $1",
        [max],
      );
      return unsent.rows.map(outboxRowOf);
    },
    async markPublished(id, when) {
      await db.query("UPDATE shared.outbox SET published_at = $2 WHERE id = $1", [id, when]);
    },
    async markFailed(id, reason) {
      await db.query("UPDATE shared.outbox SET attempts = attempts + 1, last_error = $2 WHERE id = $1", [id, clip(reason)]);
    },
    async purgePublished(cutoff) {
      return affected(await db.query("DELETE FROM shared.outbox WHERE published_at < $1", [cutoff]));
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Inbox

function inboxOver(db: Db): InboxRepository {
  return {
    async record(item) {
      const written = await db.query(
        "INSERT INTO shared.inbox (consumer, event_id, event_type, processed_at) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING",
        [item.consumer, item.eventId, item.eventType, item.processedAt],
      );
      return affected(written) === 1;
    },
    async purge(cutoff) {
      return affected(await db.query("DELETE FROM shared.inbox WHERE processed_at < $1", [cutoff]));
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Tenant registry

/** `provision` creates a schema and takes a transaction-bound lock, so it only works on a connection inside a transaction. */
function registryOver(db: Db, withinTransaction: boolean, logger: Logger): TenantRegistry {
  const registry: TenantRegistry = {
    async provision(tenantId, now, name = null) {
      if (!withinTransaction) throw new Error("A tenant is provisioned inside a transaction only");
      await provisionTenantSchema(db, tenantId, now, logger);
      // Apart from the registration, which may be older: a suspension registers a tenant before its name is known.
      if (name !== null) await db.query("UPDATE shared.tenant_registry SET name = $2 WHERE tenant_id = $1", [tenantId.toLowerCase(), name]);
    },
    async isRegistered(id) {
      if (!isTenantId(id)) return false;
      const found = await db.query("SELECT 1 FROM shared.tenant_registry WHERE tenant_id = $1", [id.toLowerCase()]);
      return affected(found) > 0;
    },
    async listIds() {
      const found = await db.query<{ tenant_id: string }>("SELECT tenant_id FROM shared.tenant_registry ORDER BY tenant_id");
      return found.rows.map((row) => row.tenant_id);
    },
    async applyStatus(tenantId, status, statusVersion) {
      const changed = await db.query(
        "UPDATE shared.tenant_registry SET status = $2, status_version = $3 WHERE tenant_id = $1 AND status_version < $3",
        [tenantId.toLowerCase(), status, statusVersion],
      );
      if (affected(changed) === 1) return true;
      // Nothing matched: an older version, or a tenant that is not registered, which the caller rules out.
      if (!(await registry.isRegistered(tenantId))) throw new Error(`The tenant ${tenantId} is not registered`);
      return false;
    },
    async isSuspended(id) {
      if (!isTenantId(id)) return false;
      const found = await db.query<{ status: string }>("SELECT status FROM shared.tenant_registry WHERE tenant_id = $1", [id.toLowerCase()]);
      return found.rows[0]?.status === "suspended";
    },
    async displayNameOf(id) {
      if (!isTenantId(id)) return null;
      const found = await db.query<{ name: string | null }>("SELECT name FROM shared.tenant_registry WHERE tenant_id = $1", [id.toLowerCase()]);
      return found.rows[0]?.name ?? null;
    },
    async nameIfUnnamed(tenantId, name) {
      return affected(await db.query("UPDATE shared.tenant_registry SET name = $2 WHERE tenant_id = $1 AND name IS NULL", [tenantId.toLowerCase(), name])) === 1;
    },
  };
  return registry;
}

// ---------------------------------------------------------------------------------------------------------------
// Pending openings

type PendingColumns = {
  tenant_id: string; market_id: string; correlation_id: string; causation_id: string; attempts: number;
  next_attempt_at: Date; lease_until: Date | null; last_error: string | null; created_at: Date;
};

const PENDING_COLUMNS = "tenant_id, market_id, correlation_id, causation_id, attempts, next_attempt_at, lease_until, last_error, created_at";

const pendingOpeningOf = (row: PendingColumns): PendingOpening => ({
  tenantId: row.tenant_id, marketId: row.market_id, correlationId: row.correlation_id, causationId: row.causation_id,
  attempts: row.attempts, nextAttemptAt: row.next_attempt_at, leaseUntil: row.lease_until, lastError: row.last_error,
  createdAt: row.created_at,
});

function pendingOpeningsOver(db: Db): PendingOpeningRepository {
  return {
    async add(row) {
      // A plain INSERT: a market has at most one row while it is opening, and a second one is a bug that should fail.
      await db.query(
        `INSERT INTO shared.pending_openings (tenant_id, market_id, correlation_id, causation_id, next_attempt_at, lease_until, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $5, $5)`,
        [row.tenantId, row.marketId, row.correlationId, row.causationId, row.now, row.leaseUntil],
      );
    },
    async remove(tenantId, marketId) {
      await db.query("DELETE FROM shared.pending_openings WHERE tenant_id = $1 AND market_id = $2", [tenantId, marketId]);
    },
    async reschedule(tenantId, marketId, retryAt, reason) {
      // The port has no clock; updated_at takes the database's time, which is only informative.
      await db.query(
        `UPDATE shared.pending_openings
            SET attempts = attempts + 1, next_attempt_at = $3, lease_until = NULL, last_error = $4, updated_at = now()
          WHERE tenant_id = $1 AND market_id = $2`,
        [tenantId, marketId, retryAt, clip(reason)],
      );
    },
    async claim(max, until, at) {
      // Select and lease in one statement. SKIP LOCKED passes rows another claim is working on right now, and a row
      // leased and committed in between fails the WHERE again when it is re-read under its lock, so no row goes to
      // two workers. The due time stays, because it orders the claims.
      const claimed = await db.query<PendingColumns>(
        `UPDATE shared.pending_openings SET lease_until = $2, updated_at = $3
          WHERE (tenant_id, market_id) IN (
                  SELECT tenant_id, market_id FROM shared.pending_openings
                   WHERE next_attempt_at <= $3 AND (lease_until IS NULL OR lease_until <= $3)
                   ORDER BY next_attempt_at, tenant_id, market_id
                   LIMIT $1
                   FOR UPDATE SKIP LOCKED)
        RETURNING ${PENDING_COLUMNS}`,
        [max, until, at],
      );
      // RETURNING has no order of its own.
      return claimed.rows.map(pendingOpeningOf).sort((a, b) => a.nextAttemptAt.getTime() - b.nextAttemptAt.getTime());
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Markets

type MarketColumns = {
  id: string; tenant_id: string; question: string; description: string; close_time: Date;
  /** pg returns numeric as text. */
  starting_price: string;
  funding_amount: number; status: MarketStatus; outcome: Outcome | null; version: number; created_by: string;
  created_at: Date; updated_at: Date; opened_at: Date | null; closed_at: Date | null; closed_by: string | null;
  resolved_at: Date | null; resolved_by: string | null; sharing_who: string; sharing_link_types: string[];
};

/** Every column of the table in insert order; `valuesOf` below lists the values in the same order. */
const MARKET_COLUMNS = [
  "id", "tenant_id", "question", "description", "close_time", "starting_price", "funding_amount", "status", "outcome",
  "version", "created_by", "created_at", "updated_at", "opened_at", "closed_at", "closed_by", "resolved_at", "resolved_by",
  "sharing_who", "sharing_link_types",
] as const;

const SELECT_LIST = MARKET_COLUMNS.join(", ");
const PLACEHOLDERS = MARKET_COLUMNS.map((_, index) => `$${index + 1}`).join(", ");

const valuesOf = (m: Market): unknown[] => [
  m.id, m.tenantId, m.question, m.description, m.closeTime, m.startingPrice, m.fundingAmount, m.status, m.outcome,
  m.version, m.createdBy, m.createdAt, m.updatedAt, m.openedAt, m.closedAt, m.closedBy, m.resolvedAt, m.resolvedBy,
  m.sharing.whoMayShare, m.sharing.linkTypes,
];

const marketOf = (row: MarketColumns): Market => ({
  id: row.id, tenantId: row.tenant_id, question: row.question, description: row.description, closeTime: row.close_time,
  startingPrice: Number(row.starting_price), fundingAmount: row.funding_amount, status: row.status, outcome: row.outcome,
  version: row.version, createdBy: row.created_by, createdAt: row.created_at, updatedAt: row.updated_at,
  openedAt: row.opened_at, closedAt: row.closed_at, closedBy: row.closed_by, resolvedAt: row.resolved_at, resolvedBy: row.resolved_by,
  sharing: parseSharing({ whoMayShare: row.sharing_who, linkTypes: row.sharing_link_types }),
});

/** The lowest UUIDv7 of the millisecond after `moment`: ids are made with the row, so the primary key also orders by age. */
function firstIdAfter(moment: Date): string {
  const time = (moment.getTime() + 1).toString(16).padStart(12, "0");
  return `${time.slice(0, 8)}-${time.slice(8)}-0000-0000-000000000000`;
}

function marketsOver({ db, withinTransaction }: Ground, tenantId: string): MarketRepository {
  const table = `${tenantSchemaIdentifier(tenantId)}.markets`;
  return {
    async insert(market) {
      await db.query(`INSERT INTO ${table} (${SELECT_LIST}) VALUES (${PLACEHOLDERS})`, valuesOf(market));
    },
    async roomAfter(max, now) {
      if (!withinTransaction) throw new Error("New markets are counted inside a transaction only");
      // A statement of its own: the count below sees what was committed while this one waited.
      await db.query("SELECT pg_advisory_xact_lock($1, hashtext($2))", [NEW_MARKET_LOCK_CLASS, tenantId]);
      const found = await db.query<{ created_at: Date }>(`SELECT created_at FROM ${table} WHERE id >= $1 ORDER BY id DESC LIMIT 1 OFFSET $2`, [
        firstIdAfter(new Date(now.getTime() - DAY_MS)),
        max - 1,
      ]);
      const leaving = found.rows[0];
      return leaving === undefined ? null : new Date(leaving.created_at.getTime() + DAY_MS);
    },
    async findById(id, options) {
      // Something that is no UUID is no id; asking would only make the driver raise a type error.
      if (!UUID.test(id)) return null;
      const lock = options?.lock === true ? " FOR UPDATE" : "";
      const found = await db.query<MarketColumns>(`SELECT ${SELECT_LIST} FROM ${table} WHERE id = $1${lock}`, [id]);
      const row = found.rows[0];
      return row === undefined ? null : marketOf(row);
    },
    async list({ statuses, limit, beforeId }) {
      if (beforeId !== null && !UUID.test(beforeId)) return [];
      const found = await db.query<MarketColumns>(
        `SELECT ${SELECT_LIST} FROM ${table} WHERE status = ANY($1::text[]) AND ($3::uuid IS NULL OR id < $3::uuid) ORDER BY id DESC LIMIT $2`,
        [[...statuses], limit, beforeId],
      );
      return found.rows.map(marketOf);
    },
    async update(market, expected) {
      // Compare and swap on status and version: of two writers that read the same row, one matches.
      const written = await db.query(
        `UPDATE ${table}
            SET status = $4, outcome = $5, version = $6, updated_at = $7,
                opened_at = $8, closed_at = $9, closed_by = $10, resolved_at = $11, resolved_by = $12
          WHERE id = $1 AND status = $2 AND version = $3`,
        [
          market.id, expected.status, expected.version,
          market.status, market.outcome, market.version, market.updatedAt,
          market.openedAt, market.closedAt, market.closedBy, market.resolvedAt, market.resolvedBy,
        ],
      );
      return affected(written) === 1;
    },
    // Both read the front of markets_open_close_time_idx, which holds the open markets only.
    async hasDue(now) {
      return affected(await db.query(`SELECT 1 FROM ${table} WHERE status = 'open' AND close_time <= $1 LIMIT 1`, [now])) > 0;
    },
    async claimDue(now, skip) {
      // SKIP LOCKED: an instance passes over the market another one is closing, and takes the next.
      const found = await db.query<MarketColumns>(
        `SELECT ${SELECT_LIST} FROM ${table}
          WHERE status = 'open' AND close_time <= $1 AND id <> ALL($2::uuid[])
          ORDER BY close_time, id
          LIMIT 1
          FOR UPDATE SKIP LOCKED`,
        [now, [...skip]],
      );
      const row = found.rows[0];
      return row === undefined ? null : marketOf(row);
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Share links

type ShareLinkColumns = {
  id: string; tenant_id: string; market_id: string; token_hash: string; type: LinkType; emails: string[]; created_by: string;
  created_at: Date; expires_at: Date | null; revoked_at: Date | null;
};

const SHARE_LINK_COLUMNS = "id, tenant_id, market_id, token_hash, type, emails, created_by, created_at, expires_at, revoked_at";

const shareLinkOf = (row: ShareLinkColumns): ShareLink => ({
  id: row.id, tenantId: row.tenant_id, marketId: row.market_id, tokenHash: row.token_hash, type: row.type, emails: row.emails,
  createdBy: row.created_by, createdAt: row.created_at, expiresAt: row.expires_at, revokedAt: row.revoked_at,
});

/**
 * What a statement is about: the links of a tenant, the one link of a token, the links that ended before a moment, or
 * those that one person made. One table holds the links of all tenants, so PostgreSQL holds a statement to its scope,
 * whatever its conditions say (migrations/shared/005_share_link_policies.sql and 008_share_links_of_a_person.sql).
 * Without a scope it finds nothing.
 */
type LinkScope = { tenantId: string } | { tokenHash: string } | { endedBefore: Date } | { madeBy: string };

/** Sets the scope from the four values at $first. They last until the end of the transaction. */
const enterScope = (first: number): string =>
  `set_config('app.tenant_id', $${first}, true), set_config('app.share_token_hash', $${first + 1}, true), set_config('app.links_ended_before', $${first + 2}, true), set_config('app.share_links_made_by', $${first + 3}, true)`;

/** Always all four, so that nothing stays of a scope that the same transaction was in before. */
const valuesOfScope = (scope: LinkScope): string[] => [
  "tenantId" in scope ? scope.tenantId : "",
  "tokenHash" in scope ? scope.tokenHash : "",
  "endedBefore" in scope ? scope.endedBefore.toISOString() : "",
  "madeBy" in scope ? scope.madeBy : "",
];

/** The only way to the table: no statement on it goes out without a scope. */
type LinkTable = {
  /** The links that match, newest first, without the first `skip`. `condition` is what follows WHERE, a LIMIT included. */
  read(scope: LinkScope, condition: string, values: unknown[], skip?: number): Promise<ShareLink[]>;
  /** Runs an INSERT, UPDATE or DELETE and returns how many rows it changed. */
  write(scope: LinkScope, statement: string, values: unknown[]): Promise<number>;
};

/** Runs `work` in the open transaction, or in one of its own when there is none. */
type Atomically = <T>(work: (db: Db) => Promise<T>) => Promise<T>;

function linkTableOver(db: Db, atomically: Atomically): LinkTable {
  return {
    async read(scope, condition, values, skip = 0) {
      // Scope and rows in one statement, so opening a link takes no more round trips than without the policies. That is
      // only right if the scope is set before the first row is checked, and SQL promises no order: with set_config simply
      // next to the table, PostgreSQL reads the table first and finds nothing. A LATERAL subquery that uses a column of
      // the other side cannot run before it has that row, and OFFSET keeps the planner from merging the two.
      const found = await db.query<ShareLinkColumns>(
        `WITH scope AS MATERIALIZED (SELECT concat(${enterScope(values.length + 2)}) IS NOT NULL AS entered)
         SELECT link.* FROM scope CROSS JOIN LATERAL (
                  SELECT ${SHARE_LINK_COLUMNS} FROM shared.share_links WHERE scope.entered AND ${condition} OFFSET $${values.length + 1}
                ) AS link
          ORDER BY link.id DESC`,
        [...values, skip, ...valuesOfScope(scope)],
      );
      return found.rows.map(shareLinkOf);
    },
    write: (scope, statement, values) =>
      // Two statements: the policy of an UPDATE or DELETE may be checked before anything else in the same one.
      atomically(async (connection) => {
        await connection.query(`SELECT ${enterScope(1)}`, valuesOfScope(scope));
        return affected(await connection.query(statement, values));
      }),
  };
}

/** Works across tenants, so it finds by the token's hash and by nothing else, and the purge tells a number only. */
function shareLinkIndexOver(links: LinkTable): ShareLinkIndex {
  return {
    async findByTokenHash(tokenHash) {
      const [link] = await links.read({ tokenHash }, "token_hash = $1", [tokenHash]);
      return link ?? null;
    },
    purgeEnded(olderThan) {
      // LEAST skips nulls, so a link that is neither revoked nor expiring compares as null and stays. The same expression
      // is in share_links_ended_idx. The condition stays beside the policy, which does not hold a superuser: without it
      // the purge of a local run would delete every link.
      return links.write({ endedBefore: olderThan }, "DELETE FROM shared.share_links WHERE LEAST(revoked_at, expires_at) < $1", [olderThan]);
    },
  };
}

/** Every statement here but the count of a day names the tenant, always as $1, and is in the scope of that tenant besides. */
function shareLinksOver({ db, withinTransaction, atomically }: Ground, tenantId: string): ShareLinkRepository {
  const links = linkTableOver(db, atomically);
  return {
    async insert(link) {
      if (link.tenantId !== tenantId) throw new Error(`The share link belongs to tenant ${link.tenantId}, not to ${tenantId}`);
      await links.write(
        { tenantId },
        `INSERT INTO shared.share_links (tenant_id, id, market_id, token_hash, type, emails, created_by, created_at, expires_at, revoked_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [tenantId, link.id, link.marketId, link.tokenHash, link.type, link.emails, link.createdBy, link.createdAt, link.expiresAt, link.revokedAt],
      );
    },
    async exceededLimit({ marketId, createdBy, createdAt }, limits) {
      if (!withinTransaction) throw new Error("Share links are counted inside a transaction only");
      // A statement of its own: the counts below see what was committed while this one waited.
      await db.query("SELECT pg_advisory_xact_lock($1, hashtext($2))", [SHARE_LINK_LOCK_CLASS, createdBy]);
      const active = await links.read(
        { tenantId },
        `tenant_id = $1 AND market_id = $2 AND created_by = $3 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > $4) LIMIT $5`,
        [tenantId, marketId, createdBy, createdAt, limits.active],
      );
      if (active.length >= limits.active) return { limit: "active" };
      // Ended links stay for 30 days (LINK_KEPT_AFTER_END_MS), so all of the last day are still there.
      // Of all tenants, or a second organization would double the limit.
      const [leaving] = await links.read(
        { madeBy: createdBy },
        "created_by = $1 AND created_at > $2 ORDER BY created_at DESC LIMIT 1",
        [createdBy, new Date(createdAt.getTime() - DAY_MS)],
        limits.lastDay - 1,
      );
      return leaving === undefined ? null : { limit: "lastDay", roomAt: new Date(leaving.createdAt.getTime() + DAY_MS) };
    },
    async findById(id) {
      if (!UUID.test(id)) return null;
      const [link] = await links.read({ tenantId }, "tenant_id = $1 AND id = $2", [tenantId, id]);
      return link ?? null;
    },
    list({ marketId, createdBy, limit, beforeId }) {
      return links.read(
        { tenantId },
        `tenant_id = $1 AND market_id = $2 AND ($3::text IS NULL OR created_by = $3::text) AND ($4::uuid IS NULL OR id < $4::uuid)
          ORDER BY id DESC LIMIT $5`,
        [tenantId, marketId, createdBy, beforeId, limit],
      );
    },
    async revoke(id, at) {
      const revoked = await links.write({ tenantId }, "UPDATE shared.share_links SET revoked_at = $3 WHERE tenant_id = $1 AND id = $2 AND revoked_at IS NULL", [tenantId, id, at]);
      return revoked === 1;
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The store

/** What the repositories run on: the pool, or the connection of an open transaction. */
type Ground = { db: Db; withinTransaction: boolean; atomically: Atomically };

const onTransaction = (connection: Db): Ground => ({ db: connection, withinTransaction: true, atomically: (work) => work(connection) });

function sharedOver({ db, withinTransaction, atomically }: Ground, logger: Logger): SharedRepositories {
  return {
    outbox: outboxOver(db),
    inbox: inboxOver(db),
    tenants: registryOver(db, withinTransaction, logger),
    pendingOpenings: pendingOpeningsOver(db),
    shareLinkIndex: shareLinkIndexOver(linkTableOver(db, atomically)),
  };
}

function tenantOver(ground: Ground, tenantId: string, logger: Logger): TenantRepositories {
  return { ...sharedOver(ground, logger), markets: marketsOver(ground, tenantId), shareLinks: shareLinksOver(ground, tenantId) };
}

export class PostgresStore implements Store {
  readonly repositories: SharedRepositories;
  /**
   * Tenants whose schema this process has brought up to date, by the check that is running or has finished. An old
   * Pod may provision a tenant during a rollout and leave its schema behind this version's files.
   */
  private readonly checked = new Map<string, Promise<void>>();
  private readonly onPool: Ground;

  constructor(
    private readonly pool: pg.Pool,
    private readonly logger: Logger = quiet,
    private readonly folders: MigrationFolders = MIGRATIONS_DIRS,
  ) {
    this.onPool = { db: pool, withinTransaction: false, atomically: (work) => this.withTransaction(work) };
    this.repositories = sharedOver(this.onPool, logger);
  }

  transaction<T>(work: (repositories: SharedRepositories) => Promise<T>): Promise<T> {
    return this.withTransaction((connection) => work(sharedOver(onTransaction(connection), this.logger)));
  }

  async forTenant(tenantId: string): Promise<TenantStore | null> {
    if (!isTenantId(tenantId)) return null;
    const id = tenantId.toLowerCase();
    // Asked every time, because an operator can remove an organization while the service runs. If it is set up again
    // later, its schema is a new one. A schema can also be lost, and come back from a backup with fewer files.
    const schema = await findTenantSchema(this.pool, id, this.logger);
    if (schema !== "there") this.checked.delete(id);
    if (schema === "unregistered") return null;
    // Not null: that would say the tenant's markets do not exist, and end their openings.
    if (schema === "gone") throw new TenantNotReady();
    await this.migrateOnFirstUse(id);
    return {
      tenantId: id,
      repositories: tenantOver(this.onPool, id, this.logger),
      transaction: (work) => this.withTransaction((connection) => work(tenantOver(onTransaction(connection), id, this.logger))),
    };
  }

  private migrateOnFirstUse(id: string): Promise<void> {
    let check = this.checked.get(id);
    if (check === undefined) {
      check = migrateTenantSchema(this.pool, id, this.logger, this.folders).then(
        () => undefined,
        (error: unknown) => {
          // A failed check is repeated by the next call.
          this.checked.delete(id);
          if (!(error instanceof MigrationLockTimeout)) throw error;
          this.logger.warn({ err: error, tenantId: id }, "A tenant's schema could not be brought up to date yet");
          throw new TenantNotReady();
        },
      );
      this.checked.set(id, check);
    }
    return check;
  }

  async withRelayLock<T>(work: (outbox: OutboxRepository) => Promise<T>): Promise<T | null> {
    return withClient(this.pool, async (client, discard) => {
      const lock = await client.query<{ got: boolean }>("SELECT pg_try_advisory_lock($1) AS got", [OUTBOX_RELAY_LOCK_KEY]);
      if (lock.rows[0]?.got !== true) return null;
      return whileLocked(
        () => work(outboxOver(client)),
        () => client.query("SELECT pg_advisory_unlock($1)", [OUTBOX_RELAY_LOCK_KEY]),
        discard,
      );
    });
  }

  async ping(): Promise<void> {
    await this.pool.query("SELECT 1");
  }

  /** BEGIN, the work and COMMIT on one connection; any throw rolls back. */
  private withTransaction<T>(work: (connection: pg.PoolClient) => Promise<T>): Promise<T> {
    return withClient(this.pool, async (connection, discard) => {
      try {
        await connection.query("BEGIN");
        const result = await work(connection);
        await connection.query("COMMIT");
        return result;
      } catch (error) {
        // If the rollback fails too, the connection is gone or in an unknown state. A silent server would let it wait as
        // long again; closing the connection rolls back as well.
        if (!connectionSilent(error)) await connection.query("ROLLBACK").catch(discard);
        throw error;
      }
    });
  }
}

/**
 * The connection pool. A server that drops an idle connection makes the pool emit "error", which would end the
 * process if nobody listened; here it is logged and the pool connects again when it is next needed.
 *
 * A connection that cannot be had within 3 s fails the request instead of queueing it forever, and so does a statement
 * after `statementTimeoutMs`, waits for a lock included. The server ends it, and pg itself a second later when the server
 * says nothing at all (it hangs, or the network to it is gone). A transaction nobody goes on with ends too. So nothing
 * holds one of the few connections for good.
 */
export function createPool(connectionString: string, max: number, logger: Logger = quiet, statementTimeoutMs = 5000): pg.Pool {
  return logging(
    new pg.Pool({
      connectionString,
      max,
      connectionTimeoutMillis: 3000,
      idleTimeoutMillis: 30_000,
      statement_timeout: statementTimeoutMs,
      query_timeout: statementTimeoutMs + 1000,
      idle_in_transaction_session_timeout: Math.max(10_000, 2 * statementTimeoutMs),
    }),
    logger,
  );
}

/** One connection without those limits, for the start: a migration, or the wait for another instance's, may take longer. */
export function createMigrationPool(connectionString: string, logger: Logger = quiet): pg.Pool {
  return logging(new pg.Pool({ connectionString, max: 1, connectionTimeoutMillis: 3000 }), logger);
}

/**
 * An "error" event of a connection that nobody listens to ends the process. The pool stops listening when it hands a
 * connection out, a moment before the borrower begins, and its own query() listens to one event only. So each connection
 * gets a listener for good; the statement under way fails all the same, which is where the error is handled.
 */
function logging(pool: pg.Pool, logger: Logger): pg.Pool {
  pool.on("connect", (client) => client.on("error", () => undefined));
  pool.on("error", (error) => logger.warn({ err: error }, "An idle database connection failed"));
  return pool;
}
