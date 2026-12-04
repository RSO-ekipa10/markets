import { MARKET_STATUSES, OUTCOMES } from "../domain/market.js";

// JSON schemas of the routes: they validate the input and shape the output. They mirror contracts/openapi.yaml, and
// tests/contracts compares the routes with that file.
//
// The rules of a new market (question and description after trimming, the close time window, a price with two
// decimals, the funding bounds) are the domain's: they depend on trimming, on the clock and on settings, so the schema
// only checks the types and leaves the answer that names the field to the domain.
const uuid = { type: "string", format: "uuid" } as const;
const dateTime = { type: "string", format: "date-time" } as const;
const nullableDateTime = { type: ["string", "null"] } as const;
const nullableText = { type: ["string", "null"] } as const;
const status = { type: "string", enum: [...MARKET_STATUSES] } as const;

const fieldError = {
  type: "object",
  properties: { field: { type: "string" }, message: { type: "string" } },
} as const;

export const problemSchema = {
  type: "object",
  properties: {
    type: { type: "string" },
    title: { type: "string" },
    status: { type: "integer" },
    detail: { type: "string" },
    instance: { type: "string" },
    code: { type: "string" },
    errors: { type: "array", items: fieldError },
  },
} as const;

const market = {
  type: "object",
  properties: {
    id: uuid,
    tenantId: uuid,
    question: { type: "string" },
    description: { type: "string" },
    closeTime: dateTime,
    startingPrice: { type: "number" },
    fundingAmount: { type: "integer" },
    status,
    outcome: { type: ["string", "null"], enum: [...OUTCOMES, null] },
    version: { type: "integer" },
    createdBy: { type: "string" },
    createdAt: dateTime,
    updatedAt: dateTime,
    openedAt: nullableDateTime,
    closedAt: nullableDateTime,
    closedBy: nullableText,
    resolvedAt: nullableDateTime,
    resolvedBy: nullableText,
  },
} as const;

const errorResponses = { "4xx": problemSchema, "5xx": problemSchema } as const;

const marketParams = {
  type: "object",
  required: ["id"],
  properties: { id: uuid },
} as const;

export const schemas = {
  listMarkets: {
    querystring: {
      type: "object",
      additionalProperties: false,
      properties: {
        status,
        limit: { type: "integer", minimum: 1, maximum: 100 },
        cursor: { type: "string", minLength: 1, maxLength: 512 },
      },
    },
    response: {
      200: {
        type: "object",
        properties: { items: { type: "array", items: market }, nextCursor: { type: ["string", "null"] } },
      },
      ...errorResponses,
    },
  },
  getMarket: {
    params: marketParams,
    response: { 200: market, ...errorResponses },
  },
  createMarket: {
    body: {
      type: "object",
      additionalProperties: false,
      required: ["question", "closeTime", "startingPrice", "fundingAmount"],
      properties: {
        question: { type: "string" },
        description: { type: "string" },
        closeTime: { type: "string" },
        startingPrice: { type: "number" },
        fundingAmount: { type: "integer" },
      },
    },
    response: { 201: market, ...errorResponses },
  },
  openMarket: {
    params: marketParams,
    response: { 200: market, 202: market, ...errorResponses },
  },
  closeMarket: {
    params: marketParams,
    response: { 200: market, ...errorResponses },
  },
  resolveMarket: {
    params: marketParams,
    body: {
      type: "object",
      additionalProperties: false,
      required: ["outcome"],
      properties: { outcome: { type: "string", enum: [...OUTCOMES] } },
    },
    response: { 200: market, ...errorResponses },
  },
  health: {
    response: {
      200: { type: "object", properties: { status: { type: "string" } } },
      ...errorResponses,
    },
  },
} as const;
