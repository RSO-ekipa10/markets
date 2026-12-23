import { MARKET_STATUSES, OUTCOMES } from "../domain/market.js";
import { SHARE_TOKEN_PATTERN } from "../domain/share-link.js";
import { LINK_TYPES, WHO_MAY_SHARE } from "../domain/sharing.js";

// JSON schemas of the routes: they check what comes in and shape what goes out, and follow contracts/openapi.yaml
// (tests/contracts compares the two).
//
// What makes a new market acceptable (trimmed question and description, the close time window, a price with two
// decimals, the funding bounds) belongs to the domain, since it depends on trimming, on the clock and on settings.
// The schemas here check types only and leave the answer that names the field to the domain. The same goes for the
// addresses and the expiry of a share link.

type Schema = Record<string, unknown>;

const text: Schema = { type: "string" };
const integer: Schema = { type: "integer" };
const number: Schema = { type: "number" };
const uuid: Schema = { type: "string", format: "uuid" };
const timestamp: Schema = { type: "string", format: "date-time" };
/** Answers are not format-checked, so a nullable text and a nullable timestamp look the same. */
const orNull = (type: string): Schema => ({ type: [type, "null"] });
const oneOf = (values: readonly string[]): Schema => ({ type: "string", enum: [...values] });
const listOf = (items: Schema, limits: Schema = {}): Schema => ({ type: "array", items, ...limits });

/** An object whose members are given as pairs, so that their order (the order of the JSON answer) stays explicit. */
const shape = (members: ReadonlyArray<readonly [string, Schema]>): Schema => ({ type: "object", properties: Object.fromEntries(members) });

/** An input object: no members beyond the listed ones. */
const strictObject = (members: Record<string, Schema>, required: readonly string[] = []): Schema => ({
  type: "object",
  additionalProperties: false,
  ...(required.length > 0 ? { required } : {}),
  properties: members,
});

const status = oneOf(MARKET_STATUSES);

const problem = shape([
  ["type", text],
  ["title", text],
  ["status", integer],
  ["detail", text],
  ["instance", text],
  ["code", text],
  // What a share link's refusal adds; every other problem goes out without them.
  ["organization", shape([["name", orNull("string")]])],
  ["next", listOf(text)],
  ["errors", listOf(shape([["field", text], ["message", text]]))],
]);

const linkType = oneOf(LINK_TYPES);

const market = shape([
  ["id", uuid],
  ["tenantId", uuid],
  ["question", text],
  ["description", text],
  ["closeTime", timestamp],
  ["startingPrice", number],
  ["fundingAmount", integer],
  ["status", status],
  ["outcome", { type: ["string", "null"], enum: [...OUTCOMES, null] }],
  ["version", integer],
  ["createdBy", text],
  ["createdAt", timestamp],
  ["updatedAt", timestamp],
  ["openedAt", orNull("string")],
  ["closedAt", orNull("string")],
  ["closedBy", orNull("string")],
  ["resolvedAt", orNull("string")],
  ["resolvedBy", orNull("string")],
  ["sharing", shape([["whoMayShare", text], ["linkTypes", listOf(text)]])],
]);

const shareLinkMembers: ReadonlyArray<readonly [string, Schema]> = [
  ["id", uuid],
  ["marketId", uuid],
  ["type", linkType],
  ["status", text],
  ["emails", listOf(text)],
  ["createdBy", text],
  ["createdAt", timestamp],
  ["expiresAt", orNull("string")],
  ["revokedAt", orNull("string")],
];

const sharedMarket = shape([
  ["linkType", linkType],
  ["market", shape([["id", uuid], ["question", text], ["status", status], ["closeTime", timestamp]])],
  ["organization", shape([["alias", uuid], ["name", orNull("string")]])],
  ["next", listOf(text)],
]);

/** A route's answers: the given ones by status code, and the problem for any 4xx and 5xx. */
const answers = (success: Record<number, Schema>): Record<string | number, Schema> => ({ ...success, "4xx": problem, "5xx": problem });

const pageOf = (item: Schema): Schema => shape([["items", listOf(item)], ["nextCursor", orNull("string")]]);

const paging: Record<string, Schema> = {
  limit: { type: "integer", minimum: 1, maximum: 100 },
  cursor: { type: "string", minLength: 1, maxLength: 512 },
};

const pathWithId: Schema = { type: "object", required: ["id"], properties: { id: uuid } };

const shareToken: Schema = { type: "string", pattern: SHARE_TOKEN_PATTERN.source };

/** The routes that change one market, named by the path: they differ in the success codes and in the body. */
const marketAction = (success: Record<number, Schema>, body?: Schema) => ({
  params: pathWithId,
  ...(body ? { body } : {}),
  response: answers(success),
});

export const schemas = {
  listMarkets: {
    querystring: strictObject({ status, ...paging }),
    response: answers({ 200: pageOf(market) }),
  },
  getMarket: marketAction({ 200: market }),
  createMarket: {
    body: strictObject(
      {
        question: text, description: text, closeTime: text, startingPrice: number, fundingAmount: integer,
        sharing: strictObject({ whoMayShare: oneOf(WHO_MAY_SHARE), linkTypes: listOf(linkType, { maxItems: LINK_TYPES.length }) }),
      },
      ["question", "closeTime", "startingPrice", "fundingAmount"],
    ),
    response: answers({ 201: market }),
  },
  openMarket: marketAction({ 200: market, 202: market }),
  closeMarket: marketAction({ 200: market }),
  resolveMarket: marketAction({ 200: market }, strictObject({ outcome: oneOf(OUTCOMES) }, ["outcome"])),
  createShareLink: marketAction(
    { 201: shape([...shareLinkMembers, ["token", text], ["urlPath", text]]) },
    strictObject({ type: linkType, emails: listOf(text), expiresAt: text }, ["type"]),
  ),
  listShareLinks: { ...marketAction({ 200: pageOf(shape(shareLinkMembers)) }), querystring: strictObject(paging) },
  revokeShareLink: {
    params: { type: "object", required: ["id", "linkId"], properties: { id: uuid, linkId: uuid } },
    response: answers({ 204: { type: "null" } }),
  },
  lookupSharedMarket: { body: strictObject({ token: shareToken }, ["token"]), response: answers({ 200: sharedMarket }) },
  admitShareLink: {
    body: strictObject(
      { token: shareToken, userEmail: { type: ["string", "null"], maxLength: 320 }, emailVerified: { type: "boolean" } },
      ["token", "userEmail", "emailVerified"],
    ),
    response: answers({ 200: shape([["decision", text], ["linkType", linkType], ["tenantId", uuid], ["marketId", uuid]]) }),
  },
  health: { response: answers({ 200: shape([["status", text]]) }) },
};
