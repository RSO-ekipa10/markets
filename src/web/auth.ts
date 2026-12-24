import type { FastifyReply, FastifyRequest } from "fastify";
import { errors as joseErrors, jwtVerify } from "jose";
import type { JWTPayload, JWTVerifyGetKey } from "jose";
import { isTenantId } from "../domain/tenant.js";
import { HttpError } from "./problems.js";
import type { MarketRole } from "../usecases/ports.js";

export interface AuthContext {
  userId: string;
  /**
   * Realm roles other than `trader` and `tenant-admin` (a realm role with one of those names counts for nothing), plus
   * the single tenant role that the token's organization grants through its group.
   */
  roles: readonly string[];
  /** The organization alias of the token, or null when it names none. */
  tenantId: string | null;
  email: string | null;
  /** True only for the claim `email_verified: true`; without it the address is what somebody typed. */
  emailVerified: boolean;
}

/** What every token is checked against. */
export interface TokenChecks {
  issuer: string;
  audience: string;
  /** Finds the key that signed a token: the identity provider's JWKS in production, a local key in tests. */
  getKey: JWTVerifyGetKey;
}

export interface AuthOptions extends TokenChecks {
  /** Dot path to the realm roles inside the token, e.g. "realm_access.roles". */
  rolesClaim: string;
  /** Dot path to the organization claim, e.g. "organization". */
  tenantClaim: string;
}

export interface ServiceAuthOptions extends TokenChecks {
  /** Dot path to the client a service token was issued to, e.g. "azp". */
  clientClaim: string;
}

declare module "fastify" {
  interface FastifyRequest {
    /** The user behind the request; null on the internal endpoints and for a visitor who has not signed in. */
    auth: AuthContext | null;
    /** The client id of a service's token; null outside the internal endpoints. */
    serviceClient: string | null;
    correlationId: string;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Problems that end a request

const INVALID_TOKEN = 'Bearer error="invalid_token"';

function unauthorized(detail: string, challenge = INVALID_TOKEN): HttpError {
  return new HttpError({ status: 401, code: "unauthorized", message: detail, headers: { "www-authenticate": challenge } });
}

const forbidden = (detail: string): HttpError => new HttpError({ status: 403, code: "forbidden", message: detail });

/** What a client is told to wait when the signing keys cannot be fetched. */
const KEY_RETRY_SECONDS = 5;

function identityProviderUnavailable(): HttpError {
  return new HttpError({
    status: 503,
    code: "identity_provider_unavailable",
    message: "The signing keys of the identity provider cannot be fetched; try again shortly",
    headers: { "retry-after": `${KEY_RETRY_SECONDS}` },
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Signing keys

/** The key resolver could not produce a key set, as opposed to a token that does not fit the keys. */
class KeysNotAvailable extends Error {
  constructor(cause: unknown) {
    super("The signing keys cannot be fetched", { cause });
    this.name = "KeysNotAvailable";
  }
}

/**
 * Whether a failure of the key resolver means the key set itself could not be fetched or read. That is a timeout, a
 * malformed set, a bad HTTP status or body (jose raises its bare JOSEError for those two), or any error that is not
 * from jose at all (a dropped connection is a TypeError). Complaints about the token, such as an unknown or ambiguous
 * key id, are subclasses of JOSEError and stay a 401.
 */
function isFetchFailure(failure: unknown): boolean {
  if (failure instanceof joseErrors.JWKSTimeout || failure instanceof joseErrors.JWKSInvalid) return true;
  if (!(failure instanceof joseErrors.JOSEError)) return true;
  return failure.code === joseErrors.JOSEError.code;
}

/** Wraps the resolver so that its fetch failures can be told apart from errors about the token. */
function tagFetchFailures(resolve: JWTVerifyGetKey): JWTVerifyGetKey {
  return async (header, token) => {
    try {
      return await resolve(header, token);
    } catch (failure) {
      throw isFetchFailure(failure) ? new KeysNotAvailable(failure) : failure;
    }
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Claims

// Only asymmetric algorithms, so that a token is never accepted on a shared secret or without a signature.
const ACCEPTED_ALGORITHMS = ["RS256", "RS384", "RS512", "ES256", "ES384", "PS256", "PS384", "PS512", "EdDSA"];

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []);

function claimAt(source: unknown, path: string): unknown {
  return path.split(".").reduce<unknown>((node, key) => (isObject(node) ? node[key] : undefined), source);
}

/**
 * Token contract v2: the tenant role is a group of the token's one organization, "/tenant-admin" or "/trader", listed
 * in `organization.<alias>.groups`. Keycloak copies the roles of an organization's groups into the realm roles of every
 * organization, so nothing maps a role onto those groups and the realm roles hold no tenant role.
 */
const ROLE_OF_GROUP: ReadonlyMap<string, string> = new Map([
  ["/tenant-admin", "tenant-admin"],
  ["/trader", "trader"],
]);
const isTenantRole = (role: string): boolean => [...ROLE_OF_GROUP.values()].includes(role);

interface Organization {
  alias: string;
  groups: string[];
}

/**
 * The organization claim is an object keyed by alias whose values hold the groups. A list of aliases, or a single alias
 * as text, is accepted without groups. A token may name exactly one organization.
 */
function organizationIn(payload: JWTPayload, claim: string): Organization | null {
  const raw = claimAt(payload, claim);
  let listed: Organization[];
  if (typeof raw === "string") listed = [{ alias: raw, groups: [] }];
  else if (Array.isArray(raw)) listed = strings(raw).map((alias) => ({ alias, groups: [] }));
  else if (isObject(raw)) listed = Object.entries(raw).map(([alias, entry]) => ({ alias, groups: strings(claimAt(entry, "groups")) }));
  else listed = [];

  if (listed.length > 1) throw unauthorized("The token belongs to more than one organization");
  return listed[0] ?? null;
}

/** The tenant role the groups grant: only if they name exactly one distinct tenant role. */
function tenantRoleFrom(groups: readonly string[]): string[] {
  const granted = new Set(groups.flatMap((group) => ROLE_OF_GROUP.get(group) ?? []));
  return granted.size === 1 ? [...granted] : [];
}

function contextOf(userId: string, payload: JWTPayload, options: AuthOptions): AuthContext {
  const organization = organizationIn(payload, options.tenantClaim);
  // A realm role named like a tenant role is dropped: only the organization's group can grant one.
  const realmRoles = strings(claimAt(payload, options.rolesClaim)).filter((role) => !isTenantRole(role));
  const { email, email_verified: verified } = payload;
  return {
    userId,
    roles: [...realmRoles, ...tenantRoleFrom(organization?.groups ?? [])],
    tenantId: organization?.alias ?? null,
    email: typeof email === "string" ? email : null,
    emailVerified: verified === true,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Authentication

/** The token of a "Bearer <token>" header; anything else is a 401 with the plain Bearer challenge. */
function bearerTokenOf(header: string | undefined): string {
  if (!header) throw unauthorized("A bearer token is required", "Bearer");
  const parts = header.split(" ");
  const [scheme, token] = parts;
  if (parts.length !== 2 || scheme?.toLowerCase() !== "bearer" || !token) {
    throw unauthorized("The Authorization header must be: Bearer <token>", "Bearer");
  }
  return token;
}

/** A hook that Fastify awaits: whatever it throws becomes the answer. */
export type RequestHook = (request: FastifyRequest, reply: FastifyReply) => Promise<void>;

/** Checks the bearer token of a request (signature, issuer, audience, and an exp that must be present) and returns its claims. */
function tokenVerifier(checks: TokenChecks): (request: FastifyRequest) => Promise<JWTPayload> {
  const getKey = tagFetchFailures(checks.getKey);

  return async (request) => {
    const token = bearerTokenOf(request.headers.authorization);
    try {
      const { payload } = await jwtVerify(token, getKey, {
        issuer: checks.issuer,
        audience: checks.audience,
        algorithms: ACCEPTED_ALGORITHMS,
        // A token without exp would otherwise never expire.
        requiredClaims: ["exp"],
      });
      return payload;
    } catch (failure) {
      if (failure instanceof KeysNotAvailable) {
        request.log.warn({ err: failure.cause }, "The signing keys of the identity provider cannot be fetched");
        throw identityProviderUnavailable();
      }
      request.log.info({ reason: failure instanceof Error ? failure.name : "unknown" }, "A token was rejected");
      throw unauthorized("The token is not valid");
    }
  };
}

/** onRequest hook: verifies the user's token and puts the caller on the request. */
export function authenticate(options: AuthOptions): RequestHook {
  const verify = tokenVerifier(options);
  return async (request, reply) => {
    const payload = await verify(request);
    if (!payload.sub) throw unauthorized("The token has no subject");

    const auth = contextOf(payload.sub, payload, options);
    request.auth = auth;
    request.log = reply.log = request.log.child({ userId: auth.userId, tenantId: auth.tenantId });
  };
}

/**
 * onRequest hook of a public endpoint that serves a signed-in caller better: no Authorization header is a visitor, and
 * a wrong one still a 401, so the web app learns that its token has run out.
 */
export function authenticateIfPresent(options: AuthOptions): RequestHook {
  const authenticateCaller = authenticate(options);
  return async (request, reply) => {
    if (request.headers.authorization !== undefined) await authenticateCaller(request, reply);
  };
}

/** onRequest hook of the internal endpoints: verifies the token of another service and notes which client it is. */
export function authenticateService(options: ServiceAuthOptions): RequestHook {
  const verify = tokenVerifier(options);
  return async (request, reply) => {
    const client = claimAt(await verify(request), options.clientClaim);
    request.serviceClient = typeof client === "string" ? client : null;
    request.log = reply.log = request.log.child({ serviceClient: request.serviceClient });
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Role checks

/** The tenant of the token this service verified; null for a visitor, a service or a token that was turned down. */
export function tenantOfRequest(request: FastifyRequest): string | null {
  return request.auth?.tenantId ?? null;
}

export interface Member {
  userId: string;
  /** The tenant of the token, a UUID in lower case. */
  tenantId: string;
  role: MarketRole;
}

const isPlatformAdmin = ({ roles }: AuthContext): boolean => roles.includes("platform-admin");

/** What the caller may be in the token's tenant. A platform admin is nothing there, whatever else the token says. */
export function marketRoleOf(auth: AuthContext): MarketRole | null {
  if (isPlatformAdmin(auth)) return null;
  return (["tenant-admin", "trader"] as const).find((candidate) => auth.roles.includes(candidate)) ?? null;
}

/**
 * Guard of the endpoints about a tenant's markets: the caller is a trader or a tenant admin of the tenant the token
 * names. A platform admin sees no tenant's data (403, even if the token also names a tenant or a tenant role), and
 * neither does a token with no tenant, with a tenant that is not a UUID, or with neither role. The tenant is the
 * token's, never the request's.
 */
export function requireMember(request: FastifyRequest): Member {
  const { auth } = request;
  if (!auth) throw unauthorized("A bearer token is required", "Bearer");
  if (isPlatformAdmin(auth)) throw forbidden("The platform-admin role has no access to a tenant's markets");
  const { tenantId } = auth;
  if (tenantId === null || !isTenantId(tenantId)) throw forbidden("The token does not belong to a tenant");

  const role = marketRoleOf(auth);
  if (role === null) throw forbidden("The trader or tenant-admin role is required");
  return { userId: auth.userId, tenantId: tenantId.toLowerCase(), role };
}

/** Guard of the endpoints that change something: a tenant admin of the token's tenant. */
export function requireTenantAdmin(request: FastifyRequest): Member {
  const member = requireMember(request);
  if (member.role !== "tenant-admin") throw forbidden("The tenant-admin role is required");
  return member;
}

const asHook =
  (guard: (request: FastifyRequest) => unknown): RequestHook =>
  (request) =>
    new Promise((resolve) => {
      guard(request);
      resolve();
    });

/** preValidation hook for any member: a caller without rights gets 403 before the query, path or body is validated. */
export const memberHook = asHook(requireMember);

/** preValidation hook for tenant admins: 403 comes before the body is validated. */
export const tenantAdminHook = asHook(requireTenantAdmin);

/**
 * preValidation hook of an internal endpoint: lets one client in. A user's token is signed by the same provider and may
 * have the same audience, but it was issued to the web app.
 */
export const onlyClient = (clientId: string): RequestHook =>
  asHook(({ serviceClient }) => {
    if (serviceClient !== clientId) throw forbidden("This endpoint is for another service");
  });
