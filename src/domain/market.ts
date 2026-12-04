import { DomainError } from "./errors.js";

// The market of one tenant (SVC-MKT). Pure: no clock, no ids, no I/O; the use cases pass them in.

export const MARKET_STATUSES = ["draft", "opening", "open", "closed", "resolved"] as const;
export type MarketStatus = (typeof MARKET_STATUSES)[number];

/** Traders see open, closed and resolved markets. Draft and opening ones are the tenant admins' work in progress. */
export const TRADER_VISIBLE_STATUSES: readonly MarketStatus[] = ["open", "closed", "resolved"];

export const OUTCOMES = ["YES", "NO"] as const;
export type Outcome = (typeof OUTCOMES)[number];

export interface Market {
  /** UUIDv7, made by the service. */
  readonly id: string;
  readonly tenantId: string;
  readonly question: string;
  readonly description: string;
  readonly closeTime: Date;
  /** Price of YES at the start: two decimals, 0.01 to 0.99. NO starts at 1 - startingPrice. */
  readonly startingPrice: number;
  /** Credits the creator pays to open the market: a positive integer. */
  readonly fundingAmount: number;
  readonly status: MarketStatus;
  /** Set exactly when the market is resolved. */
  readonly outcome: Outcome | null;
  /** 1 at creation, +1 on every change of status (DM-04). */
  readonly version: number;
  /** Subject of the identity provider: the tenant admin who created the market and whose credits fund it. */
  readonly createdBy: string;
  readonly createdAt: Date;
  readonly updatedAt: Date;
  readonly openedAt: Date | null;
  readonly closedAt: Date | null;
  readonly closedBy: string | null;
  readonly resolvedAt: Date | null;
  readonly resolvedBy: string | null;
}

/** Limits of a new market; they come from the configuration (MARKET_FUNDING_MIN, MARKET_FUNDING_MAX, MARKET_MIN_LEAD_MS). */
export interface MarketRules {
  fundingMin: number;
  fundingMax: number;
  /** A new market closes later than now plus this. */
  minLeadMs: number;
}

export const QUESTION_MIN_LENGTH = 10;
export const QUESTION_MAX_LENGTH = 200;
export const DESCRIPTION_MAX_LENGTH = 2000;
/** A new market closes at most this far ahead. */
export const MAX_CLOSE_AHEAD_MS = 366 * 24 * 3_600_000;

/** Category Cc (NUL included). The store refuses NUL, and none of them belongs in a question. */
const CONTROL_CHARACTER = /\p{Cc}/u;
/** Controls except tab and line breaks, which a description may hold. */
const DESCRIPTION_CONTROL = /[^\P{Cc}\t\n\r]/u;
/** A lone surrogate is not valid text; a store would refuse it or replace it. */
const LONE_SURROGATE = /\p{Cs}/u;
/** RFC 3339 date-time with a zone. The parts are checked again below: Date rolls "02-30" over to March. */
const DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d{1,9})?(Z|[+-](\d{2}):(\d{2}))$/i;

/** Counts code points, like a character count of the store: an emoji is one character, not two. */
const lengthOf = (text: string): number => [...text].length;

/** Trimmed, 10 to 200 characters, no control character, no lone surrogate. */
export function validateQuestion(question: string): string {
  const trimmed = question.trim();
  const length = lengthOf(trimmed);
  if (length < QUESTION_MIN_LENGTH || length > QUESTION_MAX_LENGTH) {
    throw new DomainError("invalid_question", `question must have ${QUESTION_MIN_LENGTH} to ${QUESTION_MAX_LENGTH} characters`, "question");
  }
  if (CONTROL_CHARACTER.test(trimmed) || LONE_SURROGATE.test(trimmed)) {
    throw new DomainError("invalid_question", "question must be valid text without control characters", "question");
  }
  return trimmed;
}

/** Trimmed, up to 2000 characters; tabs and line breaks are fine, other controls are not. */
export function validateDescription(description: string | undefined): string {
  const trimmed = (description ?? "").trim();
  if (lengthOf(trimmed) > DESCRIPTION_MAX_LENGTH) {
    throw new DomainError("invalid_description", `description must have at most ${DESCRIPTION_MAX_LENGTH} characters`, "description");
  }
  if (DESCRIPTION_CONTROL.test(trimmed) || LONE_SURROGATE.test(trimmed)) {
    throw new DomainError("invalid_description", "description must be valid text without control characters", "description");
  }
  return trimmed;
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** Reads an RFC 3339 date-time with a zone ("2026-12-01T12:00:00Z"); null when it is none or not a real date. */
export function parseDateTime(text: string): Date | null {
  const match = DATE_TIME.exec(text);
  if (!match) return null;
  const [year, month, day, hour, minute, second] = match.slice(1, 7).map(Number) as [number, number, number, number, number, number];
  const offsetHours = match[9] === undefined ? 0 : Number(match[9]);
  const offsetMinutes = match[10] === undefined ? 0 : Number(match[10]);
  const real =
    month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth(year, month) && hour <= 23 && minute <= 59 && second <= 59 && offsetHours <= 23 && offsetMinutes <= 59;
  if (!real) return null;
  const at = new Date(text);
  return Number.isNaN(at.getTime()) ? null : at;
}

/** Later than now + minLeadMs and at most 366 days ahead. */
export function validateCloseTime(closeTime: string, now: Date, minLeadMs: number): Date {
  const at = parseDateTime(closeTime);
  if (!at) throw new DomainError("invalid_close_time", "closeTime must be an ISO 8601 date-time with a time zone", "closeTime");
  if (at.getTime() <= now.getTime() + minLeadMs) {
    throw new DomainError("invalid_close_time", `closeTime must be more than ${Math.ceil(minLeadMs / 60_000)} minutes from now`, "closeTime");
  }
  if (at.getTime() > now.getTime() + MAX_CLOSE_AHEAD_MS) {
    throw new DomainError("invalid_close_time", "closeTime must be at most 366 days from now", "closeTime");
  }
  return at;
}

/**
 * A YES price from 0.01 to 0.99 with at most two decimals. Exact: cents / 100 is the same double as the parsed JSON
 * literal, so 0.29 passes and 0.295 or 0.29000001 do not.
 */
export function validateStartingPrice(price: unknown): number {
  if (typeof price === "number" && Number.isFinite(price)) {
    const cents = Math.round(price * 100);
    if (cents / 100 === price && cents >= 1 && cents <= 99) return price;
  }
  throw new DomainError("invalid_starting_price", "startingPrice must be a number from 0.01 to 0.99 with at most two decimals", "startingPrice");
}

/** NO's starting price, 1 - startingPrice, without the floating point remainder. */
export function noStartingPrice(startingPrice: number): number {
  return (100 - Math.round(startingPrice * 100)) / 100;
}

/** Whole credits within the configured bounds. */
export function validateFundingAmount(amount: unknown, rules: MarketRules): number {
  if (typeof amount === "number" && Number.isSafeInteger(amount) && amount >= rules.fundingMin && amount <= rules.fundingMax) return amount;
  throw new DomainError("invalid_funding_amount", `fundingAmount must be an integer from ${rules.fundingMin} to ${rules.fundingMax}`, "fundingAmount");
}

export function isOutcome(value: unknown): value is Outcome {
  return typeof value === "string" && (OUTCOMES as readonly string[]).includes(value);
}

export function parseOutcome(value: unknown): Outcome {
  if (!isOutcome(value)) throw new DomainError("invalid_outcome", `outcome must be one of: ${OUTCOMES.join(", ")}`, "outcome");
  return value;
}

export function isMarketStatus(value: unknown): value is MarketStatus {
  return typeof value === "string" && (MARKET_STATUSES as readonly string[]).includes(value);
}

export interface NewMarketInput {
  id: string;
  tenantId: string;
  question: string;
  description?: string | undefined;
  closeTime: string;
  startingPrice: number;
  fundingAmount: number;
  createdBy: string;
  now: Date;
}

/** A draft at version 1. Every field is validated; the first violation is thrown. */
export function newMarket(input: NewMarketInput, rules: MarketRules): Market {
  return {
    id: input.id,
    tenantId: input.tenantId,
    question: validateQuestion(input.question),
    description: validateDescription(input.description),
    closeTime: validateCloseTime(input.closeTime, input.now, rules.minLeadMs),
    startingPrice: validateStartingPrice(input.startingPrice),
    fundingAmount: validateFundingAmount(input.fundingAmount, rules),
    status: "draft",
    outcome: null,
    version: 1,
    createdBy: input.createdBy,
    createdAt: input.now,
    updatedAt: input.now,
    openedAt: null,
    closedAt: null,
    closedBy: null,
    resolvedAt: null,
    resolvedBy: null,
  };
}

// The state machine (DM-19): draft -> opening -> open -> closed -> resolved. An opening that funding did not settle
// goes back to draft. Everything else is an invalid transition (a 409 at the edge).
const NEXT: Record<MarketStatus, readonly MarketStatus[]> = {
  draft: ["opening"],
  opening: ["open", "draft"],
  open: ["closed"],
  closed: ["resolved"],
  resolved: [],
};

export function canTransition(from: MarketStatus, to: MarketStatus): boolean {
  return NEXT[from].includes(to);
}

function transition(market: Market, to: MarketStatus, now: Date, changes: Partial<Market> = {}): Market {
  if (!canTransition(market.status, to)) {
    throw new DomainError("invalid_transition", `A market that is ${market.status} cannot become ${to}`, "status");
  }
  return { ...market, ...changes, status: to, version: market.version + 1, updatedAt: now };
}

/** draft -> opening: the funding call is about to be made. */
export function beginOpening(market: Market, now: Date): Market {
  return transition(market, "opening", now);
}

/** opening -> open: the funding was taken. */
export function completeOpening(market: Market, now: Date): Market {
  return transition(market, "open", now, { openedAt: now });
}

/** opening -> draft: nothing was taken; the creator may try again. */
export function revertOpening(market: Market, now: Date): Market {
  return transition(market, "draft", now);
}

/** open -> closed. */
export function closeMarket(market: Market, closedBy: string, now: Date): Market {
  return transition(market, "closed", now, { closedAt: now, closedBy });
}

/** closed -> resolved with the outcome. */
export function resolveMarket(market: Market, outcome: Outcome, resolvedBy: string, now: Date): Market {
  return transition(market, "resolved", now, { outcome: parseOutcome(outcome), resolvedAt: now, resolvedBy });
}
