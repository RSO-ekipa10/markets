import { createRemoteJWKSet } from "jose";
import { MemoryStore } from "./adapters/memory/memory-store.js";
import { RuntimeSettingsHolder } from "./adapters/runtime-config.js";
import { randomIds, systemClock } from "./adapters/system.js";
import { ConfigError, loadConfig, runtimeSettingsOf } from "./config.js";
import { createLogger } from "./logger.js";
import { createShutdown, registerShutdownSignals } from "./shutdown.js";
import { CreateMarket } from "./usecases/create-market.js";
import { GetMarket } from "./usecases/get-market.js";
import { ListMarkets } from "./usecases/list-markets.js";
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

  let shuttingDown = false;
  const app = buildApp({
    logger,
    useCases: {
      createMarket: new CreateMarket(deps, rules),
      listMarkets: new ListMarkets(store),
      getMarket: new GetMarket(store),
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

  await app.listen({ port: config.port, host: "0.0.0.0" });
  logger.info({ port: config.port }, "Listening");

  const shutdown = createShutdown(
    {
      drain: () => {
        shuttingDown = true;
      },
      closeServer: () => app.close(),
    },
    { logger, delayMs: config.shutdownDelayMs, exit: (code) => process.exit(code) },
  );
  registerShutdownSignals(shutdown);
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
