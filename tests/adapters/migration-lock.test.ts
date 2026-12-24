import { describe, expect, it } from "vitest";
import { MIGRATIONS_DIRS, migrateTenantSchema, provisionTenantSchema, readMigrationFiles } from "../../src/adapters/postgres/migrate.js";
import { PostgresStore } from "../../src/adapters/postgres/postgres-store.js";
import { tenantSchemaName } from "../../src/domain/tenant.js";
import { TenantNotReady } from "../../src/usecases/errors.js";
import { RecordingLogger } from "../support/fakes.js";

const TENANT = "00000000-0000-7000-8000-000000000001";

type Db = Parameters<typeof provisionTenantSchema>[0];

/** A connection to an empty database on which every statement that `refuses` picks fails with `failure`. */
function connectionThatRefuses(refuses: (sql: string) => boolean, failure: Error) {
  const statements: string[] = [];
  const query = (sql: string): Promise<{ rows: never[] }> => {
    statements.push(sql);
    return refuses(sql) ? Promise.reject(failure) : Promise.resolve({ rows: [] });
  };
  return { db: { query } as unknown as Db, statements };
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
    // Waiting for the migration lock itself is not limited.
    expect(statements.findIndex((sql) => sql.includes("pg_advisory_xact_lock"))).toBeLessThan(limits[0]!);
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

describe("the first use of a tenant", () => {
  type Pool = ConstructorParameters<typeof PostgresStore>[0];

  /** A pool on which the tenant is registered with the scripts in `ledger`; it notes what checked-out connections run. */
  function poolWith(ledger: { version: string; checksum: string }[], refuses: (sql: string) => Error | null = () => null) {
    const onConnections: string[] = [];
    const answer = (sql: string) => {
      const refusal = refuses(sql);
      if (refusal !== null) return Promise.reject(refusal);
      if (sql.includes("schema_migrations") && sql.startsWith("SELECT")) return Promise.resolve({ rows: ledger, rowCount: ledger.length });
      return Promise.resolve({ rows: sql.includes("shared.tenants") ? [{}] : [], rowCount: 1 });
    };
    const connection = {
      query: (sql: string) => (onConnections.push(sql), answer(sql)),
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
