// How long events live. One startup setting, STREAM_MAX_AGE_DAYS, becomes milliseconds once in main.ts and goes to
// every part that needs it, so they agree.
export const DAY_MS = 24 * 3_600_000;

/**
 * The default of STREAM_MAX_AGE_DAYS: how long the broker keeps a published event. 30 days, so that a service started
 * later still reads the older events. The bounds are repeated in the chart's values schema.
 */
export const DEFAULT_STREAM_MAX_AGE_DAYS = 30;
export const MIN_STREAM_MAX_AGE_DAYS = 1;
export const MAX_STREAM_MAX_AGE_DAYS = 365;

/** The broker's max age in milliseconds. The relay keeps a published outbox row as long: after that it is of no use. */
export function streamMaxAgeMs(days: number): number {
  return days * DAY_MS;
}

/** Added to the max age for inbox entries, for clock differences and a consumer that was down. */
export const INBOX_MARGIN_MS = DAY_MS;

/**
 * How long an inbox entry is kept (DM-06): the max age and a day. Every Chance service runs with the same
 * STREAM_MAX_AGE_DAYS, so a redelivery cannot come later, and an older entry never matches an event again.
 */
export function inboxRetentionFor(maxAgeMs: number): number {
  return maxAgeMs + INBOX_MARGIN_MS;
}
