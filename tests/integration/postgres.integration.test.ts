import { createHash, randomUUID } from "node:crypto";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { PostgreSqlContainer } from "@testcontainers/postgresql";
import type { StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import pg from "pg";
import { v7 as uuidv7 } from "uuid";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { AutoCloseWorker } from "../../src/adapters/auto-close/worker.js";
import { FakeFundingClient } from "../../src/adapters/memory/fake-funding-client.js";
import { MemoryEventPublisher } from "../../src/adapters/memory/memory-publisher.js";
import { OpeningRetryWorker } from "../../src/adapters/opening-retry/worker.js";
import { OutboxRelay } from "../../src/adapters/outbox/relay.js";
import { MIGRATIONS_DIRS, provisionTenantSchema, runMigrations } from "../../src/adapters/postgres/migrate.js";
import type { MigrationFolders } from "../../src/adapters/postgres/migrate.js";
import { OUTBOX_RELAY_LOCK_KEY, PostgresStore, createPool } from "../../src/adapters/postgres/postgres-store.js";
import { randomIds, randomShareTokens } from "../../src/adapters/system.js";
import { DomainError } from "../../src/domain/errors.js";
import { newMarket } from "../../src/domain/market.js";
import type { Market, MarketRules } from "../../src/domain/market.js";
import { hashShareToken } from "../../src/domain/share-link.js";
import type { ShareLink } from "../../src/domain/share-link.js";
import { TENANT_CREATED_TYPE, tenantSchemaName } from "../../src/domain/tenant.js";
import { AdmitShareLink } from "../../src/usecases/admit-share-link.js";
import { CloseDueMarkets } from "../../src/usecases/close-due-markets.js";
import { ChangeTenantStatus } from "../../src/usecases/change-tenant-status.js";
import { CreateMarket } from "../../src/usecases/create-market.js";
import { CreateShareLink } from "../../src/usecases/create-share-link.js";
import { TenantNotReady } from "../../src/usecases/errors.js";
import { FinishOpening } from "../../src/usecases/finish-opening.js";
import { ListMarkets } from "../../src/usecases/list-markets.js";
import { ListShareLinks } from "../../src/usecases/list-share-links.js";
import { LookupSharedMarket } from "../../src/usecases/lookup-shared-market.js";
import { OpenMarket } from "../../src/usecases/open-market.js";
import type { EventPublisher, Store } from "../../src/usecases/ports.js";
import { ProvisionTenant } from "../../src/usecases/provision-tenant.js";
import { RetryOpening } from "../../src/usecases/retry-opening.js";
import { RevokeShareLink } from "../../src/usecases/revoke-share-link.js";
import { RecordingLogger, TestClock, actor } from "../support/fakes.js";
import { failingOutboxFor } from "../usecases/core.js";

// Needs a running Docker daemon: `npm run test:integration`. Not part of `npm test`.

const logger = new RecordingLogger();
const now = new Date("2026-11-01T10:00:00.000Z");
const RULES: MarketRules = { fundingMin: 100, fundingMax: 100_000, minLeadMs: 60_000 };
const LIMITS = { current: () => RULES, dailyLimits: () => ({ markets: 50, shareLinks: 50 }) };
const DAY_MS = 86_400_000;

const T1 = "00000000-0000-7000-8000-000000000001";
const T2 = "00000000-0000-7000-8000-000000000002";
const T3 = "00000000-0000-7000-8000-000000000003";
const T4 = "00000000-0000-7000-8000-000000000004";
const marketId = (n: number): string => `00000000-0000-7000-8000-${String(n).padStart(12, "0")}`;

/** The files of migrations/shared and migrations/tenant. */
const SHARED_FILES = ["001_init.sql", "002_tenant_status.sql", "003_share_links.sql", "004_tenant_names.sql", "005_share_link_policies.sql", "006_outbox_traceparent.sql", "007_outbox_published_index.sql", "008_share_links_of_a_person.sql"];
const TENANT_FILES = ["001_init.sql", "002_sharing_policy.sql", "003_auto_close_index.sql", "004_invalid_outcome.sql"];
/** The tenant files as they are, for folderWith. */
const REAL_FILES = Object.fromEntries(TENANT_FILES.map((name) => [name, null]));

let container: StartedPostgreSqlContainer;
/** The service's role as the cluster has it: a plain login that owns the database, so row-level security holds it. */
let pool: pg.Pool;
/** Not held by it: for preparing rows, and for seeing what is really in shared.share_links. */
let superuser: pg.Pool;
let store: PostgresStore;
let scratch: string;
const extraPools: pg.Pool[] = [];

function serviceUri(): URL {
  const uri = new URL(container.getConnectionUri());
  uri.username = "markets";
  uri.password = "local";
  return uri;
}

/** A database of its own on the same server, for tests that must start from nothing or change every schema. */
async function freshDatabase(name: string): Promise<pg.Pool> {
  await superuser.query(`CREATE DATABASE ${name} OWNER markets`);
  const uri = serviceUri();
  uri.pathname = `/${name}`;
  const extra = createPool(uri.toString(), 10, logger);
  extraPools.push(extra);
  return extra;
}

/** A pool whose connections show up as `name` in pg_stat_activity, so a test can find and end them. */
function namedPool(name: string, max: number): pg.Pool {
  const uri = serviceUri();
  uri.searchParams.set("application_name", name);
  const named = createPool(uri.toString(), max, logger);
  extraPools.push(named);
  return named;
}

/** Ends every backend of the pool called `name`, as a restart or a network cut would. */
async function terminateBackends(name: string): Promise<number> {
  const ended = await pool.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = $1", [name]);
  return ended.rowCount ?? 0;
}

/** Copies of the real tenant files plus one that adds a column, in a folder the migrator can read. */
async function folderWith(files: Record<string, string | null>): Promise<URL> {
  const folder = await mkdtemp(join(scratch, "tenant-"));
  for (const [name, text] of Object.entries(files)) {
    if (text === null) await copyFile(fileURLToPath(new URL(name, MIGRATIONS_DIRS.tenant)), join(folder, name));
    else await writeFile(join(folder, name), text);
  }
  return pathToFileURL(`${folder}/`);
}

beforeAll(async () => {
  container = await new PostgreSqlContainer("postgres:18").withDatabase("markets").start();
  superuser = createPool(container.getConnectionUri(), 5, logger);
  await superuser.query("CREATE ROLE markets LOGIN PASSWORD 'local'");
  await superuser.query("ALTER DATABASE markets OWNER TO markets");
  pool = createPool(serviceUri().toString(), 10, logger);
  scratch = await mkdtemp(join(tmpdir(), "markets-migrations-"));
  await runMigrations(pool, logger);
  store = new PostgresStore(pool, logger);
}, 180_000);

afterAll(async () => {
  await Promise.all(extraPools.map((extra) => extra.end()));
  await pool?.end();
  await superuser?.end();
  await container?.stop();
  if (scratch) await rm(scratch, { recursive: true, force: true });
});

/** The plan of a statement on tables too small for an index to pay, as it would be on a large one. */
async function withoutSeqScan(explain: string): Promise<string> {
  const uri = serviceUri();
  uri.searchParams.set("options", "-c enable_seqscan=off");
  const steered = createPool(uri.toString(), 1, logger);
  extraPools.push(steered);
  return (await steered.query<{ "QUERY PLAN": string }>(explain)).rows.map((row) => row["QUERY PLAN"]).join("\n");
}

const column = async (sql: string, params: unknown[] = [], db: pg.Pool = pool): Promise<string[]> =>
  (await db.query<{ v: string }>(sql, params)).rows.map((row) => row.v);

const tablesIn = (schema: string): Promise<string[]> =>
  column("SELECT table_name AS v FROM information_schema.tables WHERE table_schema = $1 ORDER BY 1", [schema]);

const schemaExists = async (name: string): Promise<boolean> => (await column("SELECT schema_name AS v FROM information_schema.schemata WHERE schema_name = $1", [name])).length > 0;

const ledgerOf = (schema: string, db: pg.Pool = pool): Promise<string[]> =>
  db.query<{ version: string }>(`SELECT version FROM "${schema}".schema_migrations ORDER BY version`).then((result) => result.rows.map((row) => row.version));

/** "23514:markets_question_length": the SQLSTATE and the constraint (or column) a statement broke, or "none". */
async function violation(statement: Promise<unknown>): Promise<string> {
  try {
    await statement;
  } catch (error) {
    const { code, constraint, column: columnName } = error as { code?: string; constraint?: string; column?: string };
    return `${code ?? "no code"}:${constraint ?? columnName ?? ""}`;
  }
  return "none";
}

/** Runs `work` on its own connection inside a transaction, the way a TenantCreated handler does. */
async function inTransaction<T>(work: (client: pg.PoolClient) => Promise<T>, db: pg.Pool = pool): Promise<T> {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

const provision = (tenantId: string, folders?: MigrationFolders): Promise<string[]> =>
  inTransaction((client) => provisionTenantSchema(client, tenantId, now, logger, folders));

const register = (tenantId: string): Promise<void> => store.transaction((repositories) => repositories.tenants.provision(tenantId, now));

/** What a creator typed into the form; the same for every market of these tests unless a test patches the result. */
const TERMS = {
  question: "Will the new bridge open before 2027?",
  closeTime: new Date(now.getTime() + 86_400_000).toISOString(),
  startingPrice: 0.4,
  fundingAmount: 500,
};

const marketOf = (tenantId: string, id: string, patch: Partial<Market> = {}): Market => ({
  ...newMarket({ ...TERMS, id, tenantId, createdBy: "admin-1", now }, RULES),
  ...patch,
});

const waitUntil = async (condition: () => boolean): Promise<void> => {
  for (let tries = 0; !condition(); tries += 1) {
    if (tries > 200) throw new Error("the condition did not hold in time");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};

describe("the shared schema", () => {
  it("is created by the first run, which a second run leaves alone", async () => {
    expect(await tablesIn("shared")).toEqual(["inbox", "outbox", "pending_openings", "schema_migrations", "share_links", "tenant_registry"]);
    expect(await ledgerOf("shared")).toEqual(SHARED_FILES);

    expect(await runMigrations(pool, logger)).toEqual({ shared: [], tenants: {} });
  });

  it("records the sha256 of every file it applied", async () => {
    const sums = await Promise.all(
      SHARED_FILES.map(async (name) => createHash("sha256").update(await readFile(new URL(name, MIGRATIONS_DIRS.shared), "utf8")).digest("hex")),
    );
    expect(await column("SELECT checksum AS v FROM shared.schema_migrations ORDER BY version")).toEqual(sums);
  });

  it("guards its tables with constraints", async () => {
    const registry = (id: string, name: string): Promise<unknown> =>
      pool.query("INSERT INTO shared.tenant_registry (tenant_id, schema_name, created_at) VALUES ($1, $2, $3)", [id, name, now]);
    expect(await violation(registry(T4, "tenant_nothex"))).toBe("23514:tenant_registry_schema_format");
    expect(await violation(registry(T4, `tenant_${"0".repeat(32)}`))).toBe("23514:tenant_registry_schema_matches_id");

    const inbox = (consumer: string): Promise<unknown> =>
      pool.query("INSERT INTO shared.inbox (consumer, event_id, event_type, processed_at) VALUES ($1, 'e1', 't', $2)", [consumer, now]);
    expect(await violation(inbox(""))).toBe("23514:inbox_consumer_length");

    const outbox = (): Promise<unknown> =>
      pool.query("INSERT INTO shared.outbox (id, aggregate_id, subject, type, payload, created_at) VALUES ($1, 'a', 's', 't', '{}', $2)", [marketId(900), now]);
    expect(await violation(outbox())).toBe("none");
    expect(await violation(outbox())).toBe("23505:outbox_pkey");

    const opening = (tenantId: string, attempts: number): Promise<unknown> =>
      pool.query(
        `INSERT INTO shared.pending_openings (tenant_id, market_id, correlation_id, causation_id, attempts, next_attempt_at, created_at, updated_at)
         VALUES ($1, $2, 'c', 'r', $3, $4, $4, $4)`,
        [tenantId, marketId(901), attempts, now],
      );
    expect(await violation(opening(T4, 0))).toBe("23503:pending_openings_tenant_id_fkey");
    await register(T4);
    expect(await violation(opening(T4, -1))).toBe("23514:pending_openings_attempts_positive");

    const status = (status: string, version: number): Promise<unknown> =>
      pool.query("UPDATE shared.tenant_registry SET status = $1, status_version = $2 WHERE tenant_id = $3", [status, version, T4]);
    expect(await violation(status("frozen", 1))).toBe("23514:tenant_registry_status_valid");
    expect(await violation(status("suspended", -1))).toBe("23514:tenant_registry_status_version_nonnegative");

    const named = (name: string): Promise<unknown> => pool.query("UPDATE shared.tenant_registry SET name = $1 WHERE tenant_id = $2", [name, T4]);
    expect(await violation(named(""))).toBe("23514:tenant_registry_name_length");
    expect(await violation(named("a".repeat(201)))).toBe("23514:tenant_registry_name_length");
    expect(await violation(named("🎲".repeat(200)))).toBe("none");
  });

  it("gives a tenant that was registered before the status and name columns existed the status active at version 0 and no name", async () => {
    const old = await freshDatabase("beforestatus");
    const first = await mkdtemp(join(scratch, "shared-"));
    await copyFile(fileURLToPath(new URL("001_init.sql", MIGRATIONS_DIRS.shared)), join(first, "001_init.sql"));
    await runMigrations(old, logger, { ...MIGRATIONS_DIRS, shared: pathToFileURL(`${first}/`) });
    await old.query("INSERT INTO shared.tenant_registry (tenant_id, schema_name, created_at) VALUES ($1, $2, $3)", [T4, tenantSchemaName(T4), now]);

    await runMigrations(old, logger);

    const rows = await old.query("SELECT status, status_version, name FROM shared.tenant_registry WHERE tenant_id = $1", [T4]);
    expect(rows.rows).toEqual([{ status: "active", status_version: 0, name: null }]);
  });

  it("does not make the schema of a registered tenant anew when it is gone or incomplete, asks for a person once, and migrates the others", async () => {
    const database = await freshDatabase("gone");
    const log = new RecordingLogger();
    await runMigrations(database, log);
    await new PostgresStore(database, log).transaction(async ({ tenants }) => {
      for (const id of [T1, T2, T3]) await tenants.provision(id, now);
    });
    const [gone, incomplete, whole] = [tenantSchemaName(T1), tenantSchemaName(T2), tenantSchemaName(T3)];
    await database.query(`DROP SCHEMA "${gone}" CASCADE`);
    await database.query(`DROP TABLE "${incomplete}".schema_migrations`);
    const folders = { ...MIGRATIONS_DIRS, tenant: await folderWith({ ...REAL_FILES, "900_add_note.sql": "ALTER TABLE markets ADD COLUMN note text;\n" }) };

    expect((await runMigrations(database, log, folders)).tenants).toEqual({ [whole]: ["900_add_note.sql"] });
    await runMigrations(database, log, folders);

    expect((await database.query("SELECT 1 FROM pg_namespace WHERE nspname = $1", [gone])).rowCount).toBe(0);
    const asking = log.lines.filter((line) => line.fields["needsPerson"] === true);
    expect(asking.map(({ level, fields }) => [level, fields["schema"]])).toEqual([["error", gone], ["error", incomplete]]);
  });

  it("answers not ready while a schema is lost, keeps its opening and closes the others' markets, and goes on once it is back", async () => {
    const database = await freshDatabase("lost");
    const log = new RecordingLogger();
    await runMigrations(database, log);
    const own = new PostgresStore(database, log);
    const [lost, kept] = [tenantSchemaName(T1), tenantSchemaName(T2)];
    for (const [id, n] of [[T1, 9001], [T2, 9002]] as const) {
      await own.transaction(({ tenants }) => tenants.provision(id, now));
      await (await own.forTenant(id))!.repositories.markets.insert(marketOf(id, marketId(n), { status: "open", version: 3, openedAt: now }));
    }
    const opening = marketId(9003);
    await (await own.forTenant(T1))!.repositories.markets.insert(marketOf(T1, opening, { status: "opening", version: 2 }));
    await own.repositories.pendingOpenings.add({ tenantId: T1, marketId: opening, correlationId: "c", causationId: "r", now, leaseUntil: now });

    const clock = new TestClock(new Date(now.getTime() + 2 * DAY_MS));
    const deps = { store: own, clock, ids: randomIds, logger: log };
    const funding = new FakeFundingClient("funded");
    const retry = new OpeningRetryWorker({ store: own, retry: new RetryOpening(new FinishOpening({ ...deps, funding }), log), clock, logger: log, intervalMs: 1000 });
    const autoClose = new AutoCloseWorker({ store: own, close: new CloseDueMarkets(deps), logger: log, settings: () => ({ enabled: true, intervalMs: 1000 }) });
    const lose = (): Promise<unknown> => database.query(`ALTER SCHEMA "${lost}" RENAME TO put_aside`);
    const restore = (): Promise<unknown> => database.query(`ALTER SCHEMA put_aside RENAME TO "${lost}"`);
    const statusesIn = (schema: string) => column(`SELECT status AS v FROM "${schema}".markets ORDER BY id`, [], database);
    const asking = () => log.lines.filter((line) => line.fields["needsPerson"] === true).map((line) => line.fields["schema"]);

    // Lost while the process runs, after it has used the schema.
    await lose();
    for (let use = 0; use < 2; use += 1) await expect(own.forTenant(T1)).rejects.toBeInstanceOf(TenantNotReady);
    expect(await autoClose.runOnce()).toEqual({ closed: 1, more: false });
    expect(await retry.runOnce()).toEqual({ claimed: 1 });

    expect(await statusesIn(kept)).toEqual(["closed"]);
    expect(funding.calls).toHaveLength(0);
    expect(await column("SELECT market_id::text AS v FROM shared.pending_openings", [], database)).toEqual([opening]);
    expect(asking()).toEqual([lost]);
    expect(log.messages("error")).toHaveLength(1);
    expect((await database.query("SELECT 1 FROM pg_namespace WHERE nspname = $1", [lost])).rowCount).toBe(0);

    await restore();
    clock.advanceMs(DAY_MS);
    await retry.runOnce();
    expect(await statusesIn(lost)).toEqual(["open", "open"]);
    expect(await column("SELECT market_id::text AS v FROM shared.pending_openings", [], database)).toEqual([]);

    // A second loss is a case of its own.
    await lose();
    await expect(own.forTenant(T1)).rejects.toBeInstanceOf(TenantNotReady);
    expect(asking()).toEqual([lost, lost]);
  });

  it("refuses a file that was changed after it was applied, and runs nothing", async () => {
    const original = await readFile(new URL("001_init.sql", MIGRATIONS_DIRS.shared), "utf8");
    const changed = await mkdtemp(join(scratch, "shared-"));
    await writeFile(join(changed, "001_init.sql"), `${original}\nCREATE TABLE shared.sneaked_in (id int);\n`);

    await expect(runMigrations(pool, logger, { ...MIGRATIONS_DIRS, shared: pathToFileURL(`${changed}/`) })).rejects.toThrow(
      "Migration 001_init.sql of schema shared was changed after it was applied",
    );
    expect(await tablesIn("shared")).not.toContain("sneaked_in");
  });

  it("lets several instances start at once: one applies the files, the others find nothing to do", async () => {
    const empty = await freshDatabase("race");
    const reports = await Promise.all([1, 2, 3, 4].map(() => runMigrations(empty, logger)));

    expect(reports.map((report) => report.shared.length).sort()).toEqual([0, 0, 0, SHARED_FILES.length]);
    expect(await ledgerOf("shared", empty)).toEqual(SHARED_FILES);
  });

  it("rolls a failing file back with its whole schema and leaves the lock free", async () => {
    const empty = await freshDatabase("broken");
    const broken = await mkdtemp(join(scratch, "shared-"));
    await writeFile(join(broken, "001_init.sql"), "CREATE TABLE shared.half (id int);\nSELECT 1/0;\n");

    await expect(runMigrations(empty, logger, { ...MIGRATIONS_DIRS, shared: pathToFileURL(`${broken}/`) })).rejects.toThrow("division by zero");
    expect(await column("SELECT table_name AS v FROM information_schema.tables WHERE table_name = 'half'")).toEqual([]);
    // The advisory lock went with the failed run, so the real files can run at once.
    expect((await runMigrations(empty, logger)).shared).toEqual(SHARED_FILES);
  });
});

describe("a migration that needs a table in use", () => {
  it("gives up after the lock timeout instead of holding up the queries behind it, and applies at the next run", async () => {
    const database = await freshDatabase("lock_timeout");
    await runMigrations(database, logger);
    await new PostgresStore(database, logger).transaction((repositories) => repositories.tenants.provision(T1, now));
    const schema = tenantSchemaName(T1);
    const newer = await folderWith({ ...REAL_FILES, "900_add_note.sql": "ALTER TABLE markets ADD COLUMN note text;\n" });
    const folders = { ...MIGRATIONS_DIRS, tenant: newer };

    // The version that still serves is in the middle of a transaction that has read the table.
    const busy = await database.connect();
    try {
      await busy.query("BEGIN");
      await busy.query(`SELECT count(*) FROM "${schema}".markets`);

      await expect(runMigrations(database, logger, folders)).rejects.toThrow(`Migration 900_add_note.sql of schema ${schema} did not get a lock within 2000 ms`);
      expect(await ledgerOf(schema, database)).toEqual(TENANT_FILES);
      // Nothing waits for the table any more, so a new query is answered while that transaction is still open.
      expect((await database.query(`SELECT count(*) FROM "${schema}".markets`)).rowCount).toBe(1);
      await busy.query("COMMIT");
    } finally {
      busy.release();
    }

    expect(await runMigrations(database, logger, folders)).toEqual({ shared: [], tenants: { [schema]: ["900_add_note.sql"] } });
  });
});

describe("tenant schemas", () => {
  it("are created, migrated and registered by provisionTenantSchema, once", async () => {
    expect(await provision(T1)).toEqual(TENANT_FILES);

    const schema = tenantSchemaName(T1);
    expect(await tablesIn(schema)).toEqual(["markets", "schema_migrations"]);
    expect(await ledgerOf(schema)).toEqual(TENANT_FILES);
    expect(await column("SELECT schema_name AS v FROM shared.tenant_registry WHERE tenant_id = $1", [T1])).toEqual([schema]);

    expect(await provision(T1)).toEqual([]);
    expect(await column("SELECT count(*)::text AS v FROM shared.tenant_registry WHERE tenant_id = $1", [T1])).toEqual(["1"]);
  });

  it("are registered under the lower-case id, whatever case the id came in", async () => {
    const upper = "AAAAAAAA-0000-7000-8000-00000000000B";

    await provision(upper);

    expect(await column("SELECT tenant_id::text AS v FROM shared.tenant_registry WHERE schema_name = $1", [tenantSchemaName(upper)])).toEqual([upper.toLowerCase()]);
  });

  it("leave nothing behind when the transaction rolls back, and keep the search path", async () => {
    let pathAfter = "";
    let pathBefore = "";
    await expect(
      inTransaction(async (client) => {
        pathBefore = (await client.query<{ p: string }>("SHOW search_path")).rows[0]?.p ?? "";
        await provisionTenantSchema(client, T2, now, logger);
        pathAfter = (await client.query<{ p: string }>("SHOW search_path")).rows[0]?.p ?? "";
        throw new Error("the inbox failed");
      }),
    ).rejects.toThrow("the inbox failed");

    expect(pathAfter).toBe(pathBefore);
    expect(await schemaExists(tenantSchemaName(T2))).toBe(false);
    expect(await column("SELECT 1::text AS v FROM shared.tenant_registry WHERE tenant_id = $1", [T2])).toEqual([]);
  });

  it("refuse an id that is no UUID before any statement runs", async () => {
    const statements: string[] = [];
    const spy = { query: (text: string) => (statements.push(text), Promise.resolve({ rows: [] })) } as unknown as pg.PoolClient;

    await expect(provisionTenantSchema(spy, 'x"; DROP SCHEMA shared; --', now, logger)).rejects.toThrow(DomainError);
    expect(statements).toEqual([]);
  });

  it("are provisioned once when two transactions provision the same tenant at the same time", async () => {
    const applied = await Promise.all([provision(T3), provision(T3)]);

    expect(applied.map((files) => files.length).sort()).toEqual([0, TENANT_FILES.length]);
    expect(await ledgerOf(tenantSchemaName(T3))).toEqual(TENANT_FILES);
  });

  it("refuse a file that was changed after it was applied", async () => {
    const original = await readFile(new URL("001_init.sql", MIGRATIONS_DIRS.tenant), "utf8");
    const altered = await folderWith({ "001_init.sql": `${original}\n-- edited\n` });

    await expect(provision(T1, { ...MIGRATIONS_DIRS, tenant: altered })).rejects.toThrow(
      `Migration 001_init.sql of schema ${tenantSchemaName(T1)} was changed after it was applied`,
    );
  });

  it("get a file that was added later at the next start, every registered schema alike", async () => {
    const database = await freshDatabase("drift");
    await runMigrations(database, logger);
    await inTransaction((client) => provisionTenantSchema(client, T1, now, logger), database);
    await inTransaction((client) => provisionTenantSchema(client, T2, now, logger), database);
    const newer = await folderWith({ ...REAL_FILES, "900_add_note.sql": "ALTER TABLE markets ADD COLUMN note text;\n" });

    const report = await runMigrations(database, logger, { ...MIGRATIONS_DIRS, tenant: newer });

    expect(report.tenants).toEqual({ [tenantSchemaName(T1)]: ["900_add_note.sql"], [tenantSchemaName(T2)]: ["900_add_note.sql"] });
    // A tenant that arrives afterwards starts at the latest version, in the order of the numbers.
    expect(await inTransaction((client) => provisionTenantSchema(client, T3, now, logger, { ...MIGRATIONS_DIRS, tenant: newer }), database)).toEqual([
      ...TENANT_FILES,
      "900_add_note.sql",
    ]);
    expect(await ledgerOf(tenantSchemaName(T3), database)).toEqual([...TENANT_FILES, "900_add_note.sql"]);
  });

  it("run file 1000 after file 999, though it sorts first as text", async () => {
    const database = await freshDatabase("numeric_order");
    await runMigrations(database, logger);
    const folder = await folderWith({
      ...REAL_FILES,
      "999_add_note.sql": "ALTER TABLE markets ADD COLUMN note text;\n",
      "1000_index_note.sql": "CREATE INDEX markets_note ON markets (note);\n",
    });

    const applied = await inTransaction((client) => provisionTenantSchema(client, T1, now, logger, { ...MIGRATIONS_DIRS, tenant: folder }), database);

    expect(applied).toEqual([...TENANT_FILES, "999_add_note.sql", "1000_index_note.sql"]);
  });
});

describe("a look through the schemas after the start", () => {
  it("brings a tenant up to date that an older version has provisioned meanwhile, and leaves the rest when it is told to end", async () => {
    const database = await freshDatabase("recheck");
    const newer = { ...MIGRATIONS_DIRS, tenant: await folderWith({ ...REAL_FILES, "900_add_note.sql": "ALTER TABLE markets ADD COLUMN note text;\n" }) };
    await runMigrations(database, logger, newer);
    await inTransaction((client) => provisionTenantSchema(client, T1, now, logger), database);

    expect(await runMigrations(database, logger, newer, AbortSignal.abort())).toEqual({ shared: [], tenants: {} });
    expect(await runMigrations(database, logger, newer)).toEqual({ shared: [], tenants: { [tenantSchemaName(T1)]: ["900_add_note.sql"] } });
  });

  it("migrates the other tenants when the table of one is in use, and fails only then", async () => {
    const database = await freshDatabase("recheck_busy");
    await runMigrations(database, logger);
    for (const tenantId of [T1, T2]) await inTransaction((client) => provisionTenantSchema(client, tenantId, now, logger), database);
    const newer = { ...MIGRATIONS_DIRS, tenant: await folderWith({ ...REAL_FILES, "900_add_note.sql": "ALTER TABLE markets ADD COLUMN note text;\n" }) };

    await inTransaction(async (client) => {
      await client.query(`LOCK TABLE "${tenantSchemaName(T1)}".markets IN ACCESS SHARE MODE`);
      await expect(runMigrations(database, logger, newer)).rejects.toThrow("did not get a lock");
    }, database);

    expect(await ledgerOf(tenantSchemaName(T1), database)).toEqual(TENANT_FILES);
    expect(await ledgerOf(tenantSchemaName(T2), database)).toEqual([...TENANT_FILES, "900_add_note.sql"]);
  });
});

describe("the sharing policy of a market", () => {
  it("is members sharing with members for a market that is older than the policies, and for one the version before inserts", async () => {
    const database = await freshDatabase("before_sharing");
    const before = { ...MIGRATIONS_DIRS, tenant: await folderWith({ "001_init.sql": null }) };
    await runMigrations(database, logger, before);
    await inTransaction((client) => provisionTenantSchema(client, T1, now, logger, before), database);
    const insertAsBefore = (id: string): Promise<unknown> =>
      database.query(
        `INSERT INTO "${tenantSchemaName(T1)}".markets (id, tenant_id, question, close_time, starting_price, funding_amount, created_by, created_at, updated_at)
         VALUES ($1, $2, $3, $4, 0.4, 500, 'admin-1', $4, $4)`,
        [id, T1, TERMS.question, now],
      );
    await insertAsBefore(marketId(1));

    const upgraded = new PostgresStore(database, logger);
    const tenant = await upgraded.forTenant(T1);
    await insertAsBefore(marketId(2));

    const markets = await tenant!.repositories.markets.list({ statuses: ["draft"], limit: 10, beforeId: null });
    expect(markets.map(({ id, sharing }) => [id, sharing])).toEqual([
      [marketId(2), { whoMayShare: "members", linkTypes: ["members"] }],
      [marketId(1), { whoMayShare: "members", linkTypes: ["members"] }],
    ]);
  });
});

describe("a tenant schema on first use", () => {
  it("is brought up to date by the first forTenant of a store with newer files, once, and not by the second", async () => {
    const database = await freshDatabase("first_use");
    await runMigrations(database, logger);
    const oldPod = new PostgresStore(database, logger);
    await oldPod.transaction((repositories) => repositories.tenants.provision(T1, now));
    expect(await ledgerOf(tenantSchemaName(T1), database)).toEqual(TENANT_FILES);

    const newer = await folderWith({ ...REAL_FILES, "900_add_note.sql": "ALTER TABLE markets ADD COLUMN note text;\n" });
    const newPodLog = new RecordingLogger();
    const newPod = new PostgresStore(database, newPodLog, { ...MIGRATIONS_DIRS, tenant: newer });

    // Two requests at once: the schema is migrated once.
    expect(await Promise.all([newPod.forTenant(T1), newPod.forTenant(T1)])).toEqual([expect.anything(), expect.anything()]);
    expect(await ledgerOf(tenantSchemaName(T1), database)).toEqual([...TENANT_FILES, "900_add_note.sql"]);
    expect(newPodLog.messages("info").filter((message) => message === "Applied a migration")).toHaveLength(1);

    // Take the file's record away: a store that checked again would apply it again.
    await database.query(`DELETE FROM "${tenantSchemaName(T1)}".schema_migrations WHERE version = '900_add_note.sql'`);
    await database.query(`ALTER TABLE "${tenantSchemaName(T1)}".markets DROP COLUMN note`);
    await newPod.forTenant(T1);
    expect(await ledgerOf(tenantSchemaName(T1), database)).toEqual(TENANT_FILES);
  });

  it("does not migrate a tenant that is not registered, and repeats a check that failed", async () => {
    const database = await freshDatabase("first_use_failing");
    await runMigrations(database, logger);
    await new PostgresStore(database, logger).transaction((repositories) => repositories.tenants.provision(T1, now));
    const broken = await folderWith({ ...REAL_FILES, "900_broken.sql": "SELECT * FROM no_such_table;\n" });
    const store = new PostgresStore(database, logger, { ...MIGRATIONS_DIRS, tenant: broken });

    expect(await store.forTenant(T2)).toBeNull();
    expect((await database.query("SELECT 1 FROM information_schema.schemata WHERE schema_name = $1", [tenantSchemaName(T2)])).rowCount).toBe(0);
    await expect(store.forTenant(T1)).rejects.toThrow("no_such_table");
    await expect(store.forTenant(T1)).rejects.toThrow("no_such_table");
  });

  it("is not ready any more once an operator has removed it, stays away when its events come again, and works when set up anew", async () => {
    const database = await freshDatabase("removed_tenant");
    await runMigrations(database, logger);
    const store = new PostgresStore(database, logger);
    const deps = { store, clock: new TestClock(now), logger };
    const created = { eventId: marketId(1), eventType: "TenantCreated", tenantId: T1, correlationId: null, name: "Acme" };
    const suspended = { eventId: marketId(2), eventType: "TenantSuspended", tenantId: T1, correlationId: null, status: "suspended" as const, statusVersion: 1 };
    await new ProvisionTenant(deps).execute(created);
    await new ChangeTenantStatus(deps).execute(suspended);
    const list = () => new ListMarkets(store).execute({ actor: actor("admin-1", "tenant-admin", T1), limit: 10 });
    expect((await list()).items).toEqual([]);

    // What the operator's script does: the schema and every row that names the tenant, in one transaction.
    await database.query(
      ["BEGIN", `DROP SCHEMA "${tenantSchemaName(T1)}" CASCADE`, ...["share_links", "pending_openings", "tenant_registry"].map((table) => `DELETE FROM shared.${table} WHERE tenant_id = '${T1}'`), "COMMIT"].join(";"),
    );

    await expect(list()).rejects.toMatchObject({ code: "tenant_not_ready" });
    expect(await new ProvisionTenant(deps).execute(created)).toBe("duplicate");
    expect(await new ChangeTenantStatus(deps).execute(suspended)).toBe("duplicate");
    await expect(list()).rejects.toMatchObject({ code: "tenant_not_ready" });

    await new ProvisionTenant(deps).execute({ ...created, eventId: marketId(3) });
    expect((await list()).items).toEqual([]);
  });
});

describe("the markets table", () => {
  const insert = (overrides: Record<string, unknown> = {}): Promise<unknown> => {
    const row: Record<string, unknown> = {
      id: marketId(Math.floor(Math.random() * 1e9)),
      tenant_id: T1,
      question: "Will the new bridge open before 2027?",
      description: "",
      close_time: now,
      starting_price: 0.4,
      funding_amount: 500,
      status: "draft",
      outcome: null,
      version: 1,
      created_by: "admin-1",
      created_at: now,
      updated_at: now,
      ...overrides,
    };
    const names = Object.keys(row);
    return pool.query(
      `INSERT INTO "${tenantSchemaName(T1)}".markets (${names.join(", ")}) VALUES (${names.map((_, i) => `$${i + 1}`).join(", ")})`,
      Object.values(row),
    );
  };

  it("accepts a valid row and the values at the edges, counting characters rather than bytes", async () => {
    expect(await violation(insert())).toBe("none");
    expect(await violation(insert({ question: "🎲".repeat(10), description: "🎲".repeat(2000), starting_price: 0.01, funding_amount: 1 }))).toBe("none");
    expect(await violation(insert({ question: "q".repeat(200), starting_price: 0.99, status: "resolved", outcome: "NO" }))).toBe("none");
    expect(await violation(insert({ status: "resolved", outcome: "INVALID" }))).toBe("none");
  });

  it.each([
    ["a question of 9 characters", { question: "q".repeat(9) }, "23514:markets_question_length"],
    ["a question of 201 characters", { question: "q".repeat(201) }, "23514:markets_question_length"],
    ["a description of 2001 characters", { description: "d".repeat(2001) }, "23514:markets_description_length"],
    ["a price of 0", { starting_price: 0 }, "23514:markets_starting_price_range"],
    ["a price of 1", { starting_price: 1 }, "23514:markets_starting_price_range"],
    ["a funding amount of 0", { funding_amount: 0 }, "23514:markets_funding_amount_positive"],
    ["an unknown status", { status: "paused" }, "23514:markets_status_values"],
    ["an unknown outcome", { status: "resolved", outcome: "MAYBE" }, "23514:markets_outcome_values"],
    ["an outcome on a market that is not resolved", { status: "closed", outcome: "YES" }, "23514:markets_outcome_iff_resolved"],
    ["a resolved market without an outcome", { status: "resolved" }, "23514:markets_outcome_iff_resolved"],
    ["a version of 0", { version: 0 }, "23514:markets_version_positive"],
    ["an empty creator", { created_by: "" }, "23514:markets_created_by_length"],
    ["no question", { question: null }, "23502:question"],
    ["a repeated id", { id: marketId(1) }, "23505:markets_pkey"],
  ])("refuses %s", async (_what, overrides, expected) => {
    await insert({ id: marketId(1) }).catch(() => undefined);
    expect(await violation(insert(overrides))).toBe(expected);
  });
});

describe("the store: markets", () => {
  it("answers null for a tenant without a schema and for text that is no tenant id", async () => {
    expect(await store.forTenant(T4.replace("4", "9"))).toBeNull();
    expect(await store.forTenant("acme")).toBeNull();
    expect(await store.forTenant(T1)).not.toBeNull();
  });

  it("provisions a tenant inside a transaction only", async () => {
    await expect(store.repositories.tenants.provision(T4, now)).rejects.toThrow("inside a transaction");
  });

  it("round-trips a market, price included, and keeps tenants apart", async () => {
    await register(T2);
    const mine = marketOf(T1, marketId(100), { startingPrice: 0.29, description: "ünïcode ✓" });
    const one = (await store.forTenant(T1))!;
    const two = (await store.forTenant(T2))!;

    await one.repositories.markets.insert(mine);

    expect(await one.repositories.markets.findById(mine.id)).toEqual(mine);
    expect(await two.repositories.markets.findById(mine.id)).toBeNull();
    expect(await two.repositories.markets.list({ statuses: ["draft"], limit: 10, beforeId: null })).toEqual([]);
  });

  it("answers null for an id that is no UUID, and an empty page for a cursor that is none", async () => {
    const markets = (await store.forTenant(T1))!.repositories.markets;
    expect(await markets.findById("not-an-id")).toBeNull();
    expect(await markets.list({ statuses: ["draft"], limit: 5, beforeId: "not-an-id" })).toEqual([]);
  });

  it("lists newest first, by status, from a cursor", async () => {
    await register(T3);
    const markets = (await store.forTenant(T3))!.repositories.markets;
    for (const [n, status] of [[1, "draft"], [2, "open"], [3, "draft"], [4, "closed"], [5, "draft"]] as const) {
      await markets.insert(marketOf(T3, marketId(200 + n), status === "draft" ? {} : { status, version: 3, openedAt: now }));
    }
    const ids = async (statuses: Market["status"][], beforeId: string | null, limit = 10): Promise<string[]> =>
      (await markets.list({ statuses, limit, beforeId })).map((market) => market.id);

    expect(await ids(["draft"], null)).toEqual([marketId(205), marketId(203), marketId(201)]);
    expect(await ids(["draft", "open", "closed"], null, 2)).toEqual([marketId(205), marketId(204)]);
    expect(await ids(["draft"], marketId(205))).toEqual([marketId(203), marketId(201)]);
    expect(await ids(["open", "closed"], marketId(204))).toEqual([marketId(202)]);
  });

  it("updates only a row that still has the status and version that were read: of two writers one wins", async () => {
    const tenant = (await store.forTenant(T1))!;
    const base = marketOf(T1, marketId(300));
    await tenant.repositories.markets.insert(base);
    const toOpening = { ...base, status: "opening" as const, version: 2, updatedAt: new Date(now.getTime() + 1000) };
    const expected = { status: "draft" as const, version: 1 };

    const results = await Promise.all([
      tenant.transaction((repositories) => repositories.markets.update(toOpening, expected)),
      tenant.transaction((repositories) => repositories.markets.update({ ...toOpening, question: "Will the other writer win?" }, expected)),
    ]);

    expect(results.sort()).toEqual([false, true]);
    const stored = await tenant.repositories.markets.findById(base.id);
    expect(stored).toMatchObject({ status: "opening", version: 2 });
    // Only the columns of a transition change; a lost write never reaches the row.
    expect(stored?.question).toBe(base.question);
  });

  it("rolls back everything a failing transaction wrote, in the tenant schema and in the shared one", async () => {
    const tenant = (await store.forTenant(T1))!;
    const outboxBefore = await column("SELECT count(*)::text AS v FROM shared.outbox");

    await expect(
      tenant.transaction(async (repositories) => {
        await repositories.markets.insert(marketOf(T1, marketId(310)));
        await repositories.outbox.add({ id: marketId(311), aggregateId: marketId(310), subject: "s", type: "t", payload: {} as never, createdAt: now });
        throw new Error("the use case failed");
      }),
    ).rejects.toThrow("the use case failed");

    expect(await tenant.repositories.markets.findById(marketId(310))).toBeNull();
    expect(await column("SELECT count(*)::text AS v FROM shared.outbox")).toEqual(outboxBefore);
  });

  it("makes a second locking read wait until the first transaction has ended", async () => {
    const tenant = (await store.forTenant(T1))!;
    await tenant.repositories.markets.insert(marketOf(T1, marketId(320)));
    const order: string[] = [];
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));

    const first = tenant.transaction(async (repositories) => {
      await repositories.markets.findById(marketId(320), { lock: true });
      order.push("first holds the row");
      await held;
      order.push("first ends");
    });
    await waitUntil(() => order.length === 1);
    const second = tenant.transaction(async (repositories) => {
      await repositories.markets.findById(marketId(320), { lock: true });
      order.push("second holds the row");
    });
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(order).toEqual(["first holds the row"]);

    release();
    await Promise.all([first, second]);
    expect(order).toEqual(["first holds the row", "first ends", "second holds the row"]);
  });
});

describe("the store: a lost connection", () => {
  it("rejects a transaction whose backend was terminated in the middle, and the next transaction works", async () => {
    // One connection only: the next transaction would get the dead one if the pool kept it.
    const victim = new PostgresStore(namedPool("transaction-terminated", 1), logger);
    const entry = (eventId: string) => ({ consumer: "lost-connection", eventId, eventType: "t", processedAt: now });

    await expect(
      victim.transaction(async (repositories) => {
        await repositories.inbox.record(entry("before"));
        expect(await terminateBackends("transaction-terminated")).toBe(1);
        await repositories.inbox.record(entry("after"));
      }),
    ).rejects.toThrow();

    expect(await victim.transaction((repositories) => repositories.inbox.record(entry("next")))).toBe(true);
    expect(await column("SELECT event_id AS v FROM shared.inbox WHERE consumer = 'lost-connection'")).toEqual(["next"]);
  });

  it("rejects a transaction whose backend ends while the work is not talking to it, and the next one works", async () => {
    const victim = new PostgresStore(namedPool("transaction-idle-terminated", 1), logger);

    await expect(
      victim.transaction(async (repositories) => {
        await repositories.inbox.record({ consumer: "lost-idle", eventId: "x", eventType: "t", processedAt: now });
        await terminateBackends("transaction-idle-terminated");
        await new Promise((resolve) => setTimeout(resolve, 100));
        await repositories.inbox.record({ consumer: "lost-idle", eventId: "y", eventType: "t", processedAt: now });
      }),
    ).rejects.toThrow();

    expect(await victim.ping()).toBeUndefined();
  });
});

describe("the store: due markets", () => {
  const tenantId = "00000000-0000-7000-8000-0000000000d1";
  const later = new Date(now.getTime() + 2 * 86_400_000);
  const open = (n: number, closeTime: Date) => marketOf(tenantId, marketId(n), { status: "open", version: 3, openedAt: now, closeTime });

  it("passes over a market that another transaction holds, and claims the next one due", async () => {
    await register(tenantId);
    const tenant = (await store.forTenant(tenantId))!;
    await tenant.repositories.markets.insert(open(301, new Date(now.getTime() + 2000)));
    await tenant.repositories.markets.insert(open(302, new Date(now.getTime() + 1000)));

    expect(await tenant.repositories.markets.hasDue(now)).toBe(false);
    expect(await tenant.repositories.markets.hasDue(later)).toBe(true);
    await tenant.transaction(async (first) => {
      expect((await first.markets.claimDue(later, []))?.id).toBe(marketId(302));
      await tenant.transaction(async (second) => {
        expect((await second.markets.claimDue(later, []))?.id).toBe(marketId(301));
        await tenant.transaction(async (third) => expect(await third.markets.claimDue(later, [])).toBeNull());
      });
    });
    expect((await tenant.transaction((repositories) => repositories.markets.claimDue(later, [marketId(302)])))?.id).toBe(marketId(301));
  });

  it("has an index of the open markets by close time", async () => {
    const [index] = await column("SELECT indexdef AS v FROM pg_indexes WHERE schemaname = $1 AND indexname = 'markets_open_close_time_idx'", [tenantSchemaName(tenantId)]);
    expect(index).toContain("(close_time, id) WHERE (status = 'open'::text)");
  });

  it("lists the registered tenants in the order of their ids", async () => {
    const ids = await store.repositories.tenants.listIds();
    expect(ids).toContain(tenantId);
    expect(ids).toEqual([...ids].sort());
  });
});

describe("the store: outbox", () => {
  const message = (n: number, createdAt = new Date(now.getTime() + n)) => ({
    id: marketId(400 + n),
    aggregateId: marketId(1),
    subject: `chance.markets.MarketOpened.${T1}`,
    type: "si.chance.markets.MarketOpened.v1",
    payload: { id: marketId(400 + n), data: { question: "näive ✓", n } } as never,
    createdAt,
  });
  const reset = (): Promise<unknown> => pool.query("DELETE FROM shared.outbox");
  const claim = async (max: number) => (await store.withRelayLock((outbox) => outbox.claimBatch(max))) ?? [];

  it("hands out unsent rows oldest first up to the limit, with the payload as it was written", async () => {
    await reset();
    for (const n of [3, 1, 2]) await store.repositories.outbox.add(message(n));
    await store.repositories.outbox.markPublished(marketId(402), now);

    const rows = await claim(5);

    expect(rows.map((row) => row.id)).toEqual([marketId(401), marketId(403)]);
    expect(rows[0]).toMatchObject({ payload: message(1).payload, publishedAt: null, attempts: 0, lastError: null, traceparent: null, createdAt: message(1).createdAt });
    expect((await claim(1)).map((row) => row.id)).toEqual([marketId(401)]);
  });

  it("tells since when the oldest unpublished event waits, and null when none does", async () => {
    await reset();
    const { outbox } = store.repositories;
    expect(await outbox.oldestWaiting()).toBeNull();
    for (const n of [3, 1, 2]) await outbox.add(message(n));
    expect(await outbox.oldestWaiting()).toEqual(message(1).createdAt);
    await outbox.markPublished(marketId(401), now);
    expect(await outbox.oldestWaiting()).toEqual(message(2).createdAt);
  });

  it("finds the published rows to delete by an index", async () => {
    const steps = await withoutSeqScan("EXPLAIN DELETE FROM shared.outbox WHERE published_at < now()");
    expect(steps).toContain("outbox_published_idx");
  });

  it("counts a failure with a cut error text, and purges only published rows older than the cutoff", async () => {
    await reset();
    for (const n of [1, 2, 3]) await store.repositories.outbox.add(message(n));
    await store.repositories.outbox.markFailed(marketId(401), "x".repeat(5000));
    await store.repositories.outbox.markPublished(marketId(402), new Date("2026-01-01T00:00:00Z"));
    await store.repositories.outbox.markPublished(marketId(403), new Date("2026-12-01T00:00:00Z"));

    const [failed] = await claim(1);
    expect(failed).toMatchObject({ id: marketId(401), attempts: 1 });
    expect(failed?.lastError).toHaveLength(2000);

    expect(await store.repositories.outbox.purgePublished(new Date("2026-06-01T00:00:00Z"))).toBe(1);
    expect(await column("SELECT id AS v FROM shared.outbox ORDER BY id")).toEqual([marketId(401), marketId(403)]);
  });

  it("lets one relay publish at a time: while one holds the lock, another gets nothing, and the lock is dropped after", async () => {
    await reset();
    await store.repositories.outbox.add(message(1));
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    const claimed: string[] = [];

    const first = store.withRelayLock(async (outbox) => {
      claimed.push(...(await outbox.claimBatch(10)).map((row) => row.id));
      await held;
    });
    await waitUntil(() => claimed.length === 1);

    expect(await store.withRelayLock(() => Promise.resolve("ran"))).toBeNull();
    release();
    await first;
    expect(await claim(10)).toHaveLength(1);
  });

  it("gives the lock back when the work throws", async () => {
    await expect(store.withRelayLock(() => Promise.reject(new Error("the broker is down")))).rejects.toThrow("the broker is down");
    expect(await store.withRelayLock(() => Promise.resolve("ran"))).toBe("ran");
  });

  it("keeps no transaction open while the relay publishes, and holds the lock meanwhile", async () => {
    await reset();
    await store.repositories.outbox.add(message(1));
    const relayPool = namedPool("relay-idle-check", 2);
    const relay = new OutboxRelay({
      store: new PostgresStore(relayPool, logger),
      publisher: {
        publish: async () => {
          seen.push({
            states: await column("SELECT state AS v FROM pg_stat_activity WHERE application_name = 'relay-idle-check'"),
            locks: await column("SELECT count(*)::text AS v FROM pg_locks WHERE locktype = 'advisory' AND objid = $1 AND granted", [OUTBOX_RELAY_LOCK_KEY]),
          });
        },
      },
      clock: new TestClock(now),
      logger,
      pollMs: 50,
      streamMaxAgeMs: 86_400_000,
    });
    const seen: { states: string[]; locks: string[] }[] = [];

    await relay.runOnce();

    expect(seen).toEqual([{ states: ["idle"], locks: ["1"] }]);
    expect(await column("SELECT count(*)::text AS v FROM pg_locks WHERE locktype = 'advisory' AND objid = $1", [OUTBOX_RELAY_LOCK_KEY])).toEqual(["0"]);
  });

  it("survives its connection being terminated while a slow publisher waits, and publishes and marks the row on the next poll", async () => {
    await reset();
    await store.repositories.outbox.add(message(1));
    const relayPool = namedPool("relay-terminated", 2);
    let slow = true;
    let waiting: () => void = () => undefined;
    const reached = new Promise<void>((resolve) => (waiting = resolve));
    let proceed: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (proceed = resolve));
    const publisher = new MemoryEventPublisher();
    const relay = new OutboxRelay({
      store: new PostgresStore(relayPool, logger),
      publisher: {
        publish: async (subject, event, messageId) => {
          if (slow) {
            waiting();
            await gate;
          }
          await publisher.publish(subject, event, messageId);
        },
      },
      clock: new TestClock(now),
      logger,
      pollMs: 50,
      streamMaxAgeMs: 86_400_000,
    });

    const first = relay.runOnce();
    const failure = expect(first).rejects.toThrow();
    await reached;
    expect(await terminateBackends("relay-terminated")).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 100));
    proceed();
    await failure;
    slow = false;

    // The first publish went out but could not be marked; the second poll sends it again and marks it.
    expect(await relay.runOnce()).toEqual({ published: 1, failed: false });
    expect(publisher.published.map((sent) => sent.messageId)).toEqual([marketId(401), marketId(401)]);
    expect(await column("SELECT count(*)::text AS v FROM shared.outbox WHERE published_at IS NULL")).toEqual(["0"]);
  });

  it("is published in order by the relay, which then marks the rows", async () => {
    await reset();
    for (const n of [2, 1, 3]) await store.repositories.outbox.add(message(n));
    const publisher = new MemoryEventPublisher();
    const relay = new OutboxRelay({ store, publisher, clock: new TestClock(new Date("2026-11-02T00:00:00Z")), logger, pollMs: 50, streamMaxAgeMs: 86_400_000 });

    await relay.runOnce();

    expect(publisher.published.map((sent) => sent.messageId)).toEqual([marketId(401), marketId(402), marketId(403)]);
    expect(await column("SELECT count(*)::text AS v FROM shared.outbox WHERE published_at IS NULL")).toEqual(["0"]);
    expect(await claim(10)).toEqual([]);
  });

  it("is published once and in order by two relays that poll at the same time, also when one of them stops in the middle", async () => {
    await reset();
    const rows = Array.from({ length: 40 }, (_, index) => index + 1);
    for (const n of rows) await store.repositories.outbox.add(message(n));
    const sent: { by: string; id: string }[] = [];
    // A store with connections of its own for each, as separate processes have.
    const relays = new Map(
      ["one", "two"].map((name) => {
        const publisher: EventPublisher = {
          publish: async (_subject, _event, id) => {
            await new Promise((resolve) => setTimeout(resolve, 2));
            sent.push({ by: name, id });
          },
        };
        const own = new PostgresStore(namedPool(`relay-${name}`, 2), logger);
        return [name, new OutboxRelay({ store: own, publisher, clock: new TestClock(now), logger, pollMs: 5, streamMaxAgeMs: 86_400_000, batchSize: 4 })];
      }),
    );
    try {
      for (const relay of relays.values()) relay.start();
      await waitUntil(() => sent.length >= 10);
      const stopped = sent[0]!.by;
      await relays.get(stopped)!.stop();
      const afterStop = sent.length;
      await waitUntil(() => sent.length >= rows.length);

      expect(afterStop).toBeLessThan(rows.length);
      expect(new Set(sent.slice(afterStop).map(({ by }) => by))).toEqual(new Set([stopped === "one" ? "two" : "one"]));
    } finally {
      for (const relay of relays.values()) await relay.stop();
    }

    expect(sent.map(({ id }) => id)).toEqual(rows.map((n) => marketId(400 + n)));
    expect(await column("SELECT count(*)::text AS v FROM shared.outbox WHERE published_at IS NULL")).toEqual(["0"]);
  });
});

describe("the store: inbox", () => {
  const entry = (eventId: string) => ({ consumer: "tenant-created", eventId, eventType: "t", processedAt: now });

  it("notes an event once and says so on the second try", async () => {
    expect(await store.repositories.inbox.record(entry("once"))).toBe(true);
    expect(await store.repositories.inbox.record(entry("once"))).toBe(false);
    expect(await store.repositories.inbox.record({ ...entry("once"), consumer: "another" })).toBe(true);
  });

  it("lets two deliveries of one event at the same time process it once", async () => {
    const results = await Promise.all([1, 2].map(() => store.transaction((repositories) => repositories.inbox.record(entry("both")))));
    expect(results.sort()).toEqual([false, true]);
  });

  it("forgets an entry whose transaction rolled back, so the redelivery is processed", async () => {
    await expect(
      store.transaction(async (repositories) => {
        await repositories.inbox.record(entry("rolled"));
        throw new Error("the effect failed");
      }),
    ).rejects.toThrow("the effect failed");

    expect(await store.repositories.inbox.record(entry("rolled"))).toBe(true);
  });

  it("purges the entries processed before the cutoff", async () => {
    await pool.query("DELETE FROM shared.inbox");
    await store.repositories.inbox.record({ ...entry("old"), processedAt: new Date("2026-01-01T00:00:00Z") });
    await store.repositories.inbox.record({ ...entry("new"), processedAt: new Date("2026-10-01T00:00:00Z") });

    expect(await store.repositories.inbox.purge(new Date("2026-06-01T00:00:00Z"))).toBe(1);
    expect(await column("SELECT event_id AS v FROM shared.inbox")).toEqual(["new"]);
  });
});

describe("the store: pending openings", () => {
  const minute = 60_000;
  const at = (minutes: number): Date => new Date(now.getTime() + minutes * minute);
  const rows = () => store.repositories.pendingOpenings;
  const add = (n: number, dueInMinutes = 0, leaseMinutes = 0) =>
    rows().add({ tenantId: T1, marketId: marketId(500 + n), correlationId: `corr-${n}`, causationId: `req-${n}`, now: at(dueInMinutes), leaseUntil: at(leaseMinutes) });
  const reset = (): Promise<unknown> => pool.query("DELETE FROM shared.pending_openings");
  const ids = (claimed: Array<{ marketId: string }>): string[] => claimed.map((row) => row.marketId);

  it("stores a row with no attempts, due when it was written and leased to the request that made it", async () => {
    await reset();
    await add(1, 0, 1);

    expect(await rows().claim(5, at(2), at(0))).toEqual([]);
    const [claimed] = await rows().claim(5, at(3), at(1));
    expect(claimed).toEqual({
      tenantId: T1,
      marketId: marketId(501),
      correlationId: "corr-1",
      causationId: "req-1",
      attempts: 0,
      nextAttemptAt: at(0),
      leaseUntil: at(3),
      lastError: null,
      createdAt: at(0),
    });
  });

  it("refuses a second row for a market and a row for a tenant that is not registered", async () => {
    await reset();
    await add(1);
    await expect(add(1)).rejects.toThrow();
    await expect(rows().add({ tenantId: T4.replace("4", "8"), marketId: marketId(599), correlationId: "c", causationId: "r", now, leaseUntil: now })).rejects.toThrow();
  });

  it("claims rows that are due and not leased, earliest due first, at most the limit, and leases what it takes", async () => {
    await reset();
    await add(1, 5);
    await add(2, -3);
    await add(3, -2, 10);
    await add(4, -1);

    expect(ids(await rows().claim(2, at(20), at(0)))).toEqual([marketId(502), marketId(504)]);
    expect(await rows().claim(5, at(20), at(0))).toEqual([]);
    // Row 3's lease ended at minute 10 and row 1 is due since minute 5; the first two hold their leases until minute 20.
    expect(ids(await rows().claim(5, at(30), at(11)))).toEqual([marketId(503), marketId(501)]);
    expect(ids(await rows().claim(5, at(40), at(21)))).toEqual([marketId(502), marketId(504)]);
  });

  it("reschedules with one more attempt and no lease, and removes a row, also when it is gone already", async () => {
    await reset();
    await add(1, 0, 5);

    await rows().reschedule(T1, marketId(501), at(8), "y".repeat(3000));
    await rows().reschedule(T1, marketId(599), at(8), "no such row");

    expect(await rows().claim(5, at(20), at(7))).toEqual([]);
    const [again] = await rows().claim(5, at(20), at(8));
    expect(again).toMatchObject({ attempts: 1, nextAttemptAt: at(8), leaseUntil: at(20) });
    expect(again?.lastError).toHaveLength(2000);

    await rows().remove(T1, marketId(501));
    await rows().remove(T1, marketId(501));
    expect(await column("SELECT count(*)::text AS v FROM shared.pending_openings")).toEqual(["0"]);
  });

  it("never hands one row to two claims that run at the same time", async () => {
    await reset();
    for (const n of [1, 2, 3, 4, 5, 6]) await add(n);

    const [first, second] = await Promise.all([rows().claim(4, at(5), at(0)), rows().claim(4, at(5), at(0))]);

    const taken = [...ids(first), ...ids(second)];
    expect(new Set(taken).size).toBe(taken.length);
    expect(taken.length).toBeGreaterThanOrEqual(4);
  });

  it("passes over a row that another transaction has locked instead of waiting for it", async () => {
    await reset();
    await add(1);
    await add(2);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT 1 FROM shared.pending_openings WHERE market_id = $1 FOR UPDATE", [marketId(501)]);

      expect(ids(await rows().claim(5, at(5), at(0)))).toEqual([marketId(502)]);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
    expect(ids(await rows().claim(5, at(5), at(0)))).toEqual([marketId(501)]);
  });
});

describe("the use cases over PostgreSQL", () => {
  const admin = actor("admin-1", "tenant-admin", T1);

  // Ids that no other test of this file uses, and that grow like UUIDv7.
  let lastId = 800;
  const ids = { newId: (): string => marketId(++lastId) };

  function services(funding = new FakeFundingClient("funded")) {
    const clock = new TestClock(now);
    const deps = { store, clock, ids, logger };
    const finishOpening = new FinishOpening({ ...deps, funding });
    return {
      clock,
      funding,
      create: new CreateMarket(deps, LIMITS),
      open: new OpenMarket(deps, finishOpening),
      worker: () => new OpeningRetryWorker({ store, retry: new RetryOpening(finishOpening, logger), clock, logger, intervalMs: 50 }),
    };
  }
  const newDraft = (app: ReturnType<typeof services>) =>
    app.create.execute({ actor: admin, ...TERMS });

  it("opens a funded market: opening, open, a MarketOpened event in the outbox and no pending row", async () => {
    await pool.query("DELETE FROM shared.outbox");
    const app = services();
    const created = await newDraft(app);

    const { market, state } = await app.open.execute({ actor: admin, marketId: created.id });

    expect(state).toBe("open");
    expect(market).toMatchObject({ status: "open", version: 3 });
    expect(await column("SELECT type AS v FROM shared.outbox")).toEqual(["si.chance.markets.MarketOpened.v1"]);
    expect(await column("SELECT count(*)::text AS v FROM shared.pending_openings WHERE market_id = $1", [created.id])).toEqual(["0"]);
  });

  it("leaves a market opening while the funding answer is unknown; the worker settles it with the first request's ids", async () => {
    await pool.query("DELETE FROM shared.outbox");
    await pool.query("DELETE FROM shared.pending_openings");
    const funding = new FakeFundingClient("unknown");
    const app = services(funding);
    const created = await newDraft(app);

    expect((await app.open.execute({ actor: admin, marketId: created.id })).state).toBe("opening");
    expect(await column("SELECT attempts::text AS v FROM shared.pending_openings WHERE market_id = $1", [created.id])).toEqual(["1"]);

    funding.mode = "funded";
    app.clock.advanceMs(10 * 60_000);
    expect(await app.worker().runOnce()).toEqual({ claimed: 1 });

    expect((await (await store.forTenant(T1))!.repositories.markets.findById(created.id))?.status).toBe("open");
    expect(funding.calls.map((call) => call.idempotencyKey)).toEqual([created.id, created.id]);
    const [event] = (await pool.query<{ payload: { correlationid: string; causationid: string } }>("SELECT payload FROM shared.outbox")).rows;
    expect(event?.payload).toMatchObject({ correlationid: admin.correlationId, causationid: admin.causationId });
    expect(await column("SELECT count(*)::text AS v FROM shared.pending_openings WHERE market_id = $1", [created.id])).toEqual(["0"]);
  });

  it("settles a due opening once when two workers run at the same time: one funding call, one event", async () => {
    await pool.query("DELETE FROM shared.outbox");
    await pool.query("DELETE FROM shared.pending_openings");
    const funding = new FakeFundingClient("unknown");
    const app = services(funding);
    const created = await newDraft(app);
    await app.open.execute({ actor: admin, marketId: created.id });
    funding.calls.length = 0;
    funding.mode = "funded";
    app.clock.advanceMs(10 * 60_000);

    const results = await Promise.all([app.worker().runOnce(), app.worker().runOnce()]);

    expect(results.map(({ claimed }) => claimed).sort()).toEqual([0, 1]);
    expect(funding.calls.map((call) => call.idempotencyKey)).toEqual([created.id]);
    expect(await (await store.forTenant(T1))!.repositories.markets.findById(created.id)).toMatchObject({ status: "open", version: 3 });
    expect(await column("SELECT type AS v FROM shared.outbox WHERE aggregate_id = $1", [created.id])).toEqual(["si.chance.markets.MarketOpened.v1"]);
    expect(await column("SELECT count(*)::text AS v FROM shared.pending_openings WHERE market_id = $1", [created.id])).toEqual(["0"]);
  });

  it("lets exactly one of two requests that open the same draft call trading", async () => {
    const app = services();
    const created = await newDraft(app);

    // The loser may see "opening" or, if the winner was quick, a market that has changed again; either way it makes no call.
    const answers = await Promise.allSettled([app.open.execute({ actor: admin, marketId: created.id }), app.open.execute({ actor: admin, marketId: created.id })]);

    expect(answers.some((answer) => answer.status === "fulfilled" && answer.value.state === "open")).toBe(true);
    expect(app.funding.calls).toHaveLength(1);
  });

  it("refuses to create or open a market while the tenant's registry row says suspended, and serves it again once it is active", async () => {
    const app = services();
    const draft = await newDraft(app);
    await store.transaction((repositories) => repositories.tenants.applyStatus(T1, "suspended", 10));

    await expect(newDraft(app)).rejects.toMatchObject({ code: "tenant_suspended" });
    await expect(app.open.execute({ actor: admin, marketId: draft.id })).rejects.toMatchObject({ code: "tenant_suspended" });
    expect(app.funding.calls).toEqual([]);
    expect((await (await store.forTenant(T1))!.repositories.markets.findById(draft.id))?.status).toBe("draft");

    await store.transaction((repositories) => repositories.tenants.applyStatus(T1, "active", 11));
    expect((await app.open.execute({ actor: admin, marketId: draft.id })).state).toBe("open");
  });

  it("provisions a tenant from one TenantCreated notice, also when it is delivered twice at once", async () => {
    const provisioning = new ProvisionTenant({ store, clock: new TestClock(now), logger });
    const notice = { eventId: marketId(700), eventType: "si.chance.tenants.TenantCreated.v1", tenantId: "00000000-0000-7000-8000-0000000000a1", correlationId: null, name: "Acme" };

    const results = await Promise.all([provisioning.execute(notice), provisioning.execute(notice)]);

    expect(results.sort()).toEqual(["duplicate", "provisioned"]);
    expect(await store.forTenant(notice.tenantId)).not.toBeNull();
    expect(await column("SELECT count(*)::text AS v FROM shared.inbox WHERE event_id = $1", [notice.eventId])).toEqual(["1"]);
  });

  it("takes the inbox entry back when provisioning fails, so the redelivered event is processed", async () => {
    const tenantId = "00000000-0000-7000-8000-0000000000a2";
    const schema = tenantSchemaName(tenantId);
    // A schema whose ledger holds another checksum for 001_init.sql: the migrator refuses to go on.
    await pool.query(`CREATE SCHEMA "${schema}"`);
    await pool.query(`CREATE TABLE "${schema}".schema_migrations (version text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`);
    await pool.query(`INSERT INTO "${schema}".schema_migrations (version, checksum) VALUES ('001_init.sql', 'other')`);
    const provisioning = new ProvisionTenant({ store, clock: new TestClock(now), logger });
    const notice = { eventId: marketId(701), eventType: "si.chance.tenants.TenantCreated.v1", tenantId, correlationId: "c", name: null };

    await expect(provisioning.execute(notice)).rejects.toThrow("was changed after it was applied");

    expect(await column("SELECT count(*)::text AS v FROM shared.inbox WHERE event_id = $1", [notice.eventId])).toEqual(["0"]);
    expect(await store.forTenant(tenantId)).toBeNull();
  });
});

describe("the automatic close over PostgreSQL", () => {
  it("closes every due market exactly once with three instances running at the same time", async () => {
    const database = await freshDatabase("auto_close");
    await runMigrations(database, logger);
    const shared = new PostgresStore(database, logger);
    const markets = 12;
    for (const [at, tenantId] of [T1, T2].entries()) {
      await shared.transaction((repositories) => repositories.tenants.provision(tenantId, now));
      const tenant = (await shared.forTenant(tenantId))!;
      for (let n = 1; n <= markets / 2; n += 1) {
        await tenant.repositories.markets.insert(marketOf(tenantId, marketId(400 + at * 100 + n), { status: "open", version: 3, openedAt: now }));
      }
    }
    const clock = new TestClock(new Date(now.getTime() + 2 * 86_400_000));
    // A store of its own for each, as separate processes have.
    const instances = [0, 1, 2].map(() => {
      const store = new PostgresStore(database, logger);
      const close = new CloseDueMarkets({ store, clock, ids: randomIds, logger });
      return new AutoCloseWorker({ store, close, logger, settings: () => ({ enabled: true, intervalMs: 1000 }) });
    });

    const results = await Promise.all(instances.map((instance) => instance.runOnce()));

    expect(results.reduce((sum, { closed }) => sum + closed, 0)).toBe(markets);
    const events = await column("SELECT aggregate_id AS v FROM shared.outbox WHERE type = 'si.chance.markets.MarketClosed.v1'", [], database);
    expect(events).toHaveLength(markets);
    expect(new Set(events).size).toBe(markets);
    for (const tenantId of [T1, T2]) {
      const left = await column(`SELECT status || ' ' || version || ' ' || closed_by AS v FROM "${tenantSchemaName(tenantId)}".markets`, [], database);
      expect(new Set(left)).toEqual(new Set(["closed 4 system:auto-close"]));
    }
  });
});

describe("tenant status", () => {
  const B1 = "00000000-0000-7000-8000-0000000000b1";
  const B2 = "00000000-0000-7000-8000-0000000000b2";
  const B3 = "00000000-0000-7000-8000-0000000000b3";
  const B4 = "00000000-0000-7000-8000-0000000000b4";
  const statusRow = async (tenantId: string) => (await pool.query("SELECT status, status_version FROM shared.tenant_registry WHERE tenant_id = $1", [tenantId])).rows[0];
  const apply = (tenantId: string, status: "active" | "suspended", version: number): Promise<boolean> =>
    store.transaction((repositories) => repositories.tenants.applyStatus(tenantId, status, version));
  // The store exists only after beforeAll, so the use case is built per call.
  const changer = { execute: (input: Parameters<ChangeTenantStatus["execute"]>[0]) => new ChangeTenantStatus({ store, clock: new TestClock(now), logger }).execute(input) };
  const notice = (eventId: string, tenantId: string, status: "active" | "suspended", statusVersion: number) => ({
    eventId,
    eventType: `si.chance.tenants.${status === "suspended" ? "TenantSuspended" : "TenantReactivated"}.v1`,
    tenantId,
    correlationId: null,
    status,
    statusVersion,
  });

  it("starts a provisioned tenant active at version 0 and applies a status only above the stored version", async () => {
    await register(B1);
    expect(await statusRow(B1)).toEqual({ status: "active", status_version: 0 });
    expect(await store.repositories.tenants.isSuspended(B1)).toBe(false);

    expect(await apply(B1, "suspended", 2)).toBe(true);
    expect(await apply(B1, "active", 2)).toBe(false);
    expect(await apply(B1, "active", 1)).toBe(false);
    expect(await statusRow(B1)).toEqual({ status: "suspended", status_version: 2 });
    expect(await store.repositories.tenants.isSuspended(B1)).toBe(true);

    expect(await apply(B1, "active", 3)).toBe(true);
    expect(await store.repositories.tenants.isSuspended(B1)).toBe(false);
  });

  it("is found under an upper-case id too, and is never suspended for an id that is no UUID", async () => {
    await register(B2);
    await apply(B2, "suspended", 1);

    expect(await store.repositories.tenants.isSuspended(B2.toUpperCase())).toBe(true);
    expect(await store.repositories.tenants.isSuspended("acme")).toBe(false);
  });

  it("refuses a status for a tenant that is not registered", async () => {
    await expect(apply("00000000-0000-7000-8000-0000000000ff", "suspended", 1)).rejects.toThrow("is not registered");
  });

  it("ends at the highest version when events race, whatever order they land in", async () => {
    await register(B3);

    await Promise.all([3, 5, 1, 4, 2].map((version) => apply(B3, version % 2 === 1 ? "suspended" : "active", version)));

    expect(await statusRow(B3)).toEqual({ status: "suspended", status_version: 5 });
  });

  it("registers a tenant whose suspension came first, with its schema, and keeps the status when TenantCreated follows", async () => {
    expect(await changer.execute(notice(marketId(710), B4, "suspended", 1))).toBe("applied");

    expect(await schemaExists(tenantSchemaName(B4))).toBe(true);
    expect(await statusRow(B4)).toEqual({ status: "suspended", status_version: 1 });

    const created = { eventId: marketId(711), eventType: TENANT_CREATED_TYPE, tenantId: B4, correlationId: null, name: "Acme" };
    expect(await new ProvisionTenant({ store, clock: new TestClock(now), logger }).execute(created)).toBe("provisioned");
    expect(await statusRow(B4)).toEqual({ status: "suspended", status_version: 1 });
    expect(await column("SELECT count(*)::text AS v FROM shared.tenant_registry WHERE tenant_id = $1", [B4])).toEqual(["1"]);
  });

  it("handles one event delivered twice at once as one change, and a stale one as no change", async () => {
    const tenantId = "00000000-0000-7000-8000-0000000000b5";
    await register(tenantId);
    const suspension = notice(marketId(720), tenantId, "suspended", 4);

    const results = await Promise.all([changer.execute(suspension), changer.execute(suspension)]);
    expect(results.sort()).toEqual(["applied", "duplicate"]);

    expect(await changer.execute(notice(marketId(721), tenantId, "active", 3))).toBe("stale");
    expect(await statusRow(tenantId)).toEqual({ status: "suspended", status_version: 4 });
    expect(await column("SELECT count(*)::text AS v FROM shared.inbox WHERE consumer = 'tenant-status' AND event_id = ANY($1)", [[marketId(720), marketId(721)]])).toEqual(["2"]);
  });
});

describe("tenant names", () => {
  const C1 = "00000000-0000-7000-8000-0000000000c1";
  const C2 = "00000000-0000-7000-8000-0000000000c2";
  const nameOf = (tenantId: string): Promise<string | null> => store.repositories.tenants.displayNameOf(tenantId);
  const named = (tenantId: string, name?: string): Promise<void> => store.transaction((repositories) => repositories.tenants.provision(tenantId, now, name));

  it("are stored with the registration, and a provisioning without a name takes none away", async () => {
    await named(C1.toUpperCase(), "Društvo Žabci 🐸");
    expect(await nameOf(C1)).toBe("Društvo Žabci 🐸");
    expect(await nameOf(C1.toUpperCase())).toBe("Društvo Žabci 🐸");

    await named(C1);
    expect(await nameOf(C1)).toBe("Društvo Žabci 🐸");
  });

  it("are added by TenantCreated to a tenant that its suspension registered", async () => {
    const suspension = { eventId: marketId(730), eventType: "si.chance.tenants.TenantSuspended.v1", tenantId: C2, correlationId: null, status: "suspended" as const, statusVersion: 1 };
    await new ChangeTenantStatus({ store, clock: new TestClock(now), logger }).execute(suspension);
    expect(await nameOf(C2)).toBeNull();

    await new ProvisionTenant({ store, clock: new TestClock(now), logger }).execute({ eventId: marketId(731), eventType: TENANT_CREATED_TYPE, tenantId: C2, correlationId: null, name: "Acme" });
    expect(await nameOf(C2)).toBe("Acme");
  });

  it("are added by a repeat of a TenantCreated that was handled before names were kept, once and with nothing else", async () => {
    const database = await freshDatabase("before_names");
    const shared = await mkdtemp(join(scratch, "shared-"));
    for (const name of SHARED_FILES.filter((file) => file !== "004_tenant_names.sql")) await copyFile(fileURLToPath(new URL(name, MIGRATIONS_DIRS.shared)), join(shared, name));
    await runMigrations(database, logger, { ...MIGRATIONS_DIRS, shared: pathToFileURL(`${shared}/`) });
    const upgraded = new PostgresStore(database, logger);
    const provisioning = new ProvisionTenant({ store: upgraded, clock: new TestClock(now), logger });
    const created = { eventId: marketId(732), eventType: TENANT_CREATED_TYPE, tenantId: C1, correlationId: null, name: "Acme" };
    // Without a name nothing touches the column, which is not there yet: this is what the version before did.
    expect(await provisioning.execute({ ...created, name: null })).toBe("provisioned");
    await runMigrations(database, logger);
    expect(await upgraded.repositories.tenants.displayNameOf(C1)).toBeNull();
    const rest = async () => (await database.query("SELECT (SELECT json_agg(i) FROM shared.inbox i) AS inbox, (SELECT count(*) FROM shared.outbox) AS outbox, created_at, status FROM shared.tenant_registry")).rows;
    const before = await rest();

    const results = await Promise.all([provisioning.execute(created), provisioning.execute(created)]);

    expect(results.sort()).toEqual(["duplicate", "named"]);
    expect(await upgraded.repositories.tenants.displayNameOf(C1)).toBe("Acme");
    expect(await provisioning.execute({ ...created, name: "Acme before" })).toBe("duplicate");
    expect(await upgraded.repositories.tenants.displayNameOf(C1)).toBe("Acme");
    expect(await rest()).toEqual(before);
  });

  it("are null for a tenant nobody registered and for text that is no tenant id", async () => {
    expect(await store.repositories.tenants.nameIfUnnamed("00000000-0000-7000-8000-0000000000fe", "Acme")).toBe(false);
    expect(await nameOf("00000000-0000-7000-8000-0000000000fe")).toBeNull();
    expect(await nameOf("acme")).toBeNull();
  });
});

describe("the share_links table", () => {
  const insert = (overrides: Record<string, unknown> = {}): Promise<unknown> => {
    const row = {
      id: randomUUID(),
      tenant_id: T1,
      market_id: marketId(1),
      token_hash: hashShareToken(randomUUID()),
      type: "everyone",
      emails: [],
      created_by: "admin-1",
      created_at: now,
      expires_at: null,
      revoked_at: null,
      ...overrides,
    };
    const names = Object.keys(row);
    return superuser.query(`INSERT INTO shared.share_links (${names.join(", ")}) VALUES (${names.map((_, i) => `$${i + 1}`).join(", ")})`, Object.values(row));
  };
  const addresses = (count: number): string[] => Array.from({ length: count }, (_, n) => `person${n}@example.test`);

  it("accepts a link of every type and the values at the edges", async () => {
    await register(T1);
    expect(await violation(insert())).toBe("none");
    expect(await violation(insert({ type: "members", expires_at: new Date(now.getTime() + 1), revoked_at: now }))).toBe("none");
    expect(await violation(insert({ type: "profiles", emails: addresses(1), created_by: "c".repeat(255) }))).toBe("none");
    expect(await violation(insert({ type: "profiles", emails: addresses(50) }))).toBe("none");
  });

  it.each([
    ["a hash that is stored already", { token_hash: "a".repeat(64) }, "23505:share_links_token_hash_key"],
    ["a token in place of its hash", { token_hash: "t".repeat(43) }, "23514:share_links_token_hash_format"],
    ["a hash in upper case, which no lookup would find", { token_hash: "A".repeat(64) }, "23514:share_links_token_hash_format"],
    ["an unknown type", { type: "friends" }, "23514:share_links_type_values"],
    ["a profiles link without addresses", { type: "profiles" }, "23514:share_links_emails_match_type"],
    ["a profiles link with 51 addresses", { type: "profiles", emails: addresses(51) }, "23514:share_links_emails_match_type"],
    ["addresses on a link for everyone", { emails: addresses(1) }, "23514:share_links_emails_match_type"],
    ["an address with an upper-case letter", { type: "profiles", emails: ["Ana@example.test"] }, "23514:share_links_emails_lower_case"],
    ["an empty creator", { created_by: "" }, "23514:share_links_created_by_length"],
    ["an expiry at the moment of creation", { expires_at: now }, "23514:share_links_expires_later"],
    ["a tenant that is not registered", { tenant_id: "00000000-0000-7000-8000-0000000000fe" }, "23503:share_links_tenant_id_fkey"],
  ])("refuses %s", async (_what, overrides, expected) => {
    await register(T1);
    await insert({ token_hash: "a".repeat(64) }).catch(() => undefined);
    expect(await violation(insert(overrides))).toBe(expected);
  });
});

describe("the store: share links", () => {
  const MARKET = marketId(1000);
  let lastLink = 1000;
  const linkOf = (tenantId: string, patch: Partial<ShareLink> = {}): ShareLink => ({
    id: marketId(++lastLink),
    tenantId,
    marketId: MARKET,
    tokenHash: hashShareToken(randomUUID()),
    type: "everyone",
    emails: [],
    createdBy: "admin-1",
    createdAt: now,
    expiresAt: null,
    revokedAt: null,
    ...patch,
  });
  const linksOf = async (tenantId: string) => {
    await register(tenantId);
    return (await store.forTenant(tenantId))!.repositories.shareLinks;
  };

  it("round-trips a link, and finds it by the hash of its token", async () => {
    const links = await linksOf(T1);
    const link = linkOf(T1, { type: "profiles", emails: ["ana@example.test", "žan@example.test"], expiresAt: new Date(now.getTime() + 86_400_000) });

    await links.insert(link);

    expect(await links.findById(link.id)).toEqual(link);
    expect(await store.repositories.shareLinkIndex.findByTokenHash(link.tokenHash)).toEqual(link);
    expect(await store.repositories.shareLinkIndex.findByTokenHash(hashShareToken("another token"))).toBeNull();
    expect(await links.findById("not-an-id")).toBeNull();
  });

  it("keeps the links of one tenant out of every call of another, also when both name the same market id", async () => {
    const [mine, theirs] = [await linksOf(T1), await linksOf(T2)];
    const link = linkOf(T1);
    await mine.insert(link);

    expect(await theirs.findById(link.id)).toBeNull();
    expect(await theirs.list({ marketId: MARKET, createdBy: null, limit: 100, beforeId: null })).toEqual([]);
    expect(await theirs.revoke(link.id, now)).toBe(false);
    await expect(theirs.insert(linkOf(T1))).rejects.toThrow("belongs to tenant");
    await expect(mine.exceededLimit(link, { active: 1, lastDay: 1 })).rejects.toThrow("inside a transaction");
    expect((await mine.findById(link.id))?.revokedAt).toBeNull();
  });

  it("lists the links of one market newest first, from a cursor, and only one creator's when asked", async () => {
    const links = await linksOf(T3);
    const [first, second, third] = [linkOf(T3), linkOf(T3, { createdBy: "trader-1" }), linkOf(T3)];
    for (const link of [second, third, first, linkOf(T3, { marketId: marketId(1999) })]) await links.insert(link);
    const ids = async (query: { createdBy?: string; limit?: number; beforeId?: string }): Promise<string[]> =>
      (await links.list({ marketId: MARKET, createdBy: null, limit: 10, beforeId: null, ...query })).map((link) => link.id);

    expect(await ids({})).toEqual([third.id, second.id, first.id]);
    expect(await ids({ limit: 2 })).toEqual([third.id, second.id]);
    expect(await ids({ beforeId: second.id })).toEqual([first.id]);
    expect(await ids({ createdBy: "trader-1" })).toEqual([second.id]);
  });

  it("revokes a link once: of five calls at the same time one gets true, and its time stays", async () => {
    const links = await linksOf(T1);
    const link = linkOf(T1);
    await links.insert(link);
    const times = [1, 2, 3, 4, 5].map((n) => new Date(now.getTime() + n));

    const answers = await Promise.all(times.map((at) => links.revoke(link.id, at)));

    expect(answers.filter(Boolean)).toHaveLength(1);
    expect((await links.findById(link.id))?.revokedAt).toEqual(times[answers.indexOf(true)]);
  });

  it("deletes the links of every tenant that ended more than 30 days ago, addresses included, and keeps the others", async () => {
    await superuser.query("DELETE FROM shared.share_links");
    const daysAgo = (days: number): Date => new Date(now.getTime() - days * 86_400_000);
    const createdAt = daysAgo(60);
    const listed = { type: "profiles", emails: ["ana@example.test"] } as const;
    const [first, second] = [await linksOf(T1), await linksOf(T2)];
    const gone = [
      linkOf(T1, { ...listed, createdAt, revokedAt: daysAgo(31) }),
      linkOf(T1, { ...listed, createdAt, expiresAt: daysAgo(31) }),
      // Revoked after it had expired: it ended at the expiry.
      linkOf(T1, { ...listed, createdAt, expiresAt: daysAgo(31), revokedAt: daysAgo(1) }),
      linkOf(T1, { ...listed, createdAt, expiresAt: daysAgo(-5), revokedAt: daysAgo(31) }),
    ];
    const kept = [
      linkOf(T1, { ...listed, createdAt }),
      linkOf(T1, { ...listed, createdAt, expiresAt: daysAgo(-5) }),
      linkOf(T1, { ...listed, createdAt, revokedAt: daysAgo(29) }),
      linkOf(T1, { ...listed, createdAt, expiresAt: daysAgo(29) }),
      linkOf(T1, { ...listed, createdAt, expiresAt: daysAgo(30) }),
    ];
    for (const link of [...gone, ...kept]) await first.insert(link);
    const elsewhere = linkOf(T2, { createdAt, revokedAt: daysAgo(31) });
    await second.insert(elsewhere);
    const relay = new OutboxRelay({ store, publisher: new MemoryEventPublisher(), clock: new TestClock(now), logger, pollMs: 50, streamMaxAgeMs: 30 * 86_400_000 });

    await relay.purgeIfDue();

    expect(await column("SELECT id::text AS v FROM shared.share_links ORDER BY id", [], superuser)).toEqual(kept.map(({ id }) => id));
    for (const { tokenHash } of [...gone, elsewhere]) expect(await store.repositories.shareLinkIndex.findByTokenHash(tokenHash)).toBeNull();
    expect(logger.lines.at(-1)).toEqual({ level: "info", message: "Deleted share links that ended long ago", fields: { purged: 5 } });
  });

  describe("under row-level security", () => {
    const ENDED = new Date(now.getTime() - 40 * 86_400_000);
    const CUTOFF = new Date(now.getTime() - 30 * 86_400_000).toISOString();
    /** Of each tenant one link that works and one that ended long ago, each with an address on its list. */
    let active: Record<"one" | "two", ShareLink>;
    let ended: Record<"one" | "two", ShareLink>;

    const idsIn = (links: Record<"one" | "two", ShareLink>): string[] => [links.one.id, links.two.id].sort();

    beforeEach(async () => {
      await superuser.query("DELETE FROM shared.share_links");
      const [one, two] = [await linksOf(T1), await linksOf(T2)];
      const listed = { type: "profiles", emails: ["ana@example.test"], createdAt: new Date(ENDED.getTime() - 1000) } as const;
      active = { one: linkOf(T1, listed), two: linkOf(T2, listed) };
      ended = { one: linkOf(T1, { ...listed, revokedAt: ENDED }), two: linkOf(T2, { ...listed, expiresAt: ENDED }) };
      for (const link of [active.one, ended.one]) await one.insert(link);
      for (const link of [active.two, ended.two]) await two.insert(link);
    });

    /** Runs a statement as the service's role with these settings of its transaction, takes it back and returns its rows. */
    async function under(settings: Record<string, string>, sql: string, params: unknown[] = []): Promise<Array<Record<string, unknown>>> {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        for (const [name, value] of Object.entries(settings)) await client.query("SELECT set_config($1, $2, true)", [name, value]);
        return (await client.query<Record<string, unknown>>(sql, params)).rows;
      } finally {
        await client.query("ROLLBACK");
        client.release();
      }
    }
    const idsUnder = async (settings: Record<string, string>, sql: string, params?: unknown[]): Promise<unknown[]> => (await under(settings, sql, params)).map((row) => row["id"]).sort();

    const ALL = "SELECT id FROM shared.share_links";
    const REVOKE_ALL = "UPDATE shared.share_links SET revoked_at = now() RETURNING id";
    const DELETE_ALL = "DELETE FROM shared.share_links RETURNING id";
    const INSERT_FOR = `INSERT INTO shared.share_links (id, tenant_id, market_id, token_hash, type, created_by, created_at)
                        VALUES ('${marketId(1998)}', $1, '${MARKET}', '${"c".repeat(64)}', 'everyone', 'admin-1', now()) RETURNING id`;
    const DENIED = { code: "42501" };

    it("is on for the share links and for no other table, and holds the role though it owns them", async () => {
      const locked = "SELECT oid::regclass::text AS v FROM pg_class WHERE relrowsecurity AND relforcerowsecurity";
      expect(await column(locked)).toEqual(["shared.share_links"]);
      expect(await column("SELECT row_security_active('shared.share_links')::text AS v")).toEqual(["true"]);
      expect(await column("SELECT row_security_active('shared.share_links')::text AS v", [], superuser)).toEqual(["false"]);
    });

    // The statements of the version before are like that: during a rollout it finds no link and makes none.
    it.each<[string, Record<string, string>]>([
      ["no scope", {}],
      ["the empty settings an earlier transaction leaves", { "app.tenant_id": "", "app.share_token_hash": "", "app.links_ended_before": "", "app.share_links_made_by": "" }],
    ])("shows nothing and lets nothing be written with %s", async (_what, settings) => {
      expect(await under(settings, ALL)).toEqual([]);
      expect(await under(settings, "SELECT id FROM shared.share_links WHERE token_hash = $1", [active.one.tokenHash])).toEqual([]);
      expect(await under(settings, REVOKE_ALL)).toEqual([]);
      expect(await under(settings, DELETE_ALL)).toEqual([]);
      await expect(under(settings, INSERT_FOR, [T1])).rejects.toMatchObject(DENIED);
    });

    it("shows and changes only the links of the tenant in scope, though the statement has no condition", async () => {
      const scope = { "app.tenant_id": T1 };
      const own = [active.one.id, ended.one.id].sort();
      for (const statement of [ALL, REVOKE_ALL, DELETE_ALL]) expect(await idsUnder(scope, statement)).toEqual(own);
      expect(await idsUnder(scope, `${ALL} WHERE id = $1`, [active.two.id])).toEqual([]);
      expect(await under(scope, INSERT_FOR, [T1])).toHaveLength(1);
    });

    it("lets no link be put into another tenant or moved there", async () => {
      const scope = { "app.tenant_id": T1 };
      await expect(under(scope, INSERT_FOR, [T2])).rejects.toMatchObject(DENIED);
      await expect(under(scope, "UPDATE shared.share_links SET tenant_id = $1", [T2])).rejects.toMatchObject(DENIED);
    });

    it("shows the holder of a token one link, to read and to do nothing else with", async () => {
      const scope = { "app.share_token_hash": active.two.tokenHash };
      expect(await idsUnder(scope, ALL)).toEqual([active.two.id]);
      expect(await under(scope, REVOKE_ALL)).toEqual([]);
      expect(await under(scope, DELETE_ALL)).toEqual([]);
      await expect(under(scope, INSERT_FOR, [T2])).rejects.toMatchObject(DENIED);
      // The hash of no link shows none.
      expect(await under({ "app.share_token_hash": hashShareToken("another token") }, ALL)).toEqual([]);
    });

    it("shows the links one person made in all tenants, to count them and to do nothing else with", async () => {
      const scope = { "app.share_links_made_by": "admin-1" };
      expect(await idsUnder(scope, ALL)).toEqual([...idsIn(active), ...idsIn(ended)].sort());
      expect(await under({ "app.share_links_made_by": "admin-2" }, ALL)).toEqual([]);
      expect(await under(scope, REVOKE_ALL)).toEqual([]);
      expect(await under(scope, DELETE_ALL)).toEqual([]);
      await expect(under(scope, INSERT_FOR, [T1])).rejects.toMatchObject(DENIED);
    });

    it("lets the cleanup delete the ended links of all tenants, and hides the others and their addresses from it", async () => {
      const scope = { "app.links_ended_before": CUTOFF };
      expect(await idsUnder(scope, ALL)).toEqual(idsIn(ended));
      expect(await under(scope, "SELECT emails FROM shared.share_links WHERE id = ANY($1::uuid[])", [idsIn(active)])).toEqual([]);
      expect(await idsUnder(scope, DELETE_ALL)).toEqual(idsIn(ended));
      expect(await under(scope, REVOKE_ALL)).toEqual([]);
      await expect(under(scope, INSERT_FOR, [T1])).rejects.toMatchObject(DENIED);
    });

    // set_config and the policy are in one statement, and the policy has to be checked second. These settings push the
    // planner towards every other way of reading the table and of joining.
    it.each([
      "enable_nestloop=off",
      "enable_nestloop=off -c enable_indexscan=off -c enable_bitmapscan=off -c enable_indexonlyscan=off",
      "enable_seqscan=off -c enable_material=off",
      "enable_seqscan=off -c enable_indexscan=off",
      "enable_hashjoin=off -c enable_mergejoin=off -c enable_sort=off",
      "debug_parallel_query=on -c parallel_setup_cost=0 -c parallel_tuple_cost=0 -c min_parallel_table_scan_size=0",
    ])("finds the link of a token and the links of a tenant however the planner reads the table: %s", async (options) => {
      const uri = serviceUri();
      uri.searchParams.set("options", `-c ${options}`);
      const steered = createPool(uri.toString(), 1, logger);
      extraPools.push(steered);
      const other = new PostgresStore(steered, logger);
      const { shareLinks } = (await other.forTenant(T1))!.repositories;

      expect(await other.repositories.shareLinkIndex.findByTokenHash(active.two.tokenHash)).toEqual(active.two);
      expect(await shareLinks.findById(active.one.id)).toEqual(active.one);
      expect(await shareLinks.findById(active.two.id)).toBeNull();
      expect((await shareLinks.list({ marketId: MARKET, createdBy: null, limit: 10, beforeId: null })).map(({ id }) => id)).toEqual([ended.one.id, active.one.id]);
    });

    it("keeps the scopes of one transaction apart, and commits link and event together", async () => {
      const tenant = (await store.forTenant(T1))!;
      const made = linkOf(T1);
      const event = { id: marketId(1997), aggregateId: MARKET, subject: "s", type: "t", payload: {} as never, createdAt: now };

      await tenant.transaction(async ({ shareLinks, shareLinkIndex, outbox }) => {
        await shareLinks.insert(made);
        await outbox.add(event);
        // By its token a link of another tenant is found here too, and that opens nothing else of the tenant.
        expect((await shareLinkIndex.findByTokenHash(active.two.tokenHash))?.id).toBe(active.two.id);
        expect(await shareLinks.findById(active.two.id)).toBeNull();
        expect(await shareLinks.revoke(active.two.id, now)).toBe(false);
        expect(await shareLinks.revoke(active.one.id, now)).toBe(true);
      });

      expect(await tenant.repositories.shareLinks.findById(made.id)).toEqual(made);
      expect((await tenant.repositories.shareLinks.findById(active.one.id))?.revokedAt).toEqual(now);
      expect(await column("SELECT id::text AS v FROM shared.outbox WHERE id = $1", [event.id])).toEqual([event.id]);
      expect(await column("SELECT revoked_at::text AS v FROM shared.share_links WHERE id = $1", [active.two.id], superuser)).toEqual([null]);
    });

    it("leaves nothing of a scope to the next user of the connection, whatever ended the transaction", async () => {
      const single = namedPool("one-connection", 1);
      const over = new PostgresStore(single, logger);
      const tenant = (await over.forTenant(T1))!;
      const left = async () =>
        (await single.query("SELECT count(*)::int AS links, concat(current_setting('app.tenant_id', true), current_setting('app.share_token_hash', true), current_setting('app.links_ended_before', true), current_setting('app.share_links_made_by', true)) AS scope FROM shared.share_links")).rows;
      const uses: Array<() => Promise<unknown>> = [
        () => over.repositories.shareLinkIndex.findByTokenHash(active.one.tokenHash),
        () => tenant.repositories.shareLinks.findById(active.one.id),
        () => tenant.repositories.shareLinks.insert(linkOf(T1)),
        () => tenant.repositories.shareLinks.insert(active.one).catch((error: { code?: string }) => expect(error.code).toBe("23505")),
        () => tenant.transaction(({ shareLinks }) => shareLinks.revoke(active.one.id, now)),
        () => tenant.transaction(async ({ shareLinks }) => { await shareLinks.revoke(active.one.id, now); throw new Error("too late"); }).catch(() => undefined),
        () => over.repositories.shareLinkIndex.purgeEnded(ENDED),
        () => tenant.transaction(({ shareLinks }) => shareLinks.exceededLimit(active.one, { active: 20, lastDay: 50 })),
      ];
      for (const use of uses) {
        await use();
        expect(await left(), use.toString()).toEqual([{ links: 0, scope: "" }]);
      }
    });

    it("mixes nothing up when two tenants and a token share two connections", async () => {
      const over = new PostgresStore(namedPool("two-connections", 2), logger);
      const [one, two] = [(await over.forTenant(T1))!.repositories.shareLinks, (await over.forTenant(T2))!.repositories.shareLinks];
      const query = { marketId: MARKET, createdBy: null, limit: 10, beforeId: null };

      const answers = await Promise.all(
        Array.from({ length: 30 }, async () => [
          (await one.list(query)).map(({ tenantId }) => tenantId),
          (await two.list(query)).map(({ tenantId }) => tenantId),
          (await over.repositories.shareLinkIndex.findByTokenHash(active.two.tokenHash))?.id,
        ]),
      );

      for (const answer of answers) expect(answer).toEqual([[T1, T1], [T2, T2], active.two.id]);
    });

    it("takes one statement to read links, as without it, and one more to write them inside a transaction", async () => {
      const statements: string[] = [];
      class Noting extends pg.Client {
        override query(...args: unknown[]): never {
          statements.push(String(args[0]));
          return (super.query as (...all: unknown[]) => never)(...args);
        }
      }
      const noting = new pg.Pool({ connectionString: serviceUri().toString(), max: 1, Client: Noting });
      extraPools.push(noting);
      const over = new PostgresStore(noting, logger);
      const tenant = (await over.forTenant(T1))!;
      const costOf = async (work: () => Promise<unknown>): Promise<number> => {
        statements.length = 0;
        await work();
        return statements.length;
      };

      expect(await costOf(() => over.repositories.shareLinkIndex.findByTokenHash(active.one.tokenHash))).toBe(1);
      expect(await costOf(() => tenant.repositories.shareLinks.findById(active.one.id))).toBe(1);
      expect(await costOf(() => tenant.repositories.shareLinks.list({ marketId: MARKET, createdBy: null, limit: 10, beforeId: null }))).toBe(1);
      // BEGIN, the scope, the UPDATE and COMMIT.
      expect(await costOf(() => tenant.transaction(({ shareLinks }) => shareLinks.revoke(active.one.id, now)))).toBe(4);
    });

    it("makes a dump by the service's role fail rather than leave the links out", async () => {
      // pg_dump turns it off, so that a policy raises an error where it would hide rows.
      await expect(under({ row_security: "off" }, ALL)).rejects.toMatchObject(DENIED);
    });

    it("is missed at the start by a role it does not hold: one warning, and the start goes on", async () => {
      const [held, exempt] = [new RecordingLogger(), new RecordingLogger()];

      await runMigrations(pool, held);
      await runMigrations(superuser, exempt);

      expect(held.lines).toEqual([]);
      expect(exempt.lines).toEqual([
        { level: "warn", fields: { table: "shared.share_links" }, message: "Row-level security does not hold the database role, so only the queries keep the share links of the tenants apart" },
      ]);
    });
  });
});

describe("sharing over PostgreSQL", () => {
  const D1 = "00000000-0000-7000-8000-0000000000d1";
  const D2 = "00000000-0000-7000-8000-0000000000d2";
  const [admin, stranger] = [actor("admin-1", "tenant-admin", D1), actor("admin-1", "tenant-admin", D2)];
  let lastId = 2000;

  // The links of a day count for a person, whatever test made them.
  beforeEach(() => superuser.query("DELETE FROM shared.share_links"));

  function services(over: Store = store) {
    const deps = { store: over, clock: new TestClock(now), ids: { newId: (): string => marketId(++lastId) }, logger };
    return {
      create: new CreateMarket(deps, LIMITS),
      open: new OpenMarket(deps, new FinishOpening({ ...deps, funding: new FakeFundingClient("funded") })),
      share: new CreateShareLink({ ...deps, tokens: randomShareTokens }, LIMITS),
      list: new ListShareLinks(deps),
      revoke: new RevokeShareLink(deps),
      lookup: new LookupSharedMarket(deps),
      admit: new AdmitShareLink(deps),
    };
  }

  async function sharedMarket(app: ReturnType<typeof services>): Promise<Market> {
    for (const [tenantId, name] of [[D1, "Acme"], [D2, "Globex"]] as const) await store.transaction((repositories) => repositories.tenants.provision(tenantId, now, name));
    const { id } = await app.create.execute({ actor: admin, ...TERMS, sharing: { whoMayShare: "admins", linkTypes: ["everyone", "profiles"] } });
    return (await app.open.execute({ actor: admin, marketId: id })).market;
  }

  const eventsOf = (id: string): Promise<string[]> => column("SELECT type AS v FROM shared.outbox WHERE aggregate_id = $1 AND type LIKE '%ShareLink%' ORDER BY id", [id]);

  it("stores the policy of a market with it, and keeps it through the transitions", async () => {
    const market = await sharedMarket(services());

    const stored = await (await store.forTenant(D1))!.repositories.markets.findById(market.id);

    expect(stored).toMatchObject({ status: "open", sharing: { whoMayShare: "admins", linkTypes: ["profiles", "everyone"] } });
  });

  it("takes a link from its making to its end: made, opened, admitted, revoked, opening nothing", async () => {
    const app = services();
    const market = await sharedMarket(app);

    const { token, link } = await app.share.execute({ actor: admin, marketId: market.id, type: "everyone" });
    expect(await app.lookup.execute({ token, visitor: null })).toMatchObject({ market: { id: market.id }, organization: { alias: D1, name: "Acme" }, next: ["sign_in"] });
    expect(await app.admit.execute({ token, userEmail: null, emailVerified: false })).toEqual({ decision: "join", linkType: "everyone", tenantId: D1, marketId: market.id });

    const revocation = { actor: admin, marketId: market.id, linkId: link.id };
    await Promise.all([app.revoke.execute(revocation), app.revoke.execute(revocation)]);
    await expect(app.lookup.execute({ token, visitor: null })).rejects.toMatchObject({ kind: "not_found" });
    await expect(app.admit.execute({ token, userEmail: null, emailVerified: false })).rejects.toMatchObject({ kind: "not_found" });
    // Two calls revoked it, and there is one event of it.
    expect(await eventsOf(market.id)).toEqual(["si.chance.markets.ShareLinkCreated.v1", "si.chance.markets.ShareLinkRevoked.v1"]);
  });

  it("lets no more than 20 active links of one person to a market through, however many are asked for at once", async () => {
    const app = services();
    const market = await sharedMarket(app);
    const share = (by = admin) => app.share.execute({ actor: by, marketId: market.id, type: "everyone" });
    // A revoked link takes no room.
    const { link } = await share();
    await app.revoke.execute({ actor: admin, marketId: market.id, linkId: link.id });

    const answers = await Promise.allSettled(Array.from({ length: 40 }, () => share()));

    expect(answers.filter(({ status }) => status === "fulfilled")).toHaveLength(20);
    for (const answer of answers) if (answer.status === "rejected") expect(answer.reason).toMatchObject({ kind: "conflict", code: "too_many_share_links" });
    expect(await column("SELECT count(*)::text AS v FROM shared.share_links WHERE market_id = $1 AND revoked_at IS NULL", [market.id], superuser)).toEqual(["20"]);
    expect((await eventsOf(market.id)).filter((type) => type.includes("ShareLinkCreated"))).toHaveLength(21);
    await expect(share(actor("admin-2", "tenant-admin", D1))).resolves.toBeDefined();
  });

  it("lets no more than 50 links of one person through in a day, revoked ones and those of other markets and organizations included, also at once in two Pods", async () => {
    const pods = [services(), services(new PostgresStore(namedPool("second-pod-links", 4), logger))] as const;
    const [app] = pods;
    const market = await sharedMarket(app);
    const abroad = await app.create.execute({ actor: stranger, ...TERMS, sharing: { whoMayShare: "admins", linkTypes: ["everyone"] } });
    await app.open.execute({ actor: stranger, marketId: abroad.id });
    const targets = [{ actor: admin, marketId: market.id }, { actor: stranger, marketId: abroad.id }] as const;
    for (let round = 1; round <= 45; round += 1) {
      const target = targets[round % 2]!;
      const { link } = await app.share.execute({ ...target, type: "everyone" });
      await app.revoke.execute({ ...target, linkId: link.id });
    }

    const answers = await Promise.allSettled(Array.from({ length: 16 }, (_, n) => pods[n % 2]!.share.execute({ ...targets[(n >> 1) % 2]!, type: "everyone" })));

    expect(answers.filter(({ status }) => status === "fulfilled")).toHaveLength(5);
    for (const answer of answers) if (answer.status === "rejected") expect(answer.reason).toMatchObject({ kind: "too_many", code: "share_link_limit_reached", retryAfterSeconds: 86_400 });
    await expect(app.share.execute({ actor: actor("admin-2", "tenant-admin", D1), marketId: market.id, type: "everyone" })).resolves.toBeDefined();
    await superuser.query("UPDATE shared.share_links SET created_at = created_at - interval '24 hours'");
    await expect(app.share.execute({ ...targets[0], type: "everyone" })).resolves.toBeDefined();
  });

  it("lets no more than 50 new markets of one organization through in a day, also at once in two Pods", async () => {
    const pods = [store, new PostgresStore(namedPool("second-pod-markets", 4), logger)] as const;
    // Two organizations of its own: the other tests of this group make markets too.
    const [E1, E2] = [marketId(8001), marketId(8002)];
    for (const tenantId of [E1, E2]) await register(tenantId);
    const create = (over: Store, at = now, by = actor("admin-1", "tenant-admin", E1)) =>
      new CreateMarket({ store: over, clock: new TestClock(at), ids: { newId: () => uuidv7({ msecs: at.getTime() }) }, logger }, LIMITS).execute({ actor: by, ...TERMS });
    const refused = { kind: "too_many", code: "market_limit_reached" };
    // The first is a day old by then and the second is not.
    await create(store, new Date(now.getTime() - DAY_MS));
    await create(store, new Date(now.getTime() - DAY_MS + 1));
    for (let n = 2; n <= 45; n += 1) await create(store);

    const answers = await Promise.allSettled(Array.from({ length: 16 }, (_, n) => create(pods[n % 2]!)));

    expect(answers.filter(({ status }) => status === "fulfilled")).toHaveLength(5);
    for (const answer of answers) if (answer.status === "rejected") expect(answer.reason).toMatchObject({ ...refused, retryAfterSeconds: 1 });
    await expect(create(store, now, actor("admin-1", "tenant-admin", E2))).resolves.toBeDefined();
    const later = new Date(now.getTime() + 1);
    await expect(create(store, later)).resolves.toBeDefined();
    await expect(create(store, later)).rejects.toMatchObject({ ...refused, retryAfterSeconds: 86_400 });
  });

  it("counts by an index, both the links of a person and the markets of an organization", async () => {
    await sharedMarket(services());
    const links = await withoutSeqScan("EXPLAIN SELECT created_at FROM shared.share_links WHERE created_by = 'admin-1' AND created_at > now() ORDER BY created_at DESC LIMIT 1 OFFSET 49");
    expect(links).toContain("Index Scan Backward using share_links_made_by_idx");
    expect(links).not.toContain("Sort");
    const markets = await withoutSeqScan(`EXPLAIN SELECT created_at FROM "${tenantSchemaName(D1)}".markets WHERE id >= '${marketId(1)}' ORDER BY id DESC LIMIT 1 OFFSET 49`);
    expect(markets).toContain("markets_pkey");
  });

  it("goes on showing the market of a suspended organization, and offers a join or a trade only once it is active again", async () => {
    const app = services();
    const market = await sharedMarket(app);
    const { token } = await app.share.execute({ actor: admin, marketId: market.id, type: "everyone" });
    const nextOf = async (tenantId: string) =>
      (await app.lookup.execute({ token, visitor: { tenantId, role: "trader", email: null, emailVerified: false } })).next;

    await store.transaction((repositories) => repositories.tenants.applyStatus(D1, "suspended", 1));
    expect([await nextOf(D1), await nextOf(D2)]).toEqual([[], []]);

    await store.transaction((repositories) => repositories.tenants.applyStatus(D1, "active", 2));
    expect([await nextOf(D1), await nextOf(D2)]).toEqual([["trade"], ["join"]]);
  });

  it("gives an admin of another organization no way to a market's links, whose ids and market id are known to them", async () => {
    const app = services();
    const market = await sharedMarket(app);
    const { token, link } = await app.share.execute({ actor: admin, marketId: market.id, type: "everyone" });

    await expect(app.share.execute({ actor: stranger, marketId: market.id, type: "everyone" })).rejects.toMatchObject({ kind: "not_found" });
    await expect(app.list.execute({ actor: stranger, marketId: market.id })).rejects.toMatchObject({ kind: "not_found" });
    await expect(app.revoke.execute({ actor: stranger, marketId: market.id, linkId: link.id })).rejects.toMatchObject({ kind: "not_found" });

    expect((await app.list.execute({ actor: admin, marketId: market.id })).items).toMatchObject([{ id: link.id, status: "active" }]);
    await expect(app.lookup.execute({ token, visitor: null })).resolves.toBeDefined();
  });

  it("writes link and event together: without room for the event there is no link", async () => {
    const market = await sharedMarket(services());
    const app = services(failingOutboxFor(store, market.id));

    await expect(app.share.execute({ actor: admin, marketId: market.id, type: "everyone" })).rejects.toThrow("store error");

    expect(await column("SELECT id::text AS v FROM shared.share_links WHERE market_id = $1", [market.id], superuser)).toEqual([]);
    expect(await eventsOf(market.id)).toEqual([]);
  });

  it("keeps the token out of every table and the hash and the addresses out of the outbox", async () => {
    const app = services();
    const market = await sharedMarket(app);

    const { token } = await app.share.execute({ actor: admin, marketId: market.id, type: "profiles", emails: ["ana@example.test"] });

    const rowsWith = (table: string, text: string): Promise<string[]> => column(`SELECT count(*)::text AS v FROM ${table} AS t WHERE position($1 in t::text) > 0`, [text], superuser);
    for (const table of await tablesIn("shared")) expect(await rowsWith(`shared.${table}`, token), table).toEqual(["0"]);
    expect(await rowsWith("shared.share_links", hashShareToken(token))).toEqual(["1"]);
    for (const secret of [hashShareToken(token), "ana@example.test"]) expect(await rowsWith("shared.outbox", secret)).toEqual(["0"]);
  });
});
