import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import type pg from "pg";
import { tenantSchemaName } from "../../domain/tenant.js";
import type { Logger } from "../../usecases/ports.js";
import { whileLocked, withClient } from "./connection.js";
import { connectionSilent } from "./unavailable.js";

/**
 * Advisory lock of everything that changes the schemas: the startup migration holds it for its whole run, and the
 * transaction that provisions a tenant holds it until it ends. The key space is shared by the whole database; the
 * outbox relay's claim uses the next number.
 */
export const MIGRATION_LOCK_KEY = 727_001;

/**
 * How long a script waits for a lock. While an ALTER TABLE waits for one, every later statement on that table queues
 * behind it, those of the version that still serves included.
 */
export const MIGRATION_LOCK_TIMEOUT_MS = 2000;

/**
 * The limit of one statement while a single tenant is provisioned or brought up to date, the wait for the migration lock
 * included: an instance that starts holds the lock while it goes through every tenant. Longer than the pool's, and under
 * the 30 s after which the broker delivers a TenantCreated event a second time.
 */
export const TENANT_STATEMENT_TIMEOUT_MS = 20_000;

/** PostgreSQL's lock_not_available, which a lock_timeout raises. */
const LOCK_NOT_AVAILABLE = "55P03";

/** A script gave up waiting for a table; the same run can succeed a moment later. */
export class MigrationLockTimeout extends Error {}

const SCRIPT_NAME = /^\d{3,}_[a-z0-9_]+\.sql$/;

export type MigrationFolders = {
  /** Scripts for the schema `shared`; they qualify their tables as shared.<table>. */
  shared: URL;
  /** Scripts for a tenant schema. That schema is the whole search path while they run, so they qualify nothing. */
  tenant: URL;
};

/** Next to src/ in a checkout and next to dist/ in the image. */
export const MIGRATIONS_DIRS: MigrationFolders = {
  shared: new URL("../../../migrations/shared/", import.meta.url),
  tenant: new URL("../../../migrations/tenant/", import.meta.url),
};

/** Whatever can run a query: a pool, or a connection that may already be inside a transaction. */
type Db = Pick<pg.PoolClient, "query">;

type Script = { version: string; sql: string; checksum: string };

export type MigrationReport = {
  /** Scripts that this run applied to `shared`. */
  shared: string[];
  /** Scripts that this run applied, by tenant schema; schemas that were up to date are left out. */
  tenants: Record<string, string[]>;
};

const quoted = (name: string): string => `"${name.replaceAll('"', '""')}"`;

const checksumOf = (sql: string): string => createHash("sha256").update(sql).digest("hex");

/** File names ordered by the number before the first underscore, so `1000_x.sql` follows `999_x.sql`. */
export function migrationOrder(names: readonly string[]): string[] {
  const numberOf = (name: string): bigint => BigInt(name.slice(0, name.indexOf("_")));
  return [...names].sort((a, b) => {
    const first = numberOf(a);
    const second = numberOf(b);
    if (first !== second) return first < second ? -1 : 1;
    return a < b ? -1 : a > b ? 1 : 0;
  });
}

/** The scripts of a folder, ordered by their number. */
export async function readMigrationFiles(folder: URL): Promise<Script[]> {
  const names = migrationOrder((await readdir(folder)).filter((name) => SCRIPT_NAME.test(name)));
  const scripts: Script[] = [];
  for (const name of names) {
    const sql = await readFile(new URL(name, folder), "utf8");
    scripts.push({ version: name, sql, checksum: checksumOf(sql) });
  }
  return scripts;
}

/**
 * Runs `body` with `path` as the search path, then puts the old path back. Both settings are local to the open
 * transaction. The old path is restored on success only: after a failure the transaction is dead anyway.
 */
async function underSearchPath<T>(db: Db, path: string, body: () => Promise<T>): Promise<T> {
  const before = (await db.query<{ path: string }>("SELECT current_setting('search_path') AS path")).rows[0]?.path ?? "";
  await db.query("SELECT set_config('search_path', $1, true)", [path]);
  const result = await body();
  await db.query("SELECT set_config('search_path', $1, true)", [before]);
  return result;
}

/** The schema to migrate, and whether it is made when it is not there. */
type Target = { schema: string; kind: "shared" | "tenant"; create: boolean };

/**
 * Brings one schema up to date: with `create` it makes the schema and its ledger where they are missing, then it runs
 * the scripts the ledger does not list yet, in order. A script whose checksum differs from the recorded one
 * stops everything, because an applied script must never be edited: the change belongs in a new file. Needs an open
 * transaction, which the caller ends and in which the lock timeout stays from the first script on. Returns the versions
 * applied.
 */
async function migrateSchema(db: Db, { schema, kind, create }: Target, scripts: readonly Script[], logger: Logger): Promise<string[]> {
  const ledger = `${quoted(schema)}.schema_migrations`;
  if (create) {
    await db.query(`CREATE SCHEMA IF NOT EXISTS ${quoted(schema)}`);
    await db.query(
      `CREATE TABLE IF NOT EXISTS ${ledger} (
         version    text        PRIMARY KEY,
         checksum   text        NOT NULL,
         applied_at timestamptz NOT NULL DEFAULT now()
       )`,
    );
  }
  const recorded = new Map<string, string>();
  for (const row of (await db.query<{ version: string; checksum: string }>(`SELECT version, checksum FROM ${ledger}`)).rows) {
    recorded.set(row.version, row.checksum);
  }

  const applied: string[] = [];
  for (const script of scripts) {
    const known = recorded.get(script.version);
    if (known === script.checksum) continue;
    if (known !== undefined) throw new Error(`Migration ${script.version} of schema ${schema} was changed after it was applied`);

    // In milliseconds, and only for this transaction: waiting for the migration lock is not limited by it.
    await db.query(`SET LOCAL lock_timeout = ${MIGRATION_LOCK_TIMEOUT_MS}`);
    const run = (): Promise<unknown> => db.query(script.sql);
    try {
      if (kind === "tenant") await underSearchPath(db, quoted(schema), run);
      else await run();
    } catch (error) {
      if ((error as { code?: unknown }).code !== LOCK_NOT_AVAILABLE) throw error;
      throw new MigrationLockTimeout(
        `Migration ${script.version} of schema ${schema} did not get a lock within ${MIGRATION_LOCK_TIMEOUT_MS} ms, because another transaction holds it; nothing of it was kept`,
        { cause: error },
      );
    }
    await db.query(`INSERT INTO ${ledger} (version, checksum) VALUES ($1, $2)`, [script.version, script.checksum]);
    logger.info({ migration: script.version, schema }, "Applied a migration");
    applied.push(script.version);
  }
  return applied;
}

/** Whether the ledger of a registered tenant's schema already lists every script unchanged. Takes no lock. */
async function isUpToDate(db: Db, schema: string, scripts: readonly Script[]): Promise<boolean> {
  const { rows } = await db.query<{ version: string; checksum: string }>(`SELECT version, checksum FROM ${quoted(schema)}.schema_migrations`);
  const recorded = new Map(rows.map(({ version, checksum }) => [version, checksum]));
  return scripts.every(({ version, checksum }) => recorded.get(version) === checksum);
}

/** One schema's migration as a transaction of its own. A connection whose rollback fails is handed to `discard`. */
async function inOwnTransaction<T>(db: Db, discard: (reason: Error) => void, work: () => Promise<T>): Promise<T> {
  await db.query("BEGIN");
  try {
    const result = await work();
    await db.query("COMMIT");
    return result;
  } catch (error) {
    // On a silent server it would only wait as long again; closing the connection rolls back as well.
    if (!connectionSilent(error)) await db.query("ROLLBACK").catch(discard);
    throw error;
  }
}

/**
 * Gives the open transaction the limit TENANT_STATEMENT_TIMEOUT_MS for each statement, and returns the connection to use
 * for them: pg's own limit is the pool's, whatever the session says. pg's types do not know that a query may bring one.
 */
async function withTenantLimit(connection: Db): Promise<Db> {
  await connection.query(`SET LOCAL statement_timeout = ${TENANT_STATEMENT_TIMEOUT_MS}`);
  const query = (text: string, values: unknown[] = []) => {
    const limited = { text, values, query_timeout: TENANT_STATEMENT_TIMEOUT_MS + 1000 };
    return connection.query(limited);
  };
  return { query: query as Db["query"] };
}

/**
 * Says so when the policies of shared.share_links do not hold this role, as with a superuser, a role with BYPASSRLS or
 * a table without FORCE. Nothing would show it otherwise, because every query goes on working.
 */
async function warnWithoutPolicies(db: Db, logger: Logger): Promise<void> {
  const [row] = (await db.query<{ held: boolean | null }>("SELECT row_security_active(to_regclass('shared.share_links')) AS held")).rows;
  if (row?.held === false) {
    logger.warn({ table: "shared.share_links" }, "Row-level security does not hold the database role, so only the queries keep the share links of the tenants apart");
  }
}

/** The schemas each logger has already reported as gone, because the migrations run several times in one process. */
const reportedGone = new WeakMap<Logger, Set<string>>();

/** Asks for a person, once per process and loss: only a backup brings the markets of such a tenant back. */
function reportGone(schema: string, logger: Logger): void {
  const reported = reportedGone.get(logger) ?? new Set<string>();
  reportedGone.set(logger, reported);
  if (reported.has(schema)) return;
  reported.add(schema);
  logger.error({ schema, needsPerson: true }, "The schema of a registered tenant is gone or incomplete; it has to be restored");
}

/** Whether the schema of the row of shared.tenant_registry is there, with the list of its applied scripts. */
const SCHEMA_IS_THERE = "to_regclass(quote_ident(schema_name) || '.schema_migrations') IS NOT NULL";

/**
 * Whether a tenant is registered here, and whether it still has its schema. One that is gone is reported, and one that is
 * back is forgotten, so that a second loss is reported too.
 */
export async function findTenantSchema(db: Db, tenantId: string, logger: Logger): Promise<"unregistered" | "gone" | "there"> {
  const { rows } = await db.query<{ there: boolean }>(`SELECT ${SCHEMA_IS_THERE} AS there FROM shared.tenant_registry WHERE tenant_id = $1`, [tenantId]);
  if (rows[0] === undefined) return "unregistered";
  const schema = tenantSchemaName(tenantId);
  if (!rows[0].there) {
    reportGone(schema, logger);
    return "gone";
  }
  reportedGone.get(logger)?.delete(schema);
  return "there";
}

/**
 * At startup and a few times after it (schema-recheck.ts): migrates `shared`, then every schema listed in
 * shared.tenant_registry, holding the migration lock all the time. Instances that start together take turns, and the
 * ones after the first find nothing left to do. Each schema is one transaction, so a failing script leaves that schema
 * as it was. What fails for one tenant fails the run, but only after all others have had their turn. A registered tenant
 * whose schema is gone is reported and left out: a new, empty schema would hide the loss. An aborted `signal` ends the
 * run after the tenant it is at.
 */
export async function runMigrations(pool: pg.Pool, logger: Logger, folders: MigrationFolders = MIGRATIONS_DIRS, signal?: AbortSignal): Promise<MigrationReport> {
  const sharedScripts = await readMigrationFiles(folders.shared);
  const tenantScripts = await readMigrationFiles(folders.tenant);
  const report: MigrationReport = { shared: [], tenants: {} };
  const failures: unknown[] = [];
  await withClient(pool, async (connection, discard) => {
    await connection.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK_KEY]);
    const migrateAll = async (): Promise<void> => {
      report.shared = await inOwnTransaction(connection, discard, () => migrateSchema(connection, { schema: "shared", kind: "shared", create: true }, sharedScripts, logger));
      const registered = await connection.query<{ schema: string; there: boolean }>(
        `SELECT schema_name AS schema, ${SCHEMA_IS_THERE} AS there FROM shared.tenant_registry ORDER BY schema_name`,
      );
      for (const { schema, there } of registered.rows) {
        if (signal?.aborted) break;
        if (!there) {
          reportGone(schema, logger);
          continue;
        }
        try {
          const done = await inOwnTransaction(connection, discard, () => migrateSchema(connection, { schema, kind: "tenant", create: false }, tenantScripts, logger));
          if (done.length > 0) report.tenants[schema] = done;
        } catch (error) {
          if (connectionSilent(error)) throw error;
          logger.warn({ err: error, schema }, "A tenant's schema could not be migrated");
          failures.push(error);
          // Fails as well when it was not the tenant but the connection.
          await connection.query("SELECT 1");
        }
      }
      if (failures.length > 0) throw failures[0];
      await warnWithoutPolicies(connection, logger);
    };
    await whileLocked(migrateAll, () => connection.query("SELECT pg_advisory_unlock($1)", [MIGRATION_LOCK_KEY]), discard);
  });
  return report;
}

/**
 * Brings the schema of a tenant that is already registered up to date. Takes the migration lock like the other
 * migrations, so it waits for a startup run or a provisioning in progress. Returns the versions applied.
 */
export async function migrateTenantSchema(pool: pg.Pool, tenantId: string, logger: Logger, folders: MigrationFolders = MIGRATIONS_DIRS): Promise<string[]> {
  const schema = tenantSchemaName(tenantId);
  const scripts = await readMigrationFiles(folders.tenant);
  // A waiter for the migration lock keeps a connection, so first uses of many tenants could take the whole pool while
  // another Pod migrates. Only a schema that is behind waits.
  if (await isUpToDate(pool, schema, scripts)) return [];
  return withClient(pool, (connection, discard) =>
    inOwnTransaction(connection, discard, async () => {
      const db = await withTenantLimit(connection);
      await db.query("SELECT pg_advisory_xact_lock($1)", [MIGRATION_LOCK_KEY]);
      return migrateSchema(db, { schema, kind: "tenant", create: false }, scripts, logger);
    }),
  );
}

/**
 * Creates the tenant's schema, brings it to the latest version and registers the tenant; repeating it only applies
 * what is missing. It joins the caller's open transaction, which is how a TenantCreated event stores its inbox entry,
 * the schema and the registration together: the lock lasts until that transaction ends, and a rollback takes the new
 * schema with it. Returns the versions applied.
 */
export async function provisionTenantSchema(
  connection: Db,
  tenantId: string,
  now: Date,
  logger: Logger,
  folders: MigrationFolders = MIGRATIONS_DIRS,
): Promise<string[]> {
  const schema = tenantSchemaName(tenantId);
  const scripts = await readMigrationFiles(folders.tenant);
  const db = await withTenantLimit(connection);
  await db.query("SELECT pg_advisory_xact_lock($1)", [MIGRATION_LOCK_KEY]);
  const applied = await migrateSchema(db, { schema, kind: "tenant", create: true }, scripts, logger);
  await db.query("INSERT INTO shared.tenant_registry (tenant_id, schema_name, created_at) VALUES ($1, $2, $3) ON CONFLICT (tenant_id) DO NOTHING", [
    tenantId.toLowerCase(),
    schema,
    now,
  ]);
  return applied;
}
