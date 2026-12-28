import type pg from "pg";
import { AutoCloseWorker, traceClose } from "./adapters/auto-close/worker.js";
import { FakeFundingClient } from "./adapters/memory/fake-funding-client.js";
import { MemoryEventPublisher } from "./adapters/memory/memory-publisher.js";
import { MemoryStore } from "./adapters/memory/memory-store.js";
import { countAutoCloses } from "./adapters/metrics/auto-close-metrics.js";
import { createMetrics, startMetricsServer } from "./adapters/metrics/metrics.js";
import { registerOutboxAge } from "./adapters/metrics/outbox-age.js";
import { NatsEventPublisher } from "./adapters/nats/nats-event-publisher.js";
import { TenantCreatedConsumer } from "./adapters/nats/tenant-created-consumer.js";
import { OpeningRetryWorker } from "./adapters/opening-retry/worker.js";
import { OutboxRelay } from "./adapters/outbox/relay.js";
import { MIGRATIONS_DIRS, runMigrations } from "./adapters/postgres/migrate.js";
import { PostgresStore, createMigrationPool, createPool } from "./adapters/postgres/postgres-store.js";
import { SchemaRecheck } from "./adapters/postgres/schema-recheck.js";
import { databaseUnavailable } from "./adapters/postgres/unavailable.js";
import { RuntimeConfigWatcher, RuntimeSettingsHolder, applySettings } from "./adapters/runtime-config.js";
import { streamMaxAgeMs } from "./adapters/retention.js";
import { randomIds, randomShareTokens, systemClock } from "./adapters/system.js";
import { traceDatabase } from "./adapters/tracing/database.js";
import { startTracing } from "./adapters/tracing/tracing.js";
import { ClientCredentialsTokenProvider } from "./adapters/trading/token-provider.js";
import { TradingFundingClient } from "./adapters/trading/trading-funding-client.js";
import type { Config } from "./config.js";
import { ConfigError, keycloakTokenUrl, loadConfig, runtimeKeysInEnv, runtimeSettingsOf, worstFundingCallMs } from "./config.js";
import { createLogger } from "./logger.js";
import { createShutdown, exitWhileStarting, registerShutdownSignals } from "./shutdown.js";
import { AdmitShareLink } from "./usecases/admit-share-link.js";
import { CloseDueMarkets } from "./usecases/close-due-markets.js";
import { CloseMarket } from "./usecases/close-market.js";
import { CreateMarket } from "./usecases/create-market.js";
import { CreateShareLink } from "./usecases/create-share-link.js";
import { FinishOpening } from "./usecases/finish-opening.js";
import { GetMarket } from "./usecases/get-market.js";
import { ListMarkets } from "./usecases/list-markets.js";
import { ListShareLinks } from "./usecases/list-share-links.js";
import { LookupSharedMarket } from "./usecases/lookup-shared-market.js";
import { ChangeTenantStatus } from "./usecases/change-tenant-status.js";
import { OpenMarket } from "./usecases/open-market.js";
import { ProvisionTenant } from "./usecases/provision-tenant.js";
import type { EventPublisher, FundingClient, Logger, Store } from "./usecases/ports.js";
import { ResolveMarket } from "./usecases/resolve-market.js";
import { RetryOpening } from "./usecases/retry-opening.js";
import { RevokeShareLink } from "./usecases/revoke-share-link.js";
import { buildApp } from "./web/app.js";
import { tenantOfRequest } from "./web/auth.js";
import { signingKeys } from "./web/signing-keys.js";

const MIGRATION_ATTEMPTS = 20;
const MIGRATION_PAUSE_MS = 3000;

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function readConfig(): Config {
  try {
    return loadConfig();
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    console.error(error.message);
    return process.exit(1);
  }
}

/** The database may still be starting, or a table be in use, so a failed migration is repeated for a while. */
async function migrateWhenReachable(databaseUrl: string, logger: Logger): Promise<void> {
  const pool = createMigrationPool(databaseUrl, logger);
  try {
    for (let attempt = 1; ; attempt += 1) {
      try {
        await runMigrations(pool, logger);
        return;
      } catch (error) {
        if (attempt >= MIGRATION_ATTEMPTS) throw error;
        logger.warn({ attempt, err: error }, "The migrations did not run; trying again");
        await pause(MIGRATION_PAUSE_MS);
      }
    }
  } finally {
    await pool.end();
  }
}

interface StoreHandle {
  store: Store;
  pool: pg.Pool | null;
}

/** PostgreSQL, or, without a DATABASE_URL (a local run), memory. The database is not touched before `migrateWhenReachable`. */
function openStore(config: Config, logger: Logger): StoreHandle {
  if (config.databaseUrl === null) {
    logger.warn({}, "DATABASE_URL is not set: keeping all data in memory");
    // No TenantCreated event reaches a service without a database, so a tenant is registered on its first request.
    return { store: new MemoryStore({ autoProvision: true, logger }), pool: null };
  }
  const pool = createPool(config.databaseUrl, config.databasePoolMax, logger);
  traceDatabase(pool);
  return { store: new PostgresStore(pool, logger), pool };
}

interface PublisherHandle {
  publisher: EventPublisher;
  close: () => Promise<void>;
}

/** NATS for the outbox relay, or, without a NATS_URL (a local run), a publisher that only logs. */
function openPublisher(config: Config, logger: Logger, maxAgeMs: number): PublisherHandle {
  if (config.natsUrl === null) {
    logger.warn({}, "NATS_URL is not set: events are only logged");
    return { publisher: new MemoryEventPublisher(logger), close: () => Promise.resolve() };
  }
  const nats = new NatsEventPublisher({ url: config.natsUrl, logger, maxAgeMs });
  // The service starts without the broker; events wait in the outbox until it answers.
  nats.ready().catch((error: unknown) => logger.warn({ err: error }, "NATS is not reachable yet; events wait in the outbox"));
  return { publisher: nats, close: () => nats.close() };
}

function createFunding(config: Config, logger: Logger): FundingClient {
  const { trading, keycloak } = config;
  if (trading === null || keycloak === null) {
    logger.warn({ mode: config.fakeFundingMode }, "Using a fake funding client");
    return new FakeFundingClient(config.fakeFundingMode);
  }
  const tokens = new ClientCredentialsTokenProvider({
    tokenUrl: keycloakTokenUrl(keycloak),
    clientId: keycloak.clientId,
    clientSecret: keycloak.clientSecret,
  });
  logger.info({ trading: trading.baseUrl }, "Funding openings through trading");
  return new TradingFundingClient({ baseUrl: trading.baseUrl, tokens, policy: config.funding, logger });
}

async function main(): Promise<void> {
  const config = readConfig();
  const { auth } = config;
  const logger = createLogger(config.logLevel);
  const handOverSignals = exitWhileStarting(process, logger, (code) => process.exit(code));
  logger.info({ appEnv: config.appEnv }, "Starting markets");
  const tracing = await startTracing({ service: "markets", version: config.version, endpoint: config.tracesEndpoint, tenantOf: tenantOfRequest, logger });

  const { store, pool } = openStore(config, logger);
  const deps = { store, clock: systemClock, ids: randomIds, logger };
  const startup = runtimeSettingsOf(config);
  const rules = new RuntimeSettingsHolder(startup);
  const runtimeConfig =
    config.runtimeConfigFile === null
      ? null
      : new RuntimeConfigWatcher({
          file: config.runtimeConfigFile,
          pollMs: config.runtimeConfigPollMs,
          startup,
          envKeys: runtimeKeysInEnv(process.env),
          inForce: () => rules.get(),
          apply: applySettings(rules, logger),
          logger,
        });
  await runtimeConfig?.start();

  // The relay's purge and everything else that keeps events share this one number.
  const maxEventAgeMs = streamMaxAgeMs(config.streamMaxAgeDays);
  const { publisher, close: closeEvents } = openPublisher(config, logger, maxEventAgeMs);

  // A request and the retry worker settle an opening with the same FinishOpening.
  const finishOpening = new FinishOpening({ ...deps, funding: createFunding(config, logger) });

  // The automatic close counts on the same registry as the requests.
  const metrics = createMetrics({ tenantOf: tenantOfRequest, version: config.version, pool: pool ?? undefined });
  registerOutboxAge(metrics.registry, { outbox: store.repositories.outbox, clock: systemClock });

  let draining = false;
  // The server listens before the migrations run, so the probes can answer 503 meanwhile.
  let started = false;
  // Tenants and their suspensions come in as events. Without a broker only the memory store is left (a database needs
  // NATS_URL), and it registers a tenant on its first request.
  const tenantEvents =
    config.natsUrl === null
      ? null
      : new TenantCreatedConsumer({ url: config.natsUrl, provision: new ProvisionTenant(deps), changeStatus: new ChangeTenantStatus(deps), logger });

  const app = buildApp({
    logger,
    metrics,
    tracing,
    useCases: {
      createMarket: new CreateMarket(deps, rules),
      listMarkets: new ListMarkets(store),
      getMarket: new GetMarket(store),
      openMarket: new OpenMarket(deps, finishOpening),
      closeMarket: new CloseMarket(deps),
      resolveMarket: new ResolveMarket(deps),
      createShareLink: new CreateShareLink({ ...deps, tokens: randomShareTokens }, rules),
      listShareLinks: new ListShareLinks(deps),
      revokeShareLink: new RevokeShareLink(deps),
      lookupSharedMarket: new LookupSharedMarket(deps),
      admitShareLink: new AdmitShareLink(deps),
    },
    auth: {
      getKey: signingKeys(new URL(auth.jwksUrl), {
        onStale: (error) => logger.warn({ err: error }, "The signing keys cannot be fetched again; the last ones stand in"),
      }),
      issuer: auth.issuer,
      audience: auth.audience,
      rolesClaim: auth.rolesClaim,
      tenantClaim: auth.tenantClaim,
    },
    internal: { audience: auth.internalAudience, clientClaim: auth.internalClientClaim, tenantsClientId: auth.tenantsClientId },
    health: {
      ping: () => store.ping(),
      isDraining: () => draining,
      isStarted: () => started,
      consumersTried: () => tenantEvents?.tried() ?? true,
      refusedConsumers: () => tenantEvents?.refused() ?? [],
    },
    isUnavailable: databaseUnavailable,
  });

  // Background work: publishing the outbox, settling openings whose funding call went unanswered, and closing markets
  // at their close time.
  const relay = new OutboxRelay({
    store,
    publisher,
    clock: systemClock,
    logger,
    pollMs: config.outboxPollMs,
    streamMaxAgeMs: maxEventAgeMs,
  });
  const openingRetry = new OpeningRetryWorker({
    store,
    retry: new RetryOpening(finishOpening, logger),
    clock: systemClock,
    logger,
    intervalMs: config.openingRetryIntervalMs,
    worstCallMs: worstFundingCallMs(config.funding),
  });
  const autoClose = new AutoCloseWorker({
    store,
    close: countAutoCloses(new CloseDueMarkets(deps, traceClose), metrics.registry),
    logger,
    settings: () => rules.autoClose(),
  });

  const metricsServer = await startMetricsServer(metrics.registry, { port: config.metricsPort });
  logger.info({ port: metricsServer.port }, "Serving GET /metrics");
  await app.listen({ port: config.port, host: "0.0.0.0" });
  logger.info({ port: config.port }, "Listening");
  if (config.databaseUrl !== null) await migrateWhenReachable(config.databaseUrl, logger);
  started = true;
  // On the ordinary pool: its limits end a look that hangs, and the login has no connection to spare during a rollout.
  const recheck = pool === null ? null : new SchemaRecheck((signal) => runMigrations(pool, logger, MIGRATIONS_DIRS, signal), logger);
  recheck?.start();
  for (const worker of [relay, openingRetry, autoClose, tenantEvents]) worker?.start();

  const shutdown = createShutdown(
    {
      drain: () => {
        draining = true;
        recheck?.cancel();
      },
      // The metrics go last, so that the requests being finished can still be scraped.
      closeServer: async () => {
        await app.close();
        await metricsServer.close();
      },
      stopConsumer: async () => {
        await tenantEvents?.stop();
      },
      stopOpeningRetry: () => openingRetry.stop(),
      stopAutoClose: () => autoClose.stop(),
      stopRelay: () => relay.stop(),
      stopRuntimeConfig: async () => {
        await runtimeConfig?.stop();
      },
      closeEvents,
      closeDatabase: async () => {
        await recheck?.stop();
        await pool?.end();
      },
      sendTraces: () => tracing.stop(),
    },
    { logger, delayMs: config.shutdownDelayMs, exit: (code) => process.exit(code) },
  );
  registerShutdownSignals(shutdown);
  handOverSignals();
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
