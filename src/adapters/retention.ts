// STREAM_MAX_AGE_DAYS is read once at startup, turned into milliseconds in main.ts and handed to every part that keeps
// events, so that the relay's purge, the inbox and the broker agree.
export const DAY_MS = 86_400_000;

/** Days the broker keeps a published event. The bounds are repeated in the chart's values schema. */
const STREAM_AGE_DAYS = { min: 1, fallback: 30, max: 365 } as const;
export const MIN_STREAM_MAX_AGE_DAYS = STREAM_AGE_DAYS.min;
export const DEFAULT_STREAM_MAX_AGE_DAYS = STREAM_AGE_DAYS.fallback;
export const MAX_STREAM_MAX_AGE_DAYS = STREAM_AGE_DAYS.max;

/** The broker's max age in milliseconds. A published outbox row is of no use after that long, so the relay drops it then. */
export const streamMaxAgeMs = (days: number): number => days * DAY_MS;

/** Extra time for inbox entries: clocks differ, and a consumer may have been down. */
export const INBOX_MARGIN_MS = DAY_MS;

/**
 * How long an inbox entry stays (DM-06): the broker's max age plus the margin. All Chance services share one
 * STREAM_MAX_AGE_DAYS, so no redelivery can arrive after that, and an older entry can never match again.
 */
export const inboxRetentionFor = (maxAgeMs: number): number => maxAgeMs + INBOX_MARGIN_MS;
