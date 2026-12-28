import type { OutgoingHttpHeaders } from "node:http";
import { Writable } from "node:stream";
import type { JWTVerifyGetKey } from "jose";
import { expect } from "vitest";
import { createMetrics } from "../../src/adapters/metrics/metrics.js";
import { databaseUnavailable } from "../../src/adapters/postgres/unavailable.js";
import type { Tracing } from "../../src/adapters/tracing/tracing.js";
import { createLogger } from "../../src/logger.js";
import { buildApp } from "../../src/web/app.js";
import { tenantOfRequest } from "../../src/web/auth.js";
import { responseErrors } from "./contracts.js";
import { createCore, provisionTenants } from "./core.js";
import type { CoreOptions } from "./core.js";
import { TENANT_A, closeTimeIn } from "./fakes.js";
import { AUDIENCE, INTERNAL_AUDIENCE, ISSUER, createTestKeys } from "./tokens.js";
import type { TokenOptions } from "./tokens.js";

type TestKeys = Awaited<ReturnType<typeof createTestKeys>>;

/** The client of the tenants service, which may call the admission endpoint. */
const TENANTS_CLIENT = "tenants-markets";

// Generating an RSA key pair is the slowest part of a harness, and the tests only need tokens that are really signed
// and really verified: one pair per test file will do.
let keysOfThisFile: Promise<TestKeys> | undefined;

/** The test key resolver, which can be told to fail the way a JWKS download that does not work would. */
function breakableKeyResolver(keys: TestKeys) {
  let failure: unknown = null;
  const getKey: JWTVerifyGetKey = async (header, token) => {
    if (failure !== null) throw failure as Error;
    return await keys.getKey(header, token);
  };
  const setFailure = (error: unknown): void => {
    failure = error;
  };
  return { getKey, setFailure };
}

/** A log destination that keeps what the application writes, one chunk per entry. */
function collectingSink() {
  const lines: string[] = [];
  const sink = new Writable({
    write(chunk: Buffer, _encoding, done) {
      lines.push(chunk.toString("utf8"));
      done();
    },
  });
  return { sink, lines };
}

/** The whole web application over the in-memory core, with real JWT verification against a local key. */
export async function createHarness(options: CoreOptions & { provision?: boolean; logLevel?: string; consumersTried?: boolean; refusedConsumers?: string[]; tracing?: Tracing } = {}) {
  const { provision = true, logLevel = "info", consumersTried = true, refusedConsumers = [], tracing, ...coreOptions } = options;
  const core = createCore(coreOptions);
  if (provision) await provisionTenants(core);

  const keys = await (keysOfThisFile ??= createTestKeys());
  const resolver = breakableKeyResolver(keys);
  const log = collectingSink();
  const metrics = createMetrics({ tenantOf: tenantOfRequest, version: "test" });
  let draining = false;
  let started = true;

  const app = buildApp({
    logger: createLogger(logLevel, log.sink),
    metrics,
    ...(tracing === undefined ? {} : { tracing }),
    useCases: core.useCases,
    auth: { issuer: ISSUER, audience: AUDIENCE, getKey: resolver.getKey, rolesClaim: "realm_access.roles", tenantClaim: "organization" },
    internal: { audience: INTERNAL_AUDIENCE, clientClaim: "azp", tenantsClientId: TENANTS_CLIENT },
    health: { ping: () => core.store.ping(), isDraining: () => draining, isStarted: () => started, consumersTried: () => consumersTried, refusedConsumers: () => refusedConsumers },
    isUnavailable: databaseUnavailable,
  });
  await app.ready();

  const sign = (claims?: TokenOptions) => keys.sign(claims);
  return {
    app,
    core,
    keys,
    sign,
    registry: metrics.registry,
    /** The Authorization header for a token with the given claims. */
    bearer: async (claims?: TokenOptions) => ({ authorization: `Bearer ${await sign(claims)}` }),
    logLines: log.lines,
    /** From now on the key resolver rejects with this error; null makes it work again. */
    failKeys: resolver.setFailure,
    /** Pretends the process got SIGTERM and is in the drain delay (or runs again). */
    setDraining: (value: boolean): void => {
      draining = value;
    },
    /** Pretends the migrations are still running (or done). */
    setStarted: (value: boolean): void => {
      started = value;
    },
  };
}

export type Harness = Awaited<ReturnType<typeof createHarness>>;

/** Claims of a caller who holds `role` in the tenant whose alias is the organization claim, as Keycloak sends it. */
const inTenant = (role: string, defaultSub: string) => (sub: string = defaultSub, tenant: string = TENANT_A): TokenOptions => ({
  sub,
  roles: [role],
  organization: [tenant],
});

export const asAdmin = inTenant("tenant-admin", "admin-1");
export const asTrader = inTenant("trader", "trader-1");
export const asPlatformAdmin = (sub = "platform-1"): TokenOptions => ({ sub, roles: ["platform-admin"] });

/** A client-credentials token of another service, by default of tenants. */
export const asService = (client = TENANTS_CLIENT): TokenOptions => ({ sub: `service-account-${client}`, audience: INTERNAL_AUDIENCE, claims: { azp: client } });

export interface CallOptions {
  /** Claims of the bearer token; null sends no Authorization header. Default: a tenant admin of TENANT_A. */
  token?: TokenOptions | null;
  body?: unknown;
  headers?: Record<string, string>;
}

export interface Answer {
  status: number;
  headers: OutgoingHttpHeaders;
  body: Record<string, any> | null;
}

export type Method = "GET" | "POST" | "DELETE";

/** One request through the application, as a client would send it. */
export async function call(h: Harness, method: Method, url: string, { token = asAdmin(), body, headers }: CallOptions = {}): Promise<Answer> {
  const authorization = token === null ? {} : await h.bearer(token);
  const response = await h.app.inject({
    method,
    url,
    headers: { ...authorization, ...headers },
    ...(body === undefined ? {} : { payload: body as object }),
  });
  return {
    status: response.statusCode,
    headers: response.headers,
    body: response.body === "" ? null : (JSON.parse(response.body) as Record<string, any>),
  };
}

/** Asserts that an answer has the shape written in contracts/openapi.yaml (`path` as written there, for example "/v1/markets/{id}"). */
export function expectContract(path: string, method: string, answer: Answer): void {
  const errors = responseErrors(path, method, answer.status, answer.body);
  expect(errors, `${method} ${path} -> ${answer.status}`).toEqual([]);
}

const BASE_MARKET = {
  question: "Will the new bridge open before 2027?",
  description: "Counts the first day the bridge is open to traffic.",
  startingPrice: 0.4,
  fundingAmount: 500,
};

/** A valid create request; override one field to test one rule. */
export const validMarket = (h: Harness, overrides: Record<string, unknown> = {}) => ({
  ...BASE_MARKET,
  closeTime: closeTimeIn(h.core.clock, 24),
  ...overrides,
});

/** The body of an answer that must have `status`; the failure message shows what came back instead. */
function bodyOfAnswer(answer: Answer, status: number): Record<string, any> {
  expect(answer.status, JSON.stringify(answer.body)).toBe(status);
  return answer.body ?? {};
}

const transition = async (h: Harness, token: TokenOptions, market: Record<string, any>, action: "open" | "close") =>
  bodyOfAnswer(await call(h, "POST", `/v1/markets/${market["id"]}/${action}`, { token }), 200);

/** Creates a draft market through the API; the clock moves a millisecond first, so that ids and times grow. */
export async function draftMarket(h: Harness, token: TokenOptions = asAdmin(), overrides: Record<string, unknown> = {}): Promise<Record<string, any>> {
  h.core.clock.tick();
  return bodyOfAnswer(await call(h, "POST", "/v1/markets", { token, body: validMarket(h, overrides) }), 201);
}

/** A market that was created and funded through the API, so it is open. */
export async function openedMarket(h: Harness, token: TokenOptions = asAdmin(), overrides: Record<string, unknown> = {}): Promise<Record<string, any>> {
  return transition(h, token, await draftMarket(h, token, overrides), "open");
}

/** A market that is closed. */
export async function closedMarket(h: Harness, token: TokenOptions = asAdmin()): Promise<Record<string, any>> {
  return transition(h, token, await openedMarket(h, token), "close");
}

/** For markets whose links the test chooses: every member may share, with every type. */
export const SHARED_WITH_ALL = { sharing: { whoMayShare: "members", linkTypes: ["members", "profiles", "everyone"] } };

/** Makes a share link through the API and returns the answer with its token. */
export async function shareLink(
  h: Harness,
  market: Record<string, any>,
  request: Record<string, unknown> = { type: "everyone" },
  token: TokenOptions = asAdmin(),
): Promise<Record<string, any>> {
  h.core.clock.tick();
  return bodyOfAnswer(await call(h, "POST", `/v1/markets/${market["id"]}/share-links`, { token, body: request }), 201);
}
