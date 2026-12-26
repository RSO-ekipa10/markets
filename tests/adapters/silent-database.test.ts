import { createServer } from "node:net";
import type { AddressInfo, Server, Socket } from "node:net";
import type pg from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PostgresStore, createPool } from "../../src/adapters/postgres/postgres-store.js";
import { databaseUnavailable } from "../../src/adapters/postgres/unavailable.js";

const TENANT = "00000000-0000-7000-8000-000000000001";
// AuthenticationOk and ReadyForQuery: the login succeeds.
const WELCOME = Buffer.from([0x52, 0, 0, 0, 8, 0, 0, 0, 0, 0x5a, 0, 0, 0, 5, 0x49]);
// CommandComplete for BEGIN, and ReadyForQuery inside a transaction.
const BEGUN = Buffer.concat([Buffer.from([0x43, 0, 0, 0, 10]), Buffer.from("BEGIN\0"), Buffer.from([0x5a, 0, 0, 0, 5, 0x54])]);

/** A server that lets everybody in, begins transactions, and says nothing more, as one that hangs. */
let server: Server;
let pool: pg.Pool;
const connections: { socket: Socket; asked: string }[] = [];

beforeEach(async () => {
  connections.length = 0;
  server = createServer((socket) => {
    const connection = { socket: socket.on("error", () => undefined), asked: "" };
    connections.push(connection);
    socket.once("data", () => {
      socket.write(WELCOME);
      socket.on("data", (chunk) => {
        connection.asked += chunk.toString("latin1");
        if (chunk.includes("BEGIN")) socket.write(BEGUN);
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  // Its statements may take 1.1 seconds.
  pool = createPool(`postgres://user@127.0.0.1:${(server.address() as AddressInfo).port}/none`, 1, undefined, 100);
});
afterEach(async () => {
  await pool.end();
  connections.forEach(({ socket }) => socket.destroy());
  await new Promise((resolve) => server.close(resolve));
});

const failureOf = (work: Promise<unknown>): Promise<unknown> => work.then(() => "no failure", (error: unknown) => error);

/** A pool whose one client answers everything and notes what it was asked and how it was given back. */
function heldClient() {
  const asked: string[] = [];
  const release = vi.fn();
  const client = {
    query: (sql: string) => (asked.push(sql), Promise.resolve({ rows: [{ got: true }] })),
    on: () => client,
    removeListener: () => client,
    release,
  };
  return { held: { connect: () => Promise.resolve(client) } as unknown as pg.Pool, asked, release };
}

describe("a database that goes silent", () => {
  it("fails a statement as unavailable, and its connection is not used again", async () => {
    const store = new PostgresStore(pool);

    expect(databaseUnavailable(await failureOf(store.forTenant(TENANT)))).toBe(true);
    expect(pool.totalCount).toBe(0);
    await failureOf(store.ping());
    expect(connections).toHaveLength(2);
  });

  it("fails a transaction as unavailable, and closes its connection", async () => {
    const failure = await failureOf(new PostgresStore(pool).transaction(({ tenants }) => tenants.isRegistered(TENANT)));

    expect(databaseUnavailable(failure)).toBe(true);
    expect(connections[0]?.asked).toContain("BEGIN");
    expect(pool.totalCount).toBe(0);
  });

  it("is not asked for a rollback, which would only wait as long again", async () => {
    const silence = new Error("Query read timeout");
    const { held, asked, release } = heldClient();

    expect(await failureOf(new PostgresStore(held).transaction(() => Promise.reject(silence)))).toBe(silence);

    expect(asked).toEqual(["BEGIN"]);
    expect(release.mock.calls).toEqual([[silence]]);
  });

  it("leaves the relay's lock to the end of the connection when it goes silent during the batch", async () => {
    const silence = new Error("Query read timeout");
    const { held, asked, release } = heldClient();

    expect(await failureOf(new PostgresStore(held).withRelayLock(() => Promise.reject(silence)))).toBe(silence);
    expect(asked).toEqual([expect.stringContaining("pg_try_advisory_lock")]);
    expect(release.mock.calls).toEqual([[silence]]);

    await failureOf(new PostgresStore(held).withRelayLock(() => Promise.reject(new Error("any other failure"))));
    expect(asked.at(-1)).toContain("pg_advisory_unlock");
    expect(release.mock.calls.at(-1)).toEqual([undefined]);
  });
});
