import { describe, expect, it, vi } from "vitest";
import { MIGRATIONS_DIRS, migrateTenantSchema, provisionTenantSchema, readMigrationFiles, runMigrations } from "../../src/adapters/postgres/migrate.js";
import { PostgresStore } from "../../src/adapters/postgres/postgres-store.js";
import { tenantSchemaName } from "../../src/domain/tenant.js";
import { TenantNotReady } from "../../src/usecases/errors.js";
import { RecordingLogger } from "../support/fakes.js";

const TENANT = "00000000-0000-7000-8000-000000000001";

type Db = Parameters<typeof provisionTenantSchema>[0];

/** A statement may come with a time limit of its own, as an object. */
type Statement = string | { text: string; values?: unknown[]; query_timeout?: number };
const textOf = (statement: Statement): string => (typeof statement === "string" ? statement : statement.text);

/** A connection to an empty database on which every statement that `refuses` picks fails with `failure`. */
function connectionThatRefuses(refuses: (sql: string) => boolean, failure: Error) {
  const statements: string[] = [];
  const limits: (number | undefined)[] = [];
  const query = (statement: Statement): Promise<{ rows: never[] }> => {
    const sql = textOf(statement);
    statements.push(sql);
    limits.push(typeof statement === "string" ? undefined : statement.query_timeout);
    return refuses(sql) ? Promise.reject(failure) : Promise.resolve({ rows: [] });
  };
  return { db: { query } as unknown as Db, statements, limits };
}

const provision = (db: Db): Promise<string[]> => provisionTenantSchema(db, TENANT, new Date(0), new RecordingLogger());

describe("the lock timeout of a migration", () => {
  it("is set, in milliseconds and for the transaction only, before every script runs", async () => {
    const scripts = (await readMigrationFiles(MIGRATIONS_DIRS.tenant)).map((script) => script.sql);
    const { db, statements } = connectionThatRefuses(() => false, new Error("unused"));
    await provision(db);

    const limits = statements.flatMap((sql, at) => (sql === "SET LOCAL lock_timeout = 2000" ? [at] : []));
    expect(limits).toHaveLength(scripts.length);
    scripts.forEach((sql, index) => expect(statements.indexOf(sql)).toBeGreaterThan(limits[index]!));
    // The wait for the migration lock has a limit of its own.
    expect(statements.findIndex((sql) => sql.includes("pg_advisory_xact_lock"))).toBeLessThan(limits[0]!);
  });

  it("is not the limit of the wait for the migration lock, which outlasts the pool's in the server and in pg", async () => {
    const { db, statements, limits } = connectionThatRefuses(() => false, new Error("unused"));
    await provision(db);

    const wait = statements.findIndex((sql) => sql.includes("pg_advisory_xact_lock"));
    expect(statements.slice(0, wait)).toEqual(["SET LOCAL statement_timeout = 20000"]);
    expect(new Set(limits.slice(wait))).toEqual(new Set([21_000]));
  });

  it("names the file and the schema when a script does not get its lock", async () => {
    const refusal = Object.assign(new Error("canceling statement due to lock timeout"), { code: "55P03" });
    const { db } = connectionThatRefuses((sql) => sql.includes("CREATE TABLE markets"), refusal);

    await expect(provision(db)).rejects.toMatchObject({
      message: `Migration 001_init.sql of schema ${tenantSchemaName(TENANT)} did not get a lock within 2000 ms, because another transaction holds it; nothing of it was kept`,
      cause: refusal,
    });
  });

  it("leaves any other failure of a script as it is", async () => {
    const failure = Object.assign(new Error("syntax error"), { code: "42601" });
    const { db } = connectionThatRefuses((sql) => sql.includes("CREATE TABLE markets"), failure);

    await expect(provision(db)).rejects.toBe(failure);
  });
});

describe("a run over all tenants", () => {
  type Pool = Parameters<typeof runMigrations>[0];
  const SCHEMAS = ["tenant_a", "tenant_b", "tenant_c"];
  /** The first statement of every tenant's turn. */
  const readsLedgerOf = (schema: string): string => `SELECT version, checksum FROM "${schema}".schema_migrations`;

  /** A pool with three registered tenants, on which `failureOf` may refuse a statement; the search path tells whose turn it is. */
  function poolWithTenants(failureOf: (sql: string, schema: string) => Error | null) {
    let schema = "";
    const statements: string[] = [];
    const release = vi.fn();
    const connection = {
      query: (sql: string, values: string[] = []) => {
        statements.push(sql);
        schema = SCHEMAS.find((name) => sql === readsLedgerOf(name)) ?? schema;
        const failure = failureOf(sql, schema);
        if (failure !== null) return Promise.reject(failure);
        return Promise.resolve({ rows: sql.startsWith("SELECT schema_name") ? SCHEMAS.map((name) => ({ schema: name, there: true })) : [], rowCount: values.length });
      },
      on: () => connection,
      removeListener: () => connection,
      release,
    };
    return { pool: { connect: () => Promise.resolve(connection) } as unknown as Pool, statements, release };
  }
  const migrated = (logger: RecordingLogger): unknown[] => [
    ...new Set(logger.lines.filter(({ message }) => message === "Applied a migration").map(({ fields }) => (fields as { schema: string }).schema)),
  ];

  it("migrates the others when one tenant's script fails, and fails only then", async () => {
    const failure = Object.assign(new Error("column exists already"), { code: "42701" });
    const { pool, statements } = poolWithTenants((sql, schema) => (schema === "tenant_a" && sql.includes("CREATE TABLE markets") ? failure : null));
    const logger = new RecordingLogger();

    await expect(runMigrations(pool, logger)).rejects.toBe(failure);

    expect(migrated(logger)).toEqual(["shared", "tenant_b", "tenant_c"]);
    expect(statements.at(-1)).toContain("pg_advisory_unlock");
  });

  it("goes to no other tenant once the connection is lost", async () => {
    let lost = false;
    const { pool, statements } = poolWithTenants((sql, schema) => {
      lost ||= schema === "tenant_a" && sql.includes("CREATE TABLE markets");
      return lost ? new Error("Connection terminated unexpectedly") : null;
    });

    await expect(runMigrations(pool, new RecordingLogger())).rejects.toThrow("Connection terminated unexpectedly");

    expect(statements).toContain(readsLedgerOf("tenant_a"));
    expect(statements).not.toContain(readsLedgerOf("tenant_b"));
  });

  it("asks a server that went silent nothing more, not even for the lock, and closes the connection", async () => {
    const silence = new Error("Query read timeout");
    const { pool, statements, release } = poolWithTenants((sql, schema) => (schema === "tenant_a" && sql.includes("CREATE TABLE markets") ? silence : null));

    await expect(runMigrations(pool, new RecordingLogger())).rejects.toBe(silence);

    expect(statements.at(-1)).toContain("CREATE TABLE markets");
    expect(release.mock.calls).toEqual([[silence]]);
  });

  it("ends after the tenant it is at when it is told to", async () => {
    const stopping = new AbortController();
    const { pool } = poolWithTenants((_sql, schema) => {
      if (schema === "tenant_a") stopping.abort();
      return null;
    });

    const report = await runMigrations(pool, new RecordingLogger(), MIGRATIONS_DIRS, stopping.signal);

    expect(Object.keys(report.tenants)).toEqual(["tenant_a"]);
  });
});

describe("the first use of a tenant", () => {
  type Pool = ConstructorParameters<typeof PostgresStore>[0];

  /** A pool on which the tenant is registered with the scripts in `ledger`; it notes what checked-out connections run. */
  function poolWith(ledger: { version: string; checksum: string }[], refuses: (sql: string) => Error | null = () => null) {
    const onConnections: string[] = [];
    const answer = (sql: string) => {
      const refusal = refuses(sql);
      if (refusal !== null) return Promise.reject(refusal);
      if (sql.includes("FROM shared.tenant_registry")) return Promise.resolve({ rows: [{ there: true }], rowCount: 1 });
      if (sql.includes("schema_migrations") && sql.startsWith("SELECT")) return Promise.resolve({ rows: ledger, rowCount: ledger.length });
      return Promise.resolve({ rows: [], rowCount: 1 });
    };
    const connection = {
      query: (statement: Statement) => (onConnections.push(textOf(statement)), answer(textOf(statement))),
      on: () => connection,
      once: () => connection,
      off: () => connection,
      removeListener: () => connection,
      release: () => undefined,
    };
    return { pool: { query: answer, connect: () => Promise.resolve(connection) } as unknown as Pool, onConnections };
  }

  it("does not queue for the migration lock when its schema has every script", async () => {
    const { pool, onConnections } = poolWith(await readMigrationFiles(MIGRATIONS_DIRS.tenant));

    expect(await migrateTenantSchema(pool, TENANT, new RecordingLogger())).toEqual([]);
    expect(onConnections).toEqual([]);
  });

  it("applies what is missing under the migration lock", async () => {
    const [first, ...missing] = await readMigrationFiles(MIGRATIONS_DIRS.tenant);
    const { pool, onConnections } = poolWith([first!]);

    expect(await migrateTenantSchema(pool, TENANT, new RecordingLogger())).toEqual(missing.map((script) => script.version));
    expect(onConnections.findIndex((sql) => sql.includes("pg_advisory_xact_lock"))).toBeGreaterThan(-1);
  });

  it("asks the caller to come back when a missing script does not get its lock", async () => {
    const [first, second] = await readMigrationFiles(MIGRATIONS_DIRS.tenant);
    const refusal = Object.assign(new Error("canceling statement due to lock timeout"), { code: "55P03" });
    const { pool } = poolWith([first!], (sql) => (sql === second!.sql ? refusal : null));

    await expect(new PostgresStore(pool, new RecordingLogger()).forTenant(TENANT)).rejects.toBeInstanceOf(TenantNotReady);
  });
});
