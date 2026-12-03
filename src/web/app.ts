import { Ajv } from "ajv";
import type { SchemaObject } from "ajv";
import addFormats from "ajv-formats";
import Fastify from "fastify";
import type { FastifyBaseLogger, FastifyInstance } from "fastify";
import type { Logger as PinoLogger } from "pino";
import { v7 as uuidv7 } from "uuid";
import { frameworkErrorHandler, noStoreForApi, registerProblemHandlers } from "./problems.js";
import { registerHealthRoutes } from "./routes/health.js";
import type { HealthChecks } from "./routes/health.js";

export interface WebDeps {
  logger: PinoLogger;
  health: HealthChecks;
}

export interface RegisteredRoute {
  method: string;
  url: string;
}

declare module "fastify" {
  interface FastifyInstance {
    registeredRoutes: RegisteredRoute[];
  }
}

/** Longer than a UUID, short enough that a huge parameter becomes 414 instead of a silent accept. */
const MAX_PARAM_LENGTH = 512;

const VALIDATOR_OPTIONS = { allErrors: true, removeAdditional: false, useDefaults: true, allowUnionTypes: true };

export function buildApp(deps: WebDeps): FastifyInstance {
  const logger: FastifyBaseLogger = deps.logger;
  const app: FastifyInstance = Fastify({
    loggerInstance: logger,
    genReqId: () => uuidv7(),
    exposeHeadRoutes: false,
    bodyLimit: 16 * 1024,
    routerOptions: { maxParamLength: MAX_PARAM_LENGTH },
    frameworkErrors: frameworkErrorHandler,
  });

  const strict = new Ajv({ ...VALIDATOR_OPTIONS, coerceTypes: false });
  const coercing = new Ajv({ ...VALIDATOR_OPTIONS, coerceTypes: "array" });
  addFormats.default(strict);
  addFormats.default(coercing);
  app.setValidatorCompiler(({ schema, httpPart }) => (httpPart === "body" ? strict : coercing).compile(schema as SchemaObject));

  // An empty JSON body is "no body". Fastify's parser still rejects malformed JSON.
  const parseJson = app.getDefaultJsonParser("error", "error");
  app.addContentTypeParser("application/json", { parseAs: "string" }, (request, body, done) => {
    const text = typeof body === "string" ? body : body.toString("utf8");
    if (text === "") {
      done(null, undefined);
      return;
    }
    void parseJson(request, text, done);
  });

  const registeredRoutes: RegisteredRoute[] = [];
  app.decorate("registeredRoutes", registeredRoutes);
  app.addHook("onRoute", (route) => {
    for (const method of [route.method].flat()) registeredRoutes.push({ method, url: route.url });
  });

  app.addHook("onSend", (request, reply, payload, done) => {
    noStoreForApi(request, reply);
    done(null, payload);
  });

  registerProblemHandlers(app);
  registerHealthRoutes(app, deps.health);
  return app;
}
