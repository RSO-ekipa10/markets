import { EventEmitter } from "node:events";
import type pg from "pg";
import { describe, expect, it } from "vitest";
import { createMigrationPool, createPool } from "../../src/adapters/postgres/postgres-store.js";

// Offline: pg's pool connects at the first query only.
const NOWHERE = "postgres://nobody@127.0.0.1:1/none";

describe("a connection of the pool", () => {
  it.each([
    ["the service", () => createPool(NOWHERE, 1)],
    ["the migrations", () => createMigrationPool(NOWHERE)],
  ])("may fail while nobody else listens to it without ending the process (%s)", async (_name, create) => {
    const pool = create();
    const connection = new EventEmitter() as pg.PoolClient;
    pool.emit("connect", connection);

    expect(() => connection.emit("error", new Error("the server went away"))).not.toThrow();
    // A second one too: pool.query() listens to the first only.
    expect(() => connection.emit("error", new Error("and again"))).not.toThrow();
    await pool.end();
  });
});
