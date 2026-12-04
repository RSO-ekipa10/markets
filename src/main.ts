import { createRemoteJWKSet } from "jose";
import type pg from "pg";
import { FakeFundingClient } from "./adapters/memory/fake-funding-client.js";
import { MemoryEventPublisher } from "./adapters/memory/memory-publisher.js";
import { MemoryStore } from "./adapters/memory/memory-store.js";
import { NatsEventPublisher } from "./adapters/nats/nats-event-publisher.js";
import { TenantCreatedConsumer } from "./adapters/nats/tenant-created-consumer.js";
import { OpeningRetryWorker } from "./adapters/opening-retry/worker.js";
import { OutboxRelay } from "./adapters/outbox/relay.js";
import { runMigrations } from "./adapters/postgres/migrate.js";
import { PostgresStore, createPool } from "./adapters/postgres/postgres-store.js";
import { RuntimeSettingsHolder } from "./adapters/runtime-config.js";
import { streamMaxAgeMs } from "./adapters/retention.js";
import { randomIds, systemClock } from "./adapters/system.js";
import { ClientCredentialsTokenProvider } from "./adapters/trading/token-provider.js";
import { TradingFundingClient } from "./adapters/trading/trading-funding-client.js";
import type { Config } from "./config.js";
import { ConfigError, keycloakTokenUrl, loadConfig, runtimeSettingsOf, worstFundingCallMs } from "./config.js";
import { createLogger } from "./logger.js";
import { createShutdown, registerShutdownSignals } from "./shutdown.js";
import { CloseMarket } from "./usecases/close-market.js";
import { CreateMarket } from "./usecases/create-market.js";
import { FinishOpening } from "./usecases/finish-opening.js";
import { GetMarket } from "./usecases/get-market.js";
import { ListMarkets } from "./usecases/list-markets.js";
import { OpenMarket } from "./usecases/open-market.js";
import { ProvisionTenant } from "./usecases/provision-tenant.js";
import type { EventPublisher, FundingClient, Logger, Store } from "./usecases/ports.js";
import { ResolveMarket } from "./usecases/resolve-market.js";
import { RetryOpening } from "./usecases/retry-opening.js";
import { buildApp } from "./web/app.js";

/** A database that is still starting is given this many tries, three seconds apart, before the process gives up. */
const MIGRATION_ATTEMPTS = 20;
const MIGRATION_RETRY_MS = 3000;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Migrates the database and opens the store on it, or, without a database URL (a local run), keeps everything in memory. */
async function openStore(config: Config, logger: Logger): Promise<{ store: Store; pool: pg.Pool | null }> {
  if (config.databaseUrl === null) {
    logger.warn({}, "DATABASE_URL is not set: keeping all data in memory");
    // A tenant is registered on its first request, since no TenantCreated event reaches a service without a database.
    return { store: new MemoryStore({ autoProvision: true, logger }), pool: null };
  }
  const pool = createPool(config.databaseUrl, config.databasePoolMax, logger);
  for (let attempt = 1; ; attempt += 1) {
    try {
      await runMigrations(pool, logger);
      return { store: new PostgresStore(pool, logger), pool };
    } catch (error) {
      if (attempt >= MIGRATION_ATTEMPTS) {
        await pool.end().catch(() => undefined);
        throw error;
      }
      logger.warn({ attempt, err: error }, "The database is not ready for migrations; trying again");
      await sleep(MIGRATION_RETRY_MS);
    }
  }
}

/**
 * The publisher of the outbox relay: NATS, or, without a NATS address (a local run), one that only logs. The service
 * starts without the broker; the events wait in the outbox until it answers.
 */
function openPublisher(config: Config, logger: Logger, maxAgeMs: number): { publisher: EventPublisher; close: () => Promise<void> } {
  if (config.natsUrl === null) {
    logger.warn({}, "NATS_URL is not set: events are only logged");
    return { publisher: new MemoryEventPublisher(logger), close: () => Promise.resolve() };
  }
  const nats = new NatsEventPublisher({ url: config.natsUrl, logger, maxAgeMs });
  nats.ready().catch((error: unknown) => logger.warn({ err: error }, "NATS is not reachable yet; events wait in the outbox"));
  return { publisher: nats, close: () => nats.close() };
}

async function main(): Promise<void> {
  let config;
  try {
    config = loadConfig();
  } catch (error) {
    if (error instanceof ConfigError) {
      console.error(error.message);
      process.exit(1);
    }
    throw error;
  }

  const logger = createLogger(config.logLevel);
  logger.info({ appEnv: config.appEnv }, "Starting markets");

  const rules = new RuntimeSettingsHolder(runtimeSettingsOf(config));
  const { store, pool } = await openStore(config, logger);
  const deps = { store, clock: systemClock, ids: randomIds, logger };

  // One max age for the relay's purge and for everything else that keeps events, so that they agree.
  const streamMaxAge = streamMaxAgeMs(config.streamMaxAgeDays);
  const { publisher, close: closeEvents } = openPublisher(config, logger, streamMaxAge);
  let funding: FundingClient;
  if (config.trading && config.keycloak) {
    const { keycloak } = config;
    const tokens = new ClientCredentialsTokenProvider({ tokenUrl: keycloakTokenUrl(keycloak), clientId: keycloak.clientId, clientSecret: keycloak.clientSecret });
    funding = new TradingFundingClient({ baseUrl: config.trading.baseUrl, tokens, policy: config.funding, logger });
    logger.info({ trading: config.trading.baseUrl }, "Funding openings through trading");
  } else {
    logger.warn({ mode: config.fakeFundingMode }, "Using a fake funding client");
    funding = new FakeFundingClient(config.fakeFundingMode);
  }

  // A request and the retry worker settle an opening through the same FinishOpening (DM-19).
  const finishOpening = new FinishOpening({ ...deps, funding });
  const retryOpening = new RetryOpening(finishOpening, logger);

  let shuttingDown = false;
  const app = buildApp({
    logger,
    useCases: {
      createMarket: new CreateMarket(deps, rules),
      listMarkets: new ListMarkets(store),
      getMarket: new GetMarket(store),
      openMarket: new OpenMarket(deps, finishOpening),
      closeMarket: new CloseMarket(deps),
      resolveMarket: new ResolveMarket(deps),
    },
    auth: {
      issuer: config.auth.issuer,
      audience: config.auth.audience,
      getKey: createRemoteJWKSet(new URL(config.auth.jwksUrl), { timeoutDuration: 3000 }),
      rolesClaim: config.auth.rolesClaim,
      tenantClaim: config.auth.tenantClaim,
    },
    health: { ping: () => store.ping(), isDraining: () => shuttingDown },
  });

  // The relay publishes the outbox; the worker settles openings whose funding call had no answer.
  const relay = new OutboxRelay({ store, publisher, clock: systemClock, logger, pollMs: config.outboxPollMs, streamMaxAgeMs: streamMaxAge });
  const openingRetry = new OpeningRetryWorker({
    store,
    retry: retryOpening,
    clock: systemClock,
    logger,
    intervalMs: config.openingRetryIntervalMs,
    worstCallMs: worstFundingCallMs(config.funding),
  });

  // Tenants arrive as TenantCreated events. A local run without a broker registers them on their first request instead.
  const tenantCreated = config.natsUrl === null ? null : new TenantCreatedConsumer({ url: config.natsUrl, provision: new ProvisionTenant(deps), logger });

  await app.listen({ port: config.port, host: "0.0.0.0" });
  relay.start();
  openingRetry.start();
  tenantCreated?.start();
  logger.info({ port: config.port }, "Listening");

  const shutdown = createShutdown(
    {
      drain: () => {
        shuttingDown = true;
      },
      closeServer: () => app.close(),
      stopConsumer: async () => {
        await tenantCreated?.stop();
      },
      stopOpeningRetry: () => openingRetry.stop(),
      stopRelay: () => relay.stop(),
      closeEvents,
      closeDatabase: async () => {
        await pool?.end();
      },
    },
    { logger, delayMs: config.shutdownDelayMs, exit: (code) => process.exit(code) },
  );
  registerShutdownSignals(shutdown);
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
