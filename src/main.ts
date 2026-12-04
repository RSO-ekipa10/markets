import { createRemoteJWKSet } from "jose";
import { FakeFundingClient } from "./adapters/memory/fake-funding-client.js";
import { MemoryEventPublisher } from "./adapters/memory/memory-publisher.js";
import { MemoryStore } from "./adapters/memory/memory-store.js";
import { OpeningRetryWorker } from "./adapters/opening-retry/worker.js";
import { OutboxRelay } from "./adapters/outbox/relay.js";
import { RuntimeSettingsHolder } from "./adapters/runtime-config.js";
import { streamMaxAgeMs } from "./adapters/retention.js";
import { randomIds, systemClock } from "./adapters/system.js";
import { ClientCredentialsTokenProvider } from "./adapters/trading/token-provider.js";
import { TradingFundingClient } from "./adapters/trading/trading-funding-client.js";
import { ConfigError, keycloakTokenUrl, loadConfig, runtimeSettingsOf, worstFundingCallMs } from "./config.js";
import { createLogger } from "./logger.js";
import { createShutdown, registerShutdownSignals } from "./shutdown.js";
import { CloseMarket } from "./usecases/close-market.js";
import { CreateMarket } from "./usecases/create-market.js";
import { FinishOpening } from "./usecases/finish-opening.js";
import { GetMarket } from "./usecases/get-market.js";
import { ListMarkets } from "./usecases/list-markets.js";
import { OpenMarket } from "./usecases/open-market.js";
import type { FundingClient } from "./usecases/ports.js";
import { ResolveMarket } from "./usecases/resolve-market.js";
import { RetryOpening } from "./usecases/retry-opening.js";
import { buildApp } from "./web/app.js";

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
  logger.warn({}, "Keeping all data in memory");
  // A tenant is registered on its first request.
  const store = new MemoryStore({ autoProvision: true, logger });
  const deps = { store, clock: systemClock, ids: randomIds, logger };

  // One max age for the relay's purge and for everything else that keeps events, so that they agree.
  const streamMaxAge = streamMaxAgeMs(config.streamMaxAgeDays);
  logger.warn({}, "Publishing events in memory: they are only logged");
  const publisher = new MemoryEventPublisher(logger);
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

  await app.listen({ port: config.port, host: "0.0.0.0" });
  relay.start();
  openingRetry.start();
  logger.info({ port: config.port }, "Listening");

  const shutdown = createShutdown(
    {
      drain: () => {
        shuttingDown = true;
      },
      closeServer: () => app.close(),
      stopOpeningRetry: () => openingRetry.stop(),
      stopRelay: () => relay.stop(),
    },
    { logger, delayMs: config.shutdownDelayMs, exit: (code) => process.exit(code) },
  );
  registerShutdownSignals(shutdown);
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
