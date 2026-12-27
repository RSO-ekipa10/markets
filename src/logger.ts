import { pino } from "pino";
import type { DestinationStream, Logger } from "pino";
import { traceMixin } from "./adapters/tracing/log.js";

// Secrets can sit at the top of a log object or one level down (an error, a request, a nested option bag).
const SECRET_FIELDS = ["authorization", "clientSecret", "accessToken", "token"];
const REDACTED_PATHS = [
  "req.headers.authorization",
  "req.headers.cookie",
  "headers.authorization",
  // PostgreSQL repeats the refused row here, and the row of a share link holds e-mail addresses.
  "err.detail",
  ...SECRET_FIELDS.flatMap((field) => [field, `*.${field}`]),
];

/**
 * Node puts the bytes of a request it could not parse on the error as `rawPacket`, token and all; Fastify logs that
 * error at trace level. Redaction cannot find a token inside bytes, so the field goes.
 */
function serializeError(error: unknown): unknown {
  const serialized: unknown = pino.stdSerializers.err(error as Error);
  if (typeof serialized === "object" && serialized !== null && "rawPacket" in serialized) delete serialized.rawPacket;
  return serialized;
}

/**
 * JSON lines on stdout; one written inside a trace names it (trace_id, span_id). Credentials are replaced by a marker
 * before a line is written.
 */
export function createLogger(level: string, destination?: DestinationStream): Logger {
  const options = {
    level,
    base: { service: "markets" },
    timestamp: pino.stdTimeFunctions.isoTime,
    mixin: traceMixin,
    serializers: { err: serializeError },
    redact: { paths: REDACTED_PATHS, censor: "[redacted]" },
  };
  return pino(options, destination);
}
