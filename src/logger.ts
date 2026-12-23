import { pino } from "pino";
import type { DestinationStream, Logger } from "pino";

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

/** JSON lines on stdout. Credentials are replaced by a marker before a line is written. */
export function createLogger(level: string, destination?: DestinationStream): Logger {
  const options = {
    level,
    base: { service: "markets" },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: { paths: REDACTED_PATHS, censor: "[redacted]" },
  };
  return pino(options, destination);
}
