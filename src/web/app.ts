import Fastify from "fastify";
import type { FastifyBaseLogger, FastifyInstance, FastifyServerOptions } from "fastify";
import { v7 as uuidv7 } from "uuid";
import { Ajv } from "ajv";
import type { Options as AjvOptions, SchemaObject } from "ajv";
import addFormats from "ajv-formats";
import type { Logger as PinoLogger } from "pino";
import { authenticate, authenticateIfPresent, authenticateService } from "./auth.js";
import type { AuthOptions, ServiceAuthOptions } from "./auth.js";
import type { UseCases } from "./context.js";
import { frameworkErrorHandler, keepOutOfCaches, registerProblemHandlers } from "./problems.js";
import { registerHealthRoutes } from "./routes/health.js";
import type { HealthChecks } from "./routes/health.js";
import { registerMarketRoutes } from "./routes/markets.js";
import { registerShareLinkRoutes } from "./routes/share-links.js";

export interface RegisteredRoute {
  method: string;
  url: string;
}

declare module "fastify" {
  interface FastifyInstance {
    /** Every route registered so far; the contract tests compare them with the OpenAPI file. */
    registeredRoutes: RegisteredRoute[];
  }
}

export interface WebDeps {
  logger: PinoLogger;
  useCases: UseCases;
  auth: AuthOptions;
  /** Tokens of other services: same provider and keys as the users' tokens, their own audience. */
  internal: Pick<ServiceAuthOptions, "audience" | "clientClaim"> & { tenantsClientId: string };
  health: HealthChecks;
  /** Tells an error of a store that is out of reach (503) from a fault of the service (500). */
  isUnavailable: (error: unknown) => boolean;
  /** Records the request metrics; without it none are recorded. */
  metrics?: { attach(app: FastifyInstance): void };
  /** Traces the requests; optional like the metrics. */
  tracing?: { fastifyOptions: Pick<FastifyServerOptions, "childLoggerFactory" | "logController">; attach(app: FastifyInstance): void };
}

/** Longer than any UUID, short enough that an absurd parameter is a 414 and not silently accepted. */
const MAX_PARAM_LENGTH = 512;

const MAX_BODY_BYTES = 16 * 1024;

// A caller's correlation id ends up in logs and headers, so it may only hold letters, digits and a few separators.
const SAFE_CORRELATION_ID = /^[A-Za-z0-9._:-]{1,128}$/;

/**
 * Bodies are checked strictly (a price sent as text is a 400, not a quiet conversion); the query string and the path
 * arrive as text and keep the coercion, so `?limit=2` works.
 */
function useTwoValidators(app: FastifyInstance): void {
  const shared: AjvOptions = { allErrors: true, removeAdditional: false, useDefaults: true, allowUnionTypes: true };
  const forBodies = new Ajv({ ...shared, coerceTypes: false });
  const forTextInputs = new Ajv({ ...shared, coerceTypes: "array" });
  addFormats.default(forBodies);
  addFormats.default(forTextInputs);
  app.setValidatorCompiler(({ schema, httpPart }) => (httpPart === "body" ? forBodies : forTextInputs).compile(schema as SchemaObject));
}

/** An empty JSON body counts as no body; Fastify's own parser still refuses malformed JSON. */
function allowEmptyJsonBody(app: FastifyInstance): void {
  const parse = app.getDefaultJsonParser("error", "error");
  app.addContentTypeParser("application/json", { parseAs: "string" }, (request, raw, done) => {
    const text = typeof raw === "string" ? raw : raw.toString("utf8");
    if (text.length === 0) return done(null, undefined);
    void parse(request, text, done);
  });
}

function recordRoutes(app: FastifyInstance): void {
  const routes: RegisteredRoute[] = [];
  app.decorate("registeredRoutes", routes);
  app.addHook("onRoute", ({ method, url }) => {
    for (const verb of [method].flat()) routes.push({ method: verb, url });
  });
}

/** Takes the caller's X-Correlation-Id or makes one, sends it back and binds it to the log of the request. */
function correlateRequests(app: FastifyInstance): void {
  app.decorateRequest("correlationId", "");
  app.addHook("onRequest", (request, reply, done) => {
    const offered = request.headers["x-correlation-id"];
    const correlationId = typeof offered === "string" && SAFE_CORRELATION_ID.test(offered) ? offered : uuidv7();
    request.correlationId = correlationId;
    reply.header("x-correlation-id", correlationId);
    request.log = reply.log = request.log.child({ correlationId });
    done();
  });
}

export function buildApp(deps: WebDeps): FastifyInstance {
  // Typed as Fastify's logger interface, or the generics of Fastify() infer pino's Logger and then reject the child loggers.
  const loggerInstance: FastifyBaseLogger = deps.logger;
  const app: FastifyInstance = Fastify({
    ...deps.tracing?.fastifyOptions,
    loggerInstance,
    genReqId: () => uuidv7(),
    exposeHeadRoutes: false,
    bodyLimit: MAX_BODY_BYTES,
    routerOptions: { maxParamLength: MAX_PARAM_LENGTH },
    frameworkErrors: frameworkErrorHandler,
  });

  useTwoValidators(app);
  allowEmptyJsonBody(app);
  recordRoutes(app);
  app.decorateRequest("auth", null);
  app.decorateRequest("serviceClient", null);
  // Before every other hook: what they do belongs to the trace too.
  deps.tracing?.attach(app);
  correlateRequests(app);
  deps.metrics?.attach(app);
  app.addHook("onSend", (request, reply, payload, done) => {
    keepOutOfCaches(request, reply);
    done(null, payload);
  });

  registerProblemHandlers(app, deps.isUnavailable);
  registerHealthRoutes(app, deps.health);
  const { auth, internal, useCases } = deps;
  const authenticateUser = authenticate(auth);
  registerMarketRoutes(app, useCases, authenticateUser);
  registerShareLinkRoutes(app, useCases, {
    authenticate: authenticateUser,
    authenticateIfPresent: authenticateIfPresent(auth),
    authenticateService: authenticateService({ issuer: auth.issuer, getKey: auth.getKey, ...internal }),
    tenantsClientId: internal.tenantsClientId,
  });
  return app;
}
