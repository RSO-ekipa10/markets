import { SignJWT, exportJWK, generateKeyPair } from "jose";
import type { JWTVerifyGetKey } from "jose";

export const ISSUER = "http://localhost:8081/realms/test";
export const AUDIENCE = "chance-test";
/** Of the tokens between services; another one than the users', so that a mix-up shows. */
export const INTERNAL_AUDIENCE = "chance-test-internal";
/** The key id in the header of every token the test keys sign. */
export const KEY_ID = "test-key";

const DEFAULT_LIFETIME_SECONDS = 300;

export interface TokenOptions {
  /** The subject. Default "user-1". */
  sub?: string;
  issuer?: string;
  audience?: string;
  /** The "kid" in the token header. Default KEY_ID. */
  kid?: string;
  /** Seconds from now; negative = already expired. Default 300. */
  expiresIn?: number;
  /** Leave the exp claim out altogether (expiresIn is then ignored). */
  noExpiry?: boolean;
  /**
   * The roles of the user, as shorthand: "trader" and "tenant-admin" become the group "/trader" or "/tenant-admin" of
   * every organization in `organization`; any other role, such as "platform-admin", is a realm role. Default none.
   */
  roles?: string[];
  /** Realm roles exactly as given, also "trader" or "tenant-admin" (to test that these count for nothing). */
  realmAccessRoles?: string[];
  /** Further groups of the organization, as Keycloak's group mapper writes them, added to those from `roles`. */
  groups?: string[];
  /**
   * The organization claim. An array of aliases is sent the way Keycloak's group mapper sends it: an object keyed by
   * alias, each value holding the groups. An object keyed by alias is sent as given; an entry without `groups` gets
   * them. A string is sent as it is.
   */
  organization?: string[] | Record<string, unknown> | string | null;
  /** Claims merged last, exactly as given: the e-mail claims, "azp", or a shape Keycloak would not send. */
  claims?: Record<string, unknown>;
}

const TENANT_ROLE_GROUPS = new Map([
  ["trader", "/trader"],
  ["tenant-admin", "/tenant-admin"],
]);

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function organizationClaim({ organization, roles = [], groups = [] }: TokenOptions): unknown {
  const memberOf = [...roles.map((role) => TENANT_ROLE_GROUPS.get(role)).filter((group) => group !== undefined), ...groups];
  if (Array.isArray(organization)) {
    return Object.fromEntries(organization.map((alias) => [alias, { groups: memberOf }]));
  }
  if (!isObject(organization)) return organization;
  const withGroups = Object.entries(organization).map(([alias, entry]) => {
    const own = isObject(entry) ? entry : {};
    return [alias, "groups" in own ? own : { ...own, groups: memberOf }] as const;
  });
  return Object.fromEntries(withGroups);
}

function payloadOf(options: TokenOptions): Record<string, unknown> {
  const realmRoles = [...(options.roles ?? []).filter((role) => !TENANT_ROLE_GROUPS.has(role)), ...(options.realmAccessRoles ?? [])];
  const payload: Record<string, unknown> = { realm_access: { roles: realmRoles } };
  if (options.organization != null) payload["organization"] = organizationClaim(options);
  return Object.assign(payload, options.claims);
}

/** Local RSA keys: tokens are really signed and really verified, only the JWKS download is replaced. */
export async function createTestKeys() {
  const trusted = await generateKeyPair("RS256");
  const stranger = await generateKeyPair("RS256");
  const getKey: JWTVerifyGetKey = () => Promise.resolve(trusted.publicKey);

  const signWith = async (key: typeof trusted.privateKey, options: TokenOptions): Promise<string> => {
    const jwt = new SignJWT(payloadOf(options))
      .setProtectedHeader({ alg: "RS256", kid: options.kid ?? KEY_ID })
      .setIssuer(options.issuer ?? ISSUER)
      .setAudience(options.audience ?? AUDIENCE)
      .setSubject(options.sub ?? "user-1")
      .setIssuedAt();
    if (!options.noExpiry) {
      jwt.setExpirationTime(Math.floor(Date.now() / 1000) + (options.expiresIn ?? DEFAULT_LIFETIME_SECONDS));
    }
    return jwt.sign(key);
  };

  return {
    getKey,
    sign: (options: TokenOptions = {}) => signWith(trusted.privateKey, options),
    /** A token signed with a key the service does not trust. */
    signWithOtherKey: (options: TokenOptions = {}) => signWith(stranger.privateKey, options),
    /** What a key server publishes for the trusted key. */
    jwks: async () => ({ keys: [{ ...(await exportJWK(trusted.publicKey)), kid: KEY_ID, alg: "RS256", use: "sig" }] }),
  };
}
