import { STATUS_CODES } from "node:http";
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { DailyLimitReached, Unavailable, UseCaseError } from "../usecases/errors.js";
import type { FieldError, UseCaseErrorKind } from "../usecases/errors.js";

// Problem details (RFC 9457). This file is the only place where a use-case failure becomes an HTTP status.

const MEDIA_TYPE = "application/problem+json";

/** Tenant data lives under /v1; the probes outside it may be cached. */
const TENANT_DATA_URL = /^\/v1(?:[/?]|$)/;

/** Tells every cache, shared or private, to drop what is under /v1. */
export function keepOutOfCaches(request: FastifyRequest, reply: FastifyReply): void {
  if (TENANT_DATA_URL.test(request.url)) reply.header("cache-control", "private, no-store");
}

export interface HttpErrorInit {
  status: number;
  /** Machine-readable code; the problem type is derived from it. */
  code: string;
  message: string;
  /** Response headers to send with the problem, such as WWW-Authenticate or Retry-After. */
  headers?: Record<string, string>;
}

/** A failure of the web layer itself (authentication, role checks, probes) that already knows its status. */
export class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly headers: Record<string, string>;

  constructor({ status, code, message, headers = {} }: HttpErrorInit) {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.code = code;
    this.headers = headers;
  }
}

interface Problem {
  type: string;
  title: string;
  status: number;
  detail: string;
  instance: string;
  code: string;
  errors?: FieldError[];
}

/** What an error turns into: the problem and the headers that go with it. */
interface Outcome {
  problem: Problem;
  headers?: Record<string, string>;
}

const STATUS_OF_KIND: Readonly<Record<UseCaseErrorKind, number>> = {
  validation: 400,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  too_many: 429,
  bad_gateway: 502,
  unavailable: 503,
};

/** Long enough for a pool or a restarting server to recover a little. */
const DATABASE_RETRY_AFTER_SECONDS = 5;

const INTERNAL_ERROR_DETAIL = "The service failed to handle the request";

/** Errors from plugins and libraries may carry a statusCode that is not a number; those count as 500. */
const statusOf = (error: FastifyError): number => (typeof error.statusCode === "number" ? error.statusCode : 500);

function describe(request: FastifyRequest, status: number, code: string, detail: string, errors: FieldError[] = []): Problem {
  const problem: Problem = {
    type: "urn:chance:problem:" + code.replaceAll("_", "-"),
    title: STATUS_CODES[status] ?? "Error",
    status,
    detail,
    instance: request.url.replace(/\?.*$/s, ""),
    code,
  };
  if (errors.length > 0) problem.errors = errors;
  return problem;
}

function respond(reply: FastifyReply, { problem, headers }: Outcome): FastifyReply {
  return reply
    .code(problem.status)
    .headers(headers ?? {})
    .type(MEDIA_TYPE)
    .send(problem);
}

/** The field errors of a failed schema validation, each named by the path the caller used. */
function fieldErrorsOf(error: FastifyError): FieldError[] {
  const issues = error.validation ?? [];
  return issues.map(({ instancePath, params, message }) => {
    const { missingProperty, additionalProperty } = params as { missingProperty?: string; additionalProperty?: string };
    const location = instancePath.split("/").filter(Boolean);
    const extra = missingProperty ?? additionalProperty;
    if (extra) location.push(extra);
    return { field: location.join(".") || error.validationContext || "request", message: message ?? "is invalid" };
  });
}

function outcomeOfUseCaseError(request: FastifyRequest, error: UseCaseError): Outcome {
  const status = STATUS_OF_KIND[error.kind];
  const base = describe(request, status, error.code, error.message, [...error.fields]);
  const problem = { ...base, ...error.extensions };
  // A client that gets 429 or 503 is always told when to try again.
  return error instanceof DailyLimitReached || error instanceof Unavailable ? { problem, headers: { "retry-after": String(error.retryAfterSeconds) } } : { problem };
}

function outcomeOfOtherError(request: FastifyRequest, error: FastifyError, isUnavailable: (error: unknown) => boolean): Outcome {
  if (error.validation) {
    const fields = fieldErrorsOf(error);
    const summary = fields.map(({ field, message }) => `${field} ${message}`).join("; ");
    return { problem: describe(request, 400, "validation_failed", `The request is invalid: ${summary}`, fields) };
  }
  const status = statusOf(error);
  if (status >= 400 && status < 500) return { problem: describe(request, status, "bad_request", error.message) };
  if (isUnavailable(error)) {
    request.log.warn({ err: error }, "The database cannot be used right now");
    const problem = describe(request, 503, "database_unavailable", "The service's database is out of reach or too busy; try again shortly");
    return { problem, headers: { "retry-after": String(DATABASE_RETRY_AFTER_SECONDS) } };
  }
  request.log.error({ err: error }, "Unhandled error");
  return { problem: describe(request, 500, "internal_error", INTERNAL_ERROR_DETAIL) };
}

/**
 * Fastify raises these before any route matches (a path parameter over the length limit, a broken URL). The stock
 * message repeats the URL, so the detail here is fixed text.
 */
export function frameworkErrorHandler(error: FastifyError, request: FastifyRequest, reply: FastifyReply): void {
  keepOutOfCaches(request, reply);
  const status = statusOf(error);
  let problem: Problem;
  if (status === 414) problem = describe(request, 414, "uri_too_long", "A path parameter is too long");
  else if (status >= 400 && status < 500) problem = describe(request, status, "bad_request", "The request URL is invalid");
  else problem = describe(request, 500, "internal_error", INTERNAL_ERROR_DETAIL);
  respond(reply, { problem });
  // No hook runs for this answer, so the metrics are told here.
  request.server.recordFrameworkError?.(request, reply);
}

/** `isUnavailable` tells the errors of a store that is out of reach or too busy from those of the service itself. */
export function registerProblemHandlers(app: FastifyInstance, isUnavailable: (error: unknown) => boolean): void {
  app.setNotFoundHandler((request, reply) => respond(reply, { problem: describe(request, 404, "not_found", "No such resource") }));

  app.setErrorHandler((error: FastifyError | HttpError | UseCaseError, request, reply) => {
    if (error instanceof HttpError) {
      const { status, code, message, headers } = error;
      return respond(reply, { problem: describe(request, status, code, message), headers });
    }
    const outcome = error instanceof UseCaseError ? outcomeOfUseCaseError(request, error) : outcomeOfOtherError(request, error, isUnavailable);
    return respond(reply, outcome);
  });
}
