import { describe, expect, it } from "vitest";
import { hashShareToken, newShareLink } from "../../src/domain/share-link.js";
import type { Market } from "../../src/domain/market.js";
import type { LinkType, WhoMayShare } from "../../src/domain/sharing.js";
import { CreateShareLink } from "../../src/usecases/create-share-link.js";
import { RevokeShareLink } from "../../src/usecases/revoke-share-link.js";
import type { Actor } from "../../src/usecases/ports.js";
import type { Visitor } from "../../src/usecases/use-cases.js";
import { randomShareTokens } from "../../src/adapters/system.js";
import {
  OTHER_ADMIN,
  TENANT_A,
  TENANT_B,
  createClosedMarket,
  createCore,
  createDraft,
  createOpenMarket,
  createSharedMarket,
  failingOutboxFor,
  racing,
  share,
  tenantAdmin,
  trader,
} from "./core.js";
import type { Core } from "./core.js";

const DAY_MS = 86_400_000;
const UNKNOWN_TOKEN = "u".repeat(43);

const linksIn = (core: Core) => core.store.snapshot().shareLinks;
const linkEventsIn = (core: Core) => core.store.snapshot().outbox.filter((row) => row.type.includes("ShareLink"));
const inDays = (core: Core, days: number): string => new Date(core.clock.now().getTime() + days * DAY_MS).toISOString();
const revoke = (core: Core, marketId: string, linkId: string, by: Actor = tenantAdmin()) => core.useCases.revokeShareLink.execute({ actor: by, marketId, linkId });
const list = (core: Core, marketId: string, by: Actor = tenantAdmin()) => core.useCases.listShareLinks.execute({ actor: by, marketId });
const suspend = (core: Core) => core.store.repositories.tenants.applyStatus(TENANT_A, "suspended", 1);

describe("CreateShareLink", () => {
  it("returns the token and stores its hash and nothing that could be turned back into it", async () => {
    const core = await createCore();
    const market = await createSharedMarket(core);

    const { token, link } = await share(core, market, trader(), { type: "profiles", emails: ["Ana@Example.test"], expiresAt: inDays(core, 7) });

    const [stored] = linksIn(core);
    expect(stored).toMatchObject({
      id: link.id, tenantId: TENANT_A, marketId: market.id, type: "profiles", emails: ["ana@example.test"], createdBy: "trader-1", createdAt: core.clock.now(), revokedAt: null,
    });
    expect(stored?.tokenHash).toBe(hashShareToken(token));
    expect(link).toMatchObject({ status: "active", createdBy: "trader-1" });
    expect(link).not.toHaveProperty("tokenHash");
    expect(JSON.stringify(core.store.snapshot())).not.toContain(token);
  });

  it("writes the event together with the link: when the outbox fails there is no link either", async () => {
    const core = await createCore();
    const market = await createSharedMarket(core);
    const failing = new CreateShareLink({ ...core.deps, store: failingOutboxFor(core.store, market.id), tokens: randomShareTokens }, core.rules);

    await expect(failing.execute({ actor: tenantAdmin(), marketId: market.id, type: "everyone" })).rejects.toThrow("store error");
    expect(linksIn(core)).toEqual([]);

    const { link } = await share(core, market);
    expect(linkEventsIn(core)).toMatchObject([
      { aggregateId: market.id, subject: `chance.markets.ShareLinkCreated.${TENANT_A}`, payload: { correlationid: "corr-admin-1", causationid: "req-admin-1", data: { shareLinkId: link.id } } },
    ]);
  });

  it("logs the link by its id, without the token and the addresses", async () => {
    const core = await createCore();
    const market = await createSharedMarket(core);

    const { token, link } = await share(core, market, tenantAdmin(), { type: "profiles", emails: ["ana@example.test"] });

    expect(core.logger.lines).toContainEqual({
      level: "info",
      message: "Share link created",
      fields: { tenantId: TENANT_A, marketId: market.id, shareLinkId: link.id, linkType: "profiles", correlationId: "corr-admin-1" },
    });
    expect(JSON.stringify(core.logger.lines)).not.toMatch(new RegExp(`${token}|${hashShareToken(token)}|ana@example`));
  });

  describe("the sharing policy", () => {
    const cases: Array<[WhoMayShare, "admin" | "trader", LinkType, "made" | "forbidden"]> = [
      ["none", "admin", "members", "forbidden"],
      ["admins", "trader", "members", "forbidden"],
      ["admins", "admin", "members", "made"],
      ["members", "trader", "members", "made"],
      ["members", "admin", "everyone", "forbidden"],
      ["members", "trader", "profiles", "forbidden"],
    ];

    it.each(cases)("lets %s make links for members; a link by one %s for %s is %s", async (whoMayShare, by, type, outcome) => {
      const core = await createCore();
      const market = await createOpenMarket(core, tenantAdmin(), { sharing: { whoMayShare, linkTypes: ["members"] } });
      const emails = type === "profiles" ? ["ana@example.test"] : undefined;

      const attempt = share(core, market, by === "admin" ? tenantAdmin(OTHER_ADMIN) : trader(), { type, emails });

      if (outcome === "made") await expect(attempt).resolves.toMatchObject({ link: { type } });
      else await expect(attempt).rejects.toMatchObject({ kind: "forbidden", code: "forbidden" });
      expect(linksIn(core)).toHaveLength(outcome === "made" ? 1 : 0);
    });
  });

  it("shares a market that is open, closed or resolved, and answers invalid_state for one that only admins see", async () => {
    const core = await createCore();
    const closed = await createClosedMarket(core);
    await expect(share(core, closed, tenantAdmin(), { type: "members" })).resolves.toBeDefined();
    const resolved = await core.useCases.resolveMarket.execute({ actor: tenantAdmin(), marketId: closed.id, outcome: "YES" });
    await expect(share(core, resolved, tenantAdmin(), { type: "members" })).resolves.toBeDefined();

    const draft = await createDraft(core);
    await expect(share(core, draft, tenantAdmin(), { type: "members" })).rejects.toMatchObject({ kind: "conflict", code: "invalid_state" });
    // A trader does not learn that there is a draft.
    await expect(share(core, draft, trader(), { type: "members" })).rejects.toMatchObject({ kind: "not_found" });
  });

  it.each([
    ["addresses that are missing", { type: "profiles" as const }, "emails"],
    ["an address that is none", { type: "profiles" as const, emails: ["ana"] }, "emails.0"],
    ["addresses on another type", { type: "everyone" as const, emails: ["ana@example.test"] }, "emails"],
    ["an expiry in the past", { expiresAt: "2026-01-01T00:00:00Z" }, "expiresAt"],
  ])("refuses %s as a validation error of the field, and stores nothing", async (_what, link, field) => {
    const core = await createCore();
    const market = await createSharedMarket(core);

    await expect(share(core, market, tenantAdmin(), link)).rejects.toMatchObject({ kind: "validation", fields: [{ field }] });
    expect(linksIn(core)).toEqual([]);
  });

  it("allows one person 20 active links to a market, and one more for each that is revoked or expires", async () => {
    const core = await createCore();
    const market = await createSharedMarket(core);
    const tooMany = { kind: "conflict", code: "too_many_share_links" };
    const first = await share(core, market, trader());
    await share(core, market, trader(), { expiresAt: inDays(core, 1) });
    for (let n = 3; n <= 20; n += 1) await share(core, market, trader());

    await expect(share(core, market, trader())).rejects.toMatchObject(tooMany);
    expect(linksIn(core)).toHaveLength(20);
    expect(linkEventsIn(core)).toHaveLength(20);

    await revoke(core, market.id, first.link.id, trader());
    await share(core, market, trader());
    await expect(share(core, market, trader())).rejects.toMatchObject(tooMany);

    core.clock.advanceMs(DAY_MS);
    await share(core, market, trader());
    await expect(share(core, market, trader())).rejects.toMatchObject(tooMany);
  });

  it("lets one person make and revoke 50 links in 24 hours, to whatever markets, and the next once the first is a day old", async () => {
    const core = await createCore();
    const markets = [await createSharedMarket(core), await createSharedMarket(core), await createSharedMarket(core)];
    const [market] = markets as [Market, ...Market[]];
    let made = 0;
    const round = async () => {
      const target = markets[made % markets.length] ?? market;
      const { link } = await share(core, target, trader());
      made += 1;
      await revoke(core, target.id, link.id, trader());
    };
    await round();
    const firstMadeAt = core.clock.now().getTime();
    for (let n = 2; n <= 50; n += 1) await round();

    const refused = { kind: "too_many", code: "share_link_limit_reached", message: "You have made 50 share links in the last 24 hours; try again later" };
    for (const target of markets) await expect(share(core, target, trader())).rejects.toMatchObject(refused);
    expect(linksIn(core)).toHaveLength(50);
    expect(linkEventsIn(core)).toHaveLength(100);
    await expect(share(core, market, tenantAdmin())).resolves.toBeDefined();

    // share() moves the clock on by a millisecond before it asks.
    core.clock.advanceMs(firstMadeAt + DAY_MS - core.clock.now().getTime() - 2);
    await expect(round()).rejects.toMatchObject({ ...refused, retryAfterSeconds: 1 });
    await round();
    await expect(share(core, market, trader())).resolves.toBeDefined();
  });

  it("counts the links a person makes in another organization too, and says after how many seconds there is room", async () => {
    const core = await createCore();
    core.rules.limits = { ...core.rules.limits, shareLinks: 2 };
    const market = await createSharedMarket(core);
    const elsewhere = await createSharedMarket(core, tenantAdmin("admin-1", TENANT_B));
    await share(core, market, trader());
    core.clock.advanceMs(3_600_000);
    await share(core, elsewhere, trader("trader-1", TENANT_B));

    core.clock.advanceMs(3_600_000);
    // Two hours after the first one; share() adds some milliseconds, which round up to the same second.
    const refusal = { code: "share_link_limit_reached", retryAfterSeconds: 22 * 3600 };
    await expect(share(core, market, trader())).rejects.toMatchObject(refusal);
    await expect(share(core, elsewhere, trader("trader-1", TENANT_B))).rejects.toMatchObject(refusal);
    await expect(share(core, market, trader("trader-2"))).resolves.toBeDefined();
  });

  it("counts the active links of each person and each market apart", async () => {
    const core = await createCore();
    const [market, other] = [await createSharedMarket(core), await createSharedMarket(core)];
    for (let n = 1; n <= 20; n += 1) await share(core, market, trader());

    await expect(share(core, market, tenantAdmin())).resolves.toBeDefined();
    await expect(share(core, other, trader())).resolves.toBeDefined();
  });

  it("is refused in a suspended tenant and in one that is not set up", async () => {
    const core = await createCore();
    const market = await createSharedMarket(core);
    await suspend(core);
    await expect(share(core, market)).rejects.toMatchObject({ code: "tenant_suspended" });

    const empty = await createCore({ provision: false });
    await expect(share(empty, market)).rejects.toMatchObject({ code: "tenant_not_ready" });
  });
});

describe("ListShareLinks", () => {
  it("gives an admin every link of the market and a trader the own ones, newest first, with their status", async () => {
    const core = await createCore();
    const market = await createSharedMarket(core);
    const other = await createSharedMarket(core);
    const ofAdmin = await share(core, market, tenantAdmin(), { expiresAt: inDays(core, 1) });
    const ofTrader = await share(core, market, trader("trader-1"));
    const ofOtherTrader = await share(core, market, trader("trader-2"));
    await share(core, other, trader("trader-1"));
    await revoke(core, market.id, ofTrader.link.id);
    core.clock.advanceMs(2 * DAY_MS);

    expect((await list(core, market.id)).items.map(({ id, status }) => [id, status])).toEqual([
      [ofOtherTrader.link.id, "active"],
      [ofTrader.link.id, "revoked"],
      [ofAdmin.link.id, "expired"],
    ]);
    expect((await list(core, market.id, trader("trader-1"))).items.map(({ id }) => id)).toEqual([ofTrader.link.id]);
    expect(JSON.stringify(await list(core, market.id))).not.toContain(hashShareToken(ofAdmin.token));
  });

  it("pages through the links with a cursor", async () => {
    const core = await createCore();
    const market = await createSharedMarket(core);
    const made: string[] = [];
    for (let n = 0; n < 3; n += 1) made.unshift((await share(core, market)).link.id);

    const first = await core.useCases.listShareLinks.execute({ actor: tenantAdmin(), marketId: market.id, limit: 2 });
    expect(first.items.map(({ id }) => id)).toEqual(made.slice(0, 2));
    const second = await core.useCases.listShareLinks.execute({ actor: tenantAdmin(), marketId: market.id, limit: 2, cursor: first.nextCursor ?? undefined });
    expect(second.items.map(({ id }) => id)).toEqual(made.slice(2));
    expect(second.nextCursor).toBeNull();
  });

  it("does not say that a market exists which the caller may not see", async () => {
    const core = await createCore();
    const draft = await createDraft(core);
    await expect(list(core, draft.id, trader())).rejects.toMatchObject({ kind: "not_found" });
    await expect(list(core, draft.id, tenantAdmin())).resolves.toMatchObject({ items: [] });
  });
});

describe("RevokeShareLink", () => {
  it("lets the maker and any admin take a link back, and writes one event however often it is repeated", async () => {
    const core = await createCore();
    const market = await createSharedMarket(core);
    const mine = await share(core, market, trader("trader-1"));
    const theirs = await share(core, market, trader("trader-2"));

    await revoke(core, market.id, mine.link.id, trader("trader-1"));
    const revokedAt = core.clock.now();
    core.clock.tick();
    await revoke(core, market.id, mine.link.id, trader("trader-1"));
    await revoke(core, market.id, mine.link.id, tenantAdmin(OTHER_ADMIN));
    await revoke(core, market.id, theirs.link.id, tenantAdmin(OTHER_ADMIN));

    expect(linksIn(core).map(({ revokedAt: at }) => at)).toEqual([revokedAt, core.clock.now()]);
    const revocations = linkEventsIn(core).filter((row) => row.type.includes("Revoked"));
    expect(revocations.map((row) => row.payload.data)).toEqual([
      { marketId: market.id, shareLinkId: mine.link.id, actorId: "trader-1", revokedAt: revokedAt.toISOString() },
      { marketId: market.id, shareLinkId: theirs.link.id, actorId: OTHER_ADMIN, revokedAt: core.clock.now().toISOString() },
    ]);
  });

  it("writes one event when two revoke the link at the same time", async () => {
    const core = await createCore();
    const market = await createSharedMarket(core);
    const { link } = await share(core, market);
    // The other request commits after this one has read the link.
    const slow = new RevokeShareLink({ ...core.deps, store: racing(core.store, () => revoke(core, market.id, link.id, tenantAdmin(OTHER_ADMIN))) });

    await slow.execute({ actor: tenantAdmin(), marketId: market.id, linkId: link.id });

    const revocations = linkEventsIn(core).filter((row) => row.type.includes("Revoked"));
    expect(revocations.map((row) => row.payload.data)).toMatchObject([{ actorId: OTHER_ADMIN }]);
  });

  it("answers not found for another trader's link, for a link of another market and for one that never was", async () => {
    const core = await createCore();
    const market = await createSharedMarket(core);
    const other = await createSharedMarket(core);
    const { link } = await share(core, market, trader("trader-2"));

    const refused = { kind: "not_found", message: "There is no such share link" };
    await expect(revoke(core, market.id, link.id, trader("trader-1"))).rejects.toMatchObject(refused);
    await expect(revoke(core, other.id, link.id)).rejects.toMatchObject(refused);
    await expect(revoke(core, market.id, market.id)).rejects.toMatchObject(refused);
    expect(linksIn(core)[0]?.revokedAt).toBeNull();
  });

  it("works in a suspended tenant, which can still take access away", async () => {
    const core = await createCore();
    const market = await createSharedMarket(core);
    const { link, token } = await share(core, market);
    await suspend(core);

    await revoke(core, market.id, link.id);

    await expect(core.useCases.lookupSharedMarket.execute({ token, visitor: null })).rejects.toMatchObject({ kind: "not_found" });
  });
});

const visitor = (changes: Partial<Visitor> = {}): Visitor => ({ tenantId: null, role: null, email: null, emailVerified: false, ...changes });
const member = visitor({ tenantId: TENANT_A, role: "trader" });
const memberElsewhere = visitor({ tenantId: TENANT_B, role: "tenant-admin" });
const ana = { email: "Ana@example.test", emailVerified: true };

describe("LookupSharedMarket", () => {
  const cases: Array<[LinkType, string, Visitor | null, string[], "shown" | "refused"]> = [
    ["everyone", "someone who has not signed in", null, ["sign_in"], "shown"],
    ["everyone", "a user without an organization", visitor(), ["join"], "shown"],
    ["everyone", "a member of another organization", memberElsewhere, ["join"], "shown"],
    ["everyone", "a member", member, ["trade"], "shown"],
    ["members", "someone who has not signed in", null, ["sign_in"], "refused"],
    ["members", "a user without an organization", visitor(), ["switch_organization"], "refused"],
    ["members", "a member of another organization", memberElsewhere, ["switch_organization"], "refused"],
    ["members", "a token of the organization without a role", visitor({ tenantId: TENANT_A }), ["switch_organization"], "refused"],
    ["members", "a member", member, ["trade"], "shown"],
    ["profiles", "someone who has not signed in", null, ["sign_in"], "refused"],
    ["profiles", "a listed user of no organization", visitor(ana), ["join"], "shown"],
    ["profiles", "a listed member of another organization", { ...memberElsewhere, ...ana }, ["join"], "shown"],
    ["profiles", "a listed member", { ...member, ...ana }, ["trade"], "shown"],
    ["profiles", "a listed address that is not verified", visitor({ ...ana, emailVerified: false }), [], "refused"],
    ["profiles", "an address that is not listed", visitor({ email: "eva@example.test", emailVerified: true }), [], "refused"],
    ["profiles", "a member who is not listed", member, [], "refused"],
  ];

  it.each(cases.map(([type, who, person, next, outcome]) => ({ type, who, person, next, outcome })))("a link for $type opened by $who: $outcome, next $next", async ({ type, person, next, outcome }) => {
    const core = await createCore();
    const market = await createSharedMarket(core);
    const { token } = await share(core, market, tenantAdmin(), { type, ...(type === "profiles" ? { emails: ["ana@example.test"] } : {}) });

    const lookup = core.useCases.lookupSharedMarket.execute({ token, visitor: person });

    if (outcome === "shown") {
      expect(await lookup).toEqual({
        linkType: type,
        market: { id: market.id, question: market.question, status: "open", closeTime: market.closeTime },
        organization: { alias: TENANT_A, name: "Organization aa" },
        next,
      });
      return;
    }
    const error = await lookup.then(() => null, (refusal: unknown) => refusal);
    expect(error).toMatchObject({ kind: "forbidden", code: "share_link_not_permitted" });
    // The name is for someone who may be a member with another token, and for nobody else.
    const name = next.includes("switch_organization") ? "Organization aa" : null;
    expect((error as { extensions: unknown }).extensions).toEqual({ organization: { name }, next });
    expect(JSON.stringify(error)).not.toContain(market.id);
  });

  it("offers no trade once the market is closed, and shows it without a name when none is known", async () => {
    const core = await createCore();
    const market = await createSharedMarket(core);
    const { token } = await share(core, market);
    await core.useCases.closeMarket.execute({ actor: tenantAdmin(), marketId: market.id });
    core.store.repositories.tenants.displayNameOf = () => Promise.resolve(null);

    expect(await core.useCases.lookupSharedMarket.execute({ token, visitor: member })).toMatchObject({
      market: { status: "closed" },
      organization: { alias: TENANT_A, name: null },
      next: [],
    });
  });

  it.each<[string, Visitor | null, string[], string[]]>([
    ["someone who has not signed in", null, ["sign_in"], ["sign_in"]],
    ["a user without an organization", visitor(), [], ["join"]],
    ["a member of another organization", memberElsewhere, [], ["join"]],
    ["a member", member, [], ["trade"]],
  ])("shows the market of a suspended organization to %s without offering what would be refused", async (_who, person, suspended, reactivated) => {
    const core = await createCore();
    const market = await createSharedMarket(core);
    const { token } = await share(core, market);
    await suspend(core);

    expect(await core.useCases.lookupSharedMarket.execute({ token, visitor: person })).toMatchObject({ market: { id: market.id, status: "open" }, next: suspended });

    await core.store.repositories.tenants.applyStatus(TENANT_A, "active", 2);
    expect((await core.useCases.lookupSharedMarket.execute({ token, visitor: person })).next).toEqual(reactivated);
  });

  it("offers a join while another organization is suspended", async () => {
    const core = await createCore();
    const { token } = await share(core, await createSharedMarket(core));
    await core.store.repositories.tenants.applyStatus(TENANT_B, "suspended", 1);

    expect((await core.useCases.lookupSharedMarket.execute({ token, visitor: memberElsewhere })).next).toEqual(["join"]);
  });
});

describe("AdmitShareLink", () => {
  const admit = (core: Core, token: string, userEmail: string | null = null, emailVerified = false) =>
    core.useCases.admitShareLink.execute({ token, userEmail, emailVerified });

  it("lets in whom the type names, adds nobody through a members link, and changes nothing", async () => {
    const core = await createCore();
    const market = await createSharedMarket(core);
    const everyone = await share(core, market);
    const members = await share(core, market, tenantAdmin(), { type: "members" });
    const profiles = await share(core, market, tenantAdmin(), { type: "profiles", emails: ["ana@example.test"] });
    const before = core.store.snapshot();

    const of = { tenantId: TENANT_A, marketId: market.id };
    expect(await admit(core, everyone.token)).toEqual({ decision: "join", linkType: "everyone", ...of });
    expect(await admit(core, members.token, "ana@example.test", true)).toEqual({ decision: "members_only", linkType: "members", ...of });
    expect(await admit(core, profiles.token, "ANA@example.test", true)).toEqual({ decision: "join", linkType: "profiles", ...of });
    for (const [email, verified] of [["ana@example.test", false], ["eva@example.test", true], [null, true]] as const) {
      expect(await admit(core, profiles.token, email, verified)).toEqual({ decision: "denied", linkType: "profiles", ...of });
    }
    expect(core.store.snapshot()).toEqual(before);
  });

  it("answers for a suspended tenant too, since tenants refuses the join", async () => {
    const core = await createCore();
    const { token } = await share(core, await createSharedMarket(core));
    await suspend(core);

    expect(await admit(core, token)).toMatchObject({ decision: "join" });
  });
});

describe("a token that opens nothing", () => {
  /** What lookup and admission say to the token. */
  const answersTo = async (core: Core, token: string): Promise<unknown[]> => [
    await core.useCases.lookupSharedMarket.execute({ token, visitor: member }).catch((error: unknown) => error),
    await core.useCases.admitShareLink.execute({ token, userEmail: null, emailVerified: false }).catch((error: unknown) => error),
  ];

  it("is answered the same by lookup and admission, whether it never was, has expired, was revoked or leads to no visible market", async () => {
    const core = await createCore();
    const market = await createSharedMarket(core);
    const expiring = await share(core, market, tenantAdmin(), { expiresAt: inDays(core, 1) });
    const revoked = await share(core, market);
    await revoke(core, market.id, revoked.link.id);
    // No use case makes a link of a draft; the row could only come from outside.
    const draft = await createDraft(core);
    const tenant = await core.store.forTenant(TENANT_A);
    const ofDraft = { id: draft.id, tenantId: TENANT_A, marketId: draft.id, type: "everyone", createdBy: "admin-1", now: core.clock.now() } as const;
    await tenant?.repositories.shareLinks.insert(newShareLink({ ...ofDraft, tokenHash: hashShareToken("d".repeat(43)) }));
    const valid = await share(core, market);
    core.clock.advanceMs(DAY_MS);

    const answers: unknown[] = [];
    for (const token of [UNKNOWN_TOKEN, expiring.token, revoked.token, "d".repeat(43)]) answers.push(...(await answersTo(core, token)));
    core.store.forTenant = () => Promise.resolve(null);
    answers.push(...(await answersTo(core, valid.token)));

    expect(answers).toHaveLength(10);
    for (const answer of answers) expect(answer).toMatchObject({ kind: "not_found", code: "not_found", message: "No valid share link has this token", fields: [] });
  });

  it("works until the moment it expires", async () => {
    const core = await createCore();
    const { token } = await share(core, await createSharedMarket(core), tenantAdmin(), { expiresAt: inDays(core, 1) });
    // share() moves the clock on by the millisecond that the expiry was computed before.
    core.clock.advanceMs(DAY_MS - 2);
    await expect(core.useCases.lookupSharedMarket.execute({ token, visitor: null })).resolves.toBeDefined();
    core.clock.tick();
    await expect(core.useCases.lookupSharedMarket.execute({ token, visitor: null })).rejects.toMatchObject({ kind: "not_found" });
  });
});

describe("two organizations", () => {
  it("cannot make, see or revoke each other's links, not even as admins who know the ids", async () => {
    const core = await createCore();
    const market = await createSharedMarket(core);
    const { link } = await share(core, market);
    const before = core.store.snapshot();
    const foreign = tenantAdmin("admin-9", TENANT_B);

    await expect(share(core, market, foreign)).rejects.toMatchObject({ kind: "not_found" });
    await expect(list(core, market.id, foreign)).rejects.toMatchObject({ kind: "not_found" });
    await expect(revoke(core, market.id, link.id, foreign)).rejects.toMatchObject({ kind: "not_found" });
    expect(core.store.snapshot()).toEqual(before);
  });
});
