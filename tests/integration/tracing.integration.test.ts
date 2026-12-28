import { trace } from "@opentelemetry/api";
import { PostgreSqlContainer } from "@testcontainers/postgresql";
import type { StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import type pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { FakeFundingClient } from "../../src/adapters/memory/fake-funding-client.js";
import { MemoryEventPublisher } from "../../src/adapters/memory/memory-publisher.js";
import { OutboxRelay } from "../../src/adapters/outbox/relay.js";
import { runMigrations } from "../../src/adapters/postgres/migrate.js";
import { PostgresStore, createPool } from "../../src/adapters/postgres/postgres-store.js";
import { randomIds, randomShareTokens } from "../../src/adapters/system.js";
import { traceDatabase } from "../../src/adapters/tracing/database.js";
import { inSpan } from "../../src/adapters/tracing/span.js";
import { startTracing } from "../../src/adapters/tracing/tracing.js";
import type { Tracing } from "../../src/adapters/tracing/tracing.js";
import { hashShareToken } from "../../src/domain/share-link.js";
import { tenantSchemaName } from "../../src/domain/tenant.js";
import { CreateMarket } from "../../src/usecases/create-market.js";
import { FinishOpening } from "../../src/usecases/finish-opening.js";
import { LookupSharedMarket } from "../../src/usecases/lookup-shared-market.js";
import { OpenMarket } from "../../src/usecases/open-market.js";
import { RecordingLogger, TENANT_A, TestClock, actor } from "../support/fakes.js";
import { startTraceStore } from "../support/traces.js";

// Needs a running Docker daemon: `npm run test:integration`. The spans of a real pool on a real server.

let container: StartedPostgreSqlContainer;
let pool: pg.Pool;
let store: PostgresStore;
let traces: Awaited<ReturnType<typeof startTraceStore>>;
let tracing: Tracing;
const logger = new RecordingLogger();
const clock = new TestClock();

/** A pool as src/main.ts makes it. */
function tracedPool(max: number): pg.Pool {
  const made = createPool(container.getConnectionUri(), max, logger);
  traceDatabase(made);
  return made;
}

beforeAll(async () => {
  container = await new PostgreSqlContainer("postgres:18").withDatabase("markets").start();
  pool = tracedPool(8);
  await runMigrations(pool, logger);
  store = new PostgresStore(pool, logger);
  await store.transaction((repositories) => repositories.tenants.provision(TENANT_A, clock.now()));
}, 180_000);
afterAll(async () => {
  await pool?.end();
  await container?.stop();
});
beforeEach(async () => {
  await pool.query("DELETE FROM shared.outbox");
  // The first look at a tenant also brings its schema up to date.
  await store.forTenant(TENANT_A);
  traces = await startTraceStore();
  tracing = await startTracing({ service: "markets", version: "test", endpoint: traces.url, tenantOf: () => null, logger });
});
afterEach(async () => {
  await tracing.stop();
  await traces.close();
});

const deps = () => ({ store, clock, ids: randomIds, logger });
const draft = () =>
  new CreateMarket(deps(), { current: () => ({ fundingMin: 100, fundingMax: 100_000, minLeadMs: 60_000 }), dailyLimits: () => ({ markets: 50, shareLinks: 50 }) }).execute({
    actor: actor("private-admin"),
    question: "Will private-question be answered?",
    closeTime: new Date(clock.now().getTime() + 86_400_000).toISOString(),
    startingPrice: 0.5,
    fundingAmount: 98_765,
  });

describe("the database work of a request", () => {
  it("has a span for each statement, children of the request's, which name the table without the tenant's schema", async () => {
    await inSpan("request", {}, draft);
    await tracing.stop();

    const spans = traces.spans();
    const request = spans.at(-1);
    expect(request?.name).toBe("request");
    expect(new Set(spans.slice(0, -1).map(({ traceId, parentSpanId }) => `${traceId} ${parentSpanId}`))).toEqual(new Set([`${request?.traceId} ${request?.spanId}`]));
    expect(spans.find(({ name }) => name === "INSERT markets")).toMatchObject({
      kind: "client",
      failed: false,
      attributes: { "db.system.name": "postgresql", "db.operation.name": "INSERT", "db.collection.name": "markets" },
    });
    for (const secret of ["private", tenantSchemaName(TENANT_A), "VALUES", "$1"]) expect(traces.raw()).not.toContain(secret);
    // Only in the attributes: digits alone could also stand in one of the timestamps.
    expect(JSON.stringify(spans.map(({ attributes }) => attributes))).not.toContain("98765");
  });

  it("holds neither the token of a share link nor its hash when one is looked up", async () => {
    const token = randomShareTokens.newToken();
    await inSpan("request", {}, () => new LookupSharedMarket(deps()).execute({ token, visitor: null }).catch(() => undefined));
    await tracing.stop();

    expect(traces.spans().map(({ name }) => name)).toContain("WITH scope");
    for (const secret of [token, hashShareToken(token), "set_config"]) expect(traces.raw()).not.toContain(secret);
  });

  it("has the server's code for a statement that failed, and not its message", async () => {
    const readsNoUuid = inSpan("request", {}, () => pool.query("SELECT * FROM shared.tenant_registry WHERE tenant_id = $1", ["private-input"]));
    await expect(readsNoUuid).rejects.toThrow("private-input");
    await tracing.stop();

    expect(traces.spans()).toEqual([
      expect.objectContaining({ name: "SELECT shared.tenant_registry", failed: true, attributes: expect.objectContaining({ "error.type": "22P02" }) }),
      expect.objectContaining({ name: "request", failed: true, attributes: { "error.type": "22P02" } }),
    ]);
    expect(traces.raw()).not.toContain("private");
  });

  it("is not where a connection reports its end, although the request opened it", async () => {
    const single = tracedPool(1);
    const reported = new Promise((resolve) => single.on("error", () => resolve(trace.getActiveSpan() ?? "no span")));
    const { rows } = await inSpan("request", {}, () => single.query<{ pid: number }>("SELECT pg_backend_pid() AS pid"));

    await pool.query("SELECT pg_terminate_backend($1)", [rows[0]?.pid]);

    await expect(reported).resolves.toBe("no span");
    await single.end();
  });

  it("has none outside a trace, as in the polls of the relay", async () => {
    await store.ping();
    await store.withRelayLock((outbox) => outbox.claimBatch(10));
    await tracing.stop();

    expect(traces.spans()).toEqual([]);
  });
});

describe("an event in the outbox", () => {
  it("keeps the span of the work that wrote it, and is published in the same trace", async () => {
    const market = await draft();
    const open = new OpenMarket(deps(), new FinishOpening({ ...deps(), funding: new FakeFundingClient("funded") }));
    await inSpan("request", {}, () => open.execute({ actor: actor("private-admin"), marketId: market.id }));
    const publisher = new MemoryEventPublisher();
    const relay = new OutboxRelay({ store, publisher, clock, logger, pollMs: 10, streamMaxAgeMs: 1000 });
    await expect(relay.runOnce()).resolves.toEqual({ published: 1, failed: false });
    await tracing.stop();

    const request = traces.spans().find(({ name }) => name === "request");
    const { rows } = await pool.query<{ traceparent: string }>("SELECT traceparent FROM shared.outbox");
    expect(rows).toEqual([{ traceparent: `00-${request?.traceId}-${request?.spanId}-01` }]);
    const [publishing] = traces.spans().filter(({ kind }) => kind === "producer");
    expect(publishing).toMatchObject({ traceId: request?.traceId, parentSpanId: request?.spanId });
    expect(publisher.published.map(({ headers }) => headers)).toEqual([{ traceparent: `00-${publishing?.traceId}-${publishing?.spanId}-01` }]);
  });
});
