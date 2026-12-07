import { readFileSync } from "node:fs";
import { Ajv } from "ajv";
import { Ajv2020 } from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { parse } from "yaml";

type Spec = Record<string, any>;
type ValidatorFactory = Pick<Ajv, "compile">;

const loadSpec = (file: string): Spec => parse(readFileSync(new URL(`../../contracts/${file}`, import.meta.url), "utf8")) as Spec;

export const openapi = loadSpec("openapi.yaml");
export const asyncapi = loadSpec("asyncapi.yaml");
/** What markets expects of trading's funding endpoint (contracts/outgoing). */
export const tradingFunding = loadSpec("outgoing/trading-market-funding.openapi.yaml");

function withFormats<T extends Ajv>(ajv: T): T {
  addFormats.default(ajv);
  return ajv;
}

// OpenAPI 3.1 uses JSON Schema 2020-12; AsyncAPI 3.0 defaults to a superset of draft-07.
const openapiAjv: ValidatorFactory = withFormats(new Ajv2020({ strict: false, allErrors: true }));
const asyncapiAjv: ValidatorFactory = withFormats(new Ajv({ strict: false, allErrors: true }));

/** Validates `value` against `schema`, which may point into the `components` of `spec`; empty = valid. */
function violations(ajv: ValidatorFactory, spec: Spec, schema: object, value: unknown): string[] {
  const check = ajv.compile({ components: spec["components"], ...schema });
  if (check(value)) return [];
  return (check.errors ?? []).map((error) => `${error.instancePath} ${error.message ?? ""}`);
}

const schemaRef = (name: string) => ({ $ref: `#/components/schemas/${name}` });

/** Errors of a body against the schema of an operation's response in contracts/openapi.yaml; empty = valid. */
export function responseErrors(path: string, method: string, status: number, body: unknown): string[] {
  const declared = openapi["paths"][path]?.[method.toLowerCase()]?.responses?.[String(status)];
  if (!declared) return [`${method} ${path} has no ${status} response in the contract`];
  const response = declared.$ref ? openapi["components"].responses[String(declared.$ref).split("/").pop()!] : declared;
  const media = response.content?.["application/json"] ?? response.content?.["application/problem+json"];
  return media ? violations(openapiAjv, openapi, media.schema, body) : [];
}

/** Errors of an event against a schema of contracts/asyncapi.yaml, for example "MarketOpenedEvent". */
export const eventErrors = (schemaName: string, event: unknown): string[] => violations(asyncapiAjv, asyncapi, schemaRef(schemaName), event);

/** Errors of a value against a schema of the funding contract, for example "MarketFundingRequest"; empty = valid. */
export const fundingErrors = (schemaName: string, value: unknown): string[] => violations(openapiAjv, tradingFunding, schemaRef(schemaName), value);
