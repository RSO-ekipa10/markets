import { DomainError } from "./errors.js";
import type { DomainErrorCode } from "./errors.js";
import { parseSharing } from "./sharing.js";
import type { SharingInput, SharingPolicy } from "./sharing.js";

// A tenant's market as plain data plus the rules that change it. Nothing here reads a clock, makes an id or
// does I/O: the use cases hand in whatever is needed.

export const MARKET_STATUSES = ["draft", "opening", "open", "closed", "resolved"] as const;
export type MarketStatus = (typeof MARKET_STATUSES)[number];

/** Traders only see markets that are open, closed or resolved; drafts and openings are the admins' work in progress. */
export const TRADER_VISIBLE_STATUSES: readonly MarketStatus[] = ["open", "closed", "resolved"];

/** INVALID is for a question that cannot be answered: neither side won, and trading gives the stakes back. */
export const OUTCOMES = ["YES", "NO", "INVALID"] as const;
export type Outcome = (typeof OUTCOMES)[number];

/** What the creator decided when the market was made. */
type Terms = Readonly<{
  question: string; description: string; closeTime: Date;
  /** Price of YES at the start, 0.01 to 0.99 in cents; NO starts at 1 minus this. */
  startingPrice: number;
  /** Credits the creator pays to open the market, a positive whole number. */
  fundingAmount: number;
  /** Who may make share links of the market, and of which types. */
  sharing: SharingPolicy;
}>;

/** Where the market is in its life, and who moved it there. */
type Progress = Readonly<{
  status: MarketStatus;
  /** Present exactly when the market is resolved. */
  outcome: Outcome | null;
  /** Starts at 1 and grows by 1 with every status change. */
  version: number;
  openedAt: Date | null;
  closedAt: Date | null;
  closedBy: string | null;
  resolvedAt: Date | null;
  resolvedBy: string | null;
}>;

export type Market = Terms &
  Progress &
  Readonly<{
    /** UUIDv7 made by the service. */
    id: string;
    tenantId: string;
    /** Subject of the identity provider: the tenant admin whose credits fund the market. */
    createdBy: string;
    createdAt: Date;
    updatedAt: Date;
  }>;

/** The bounds for a new market, taken from MARKET_FUNDING_MIN, MARKET_FUNDING_MAX and MARKET_MIN_LEAD_MS. */
export type MarketRules = {
  fundingMin: number; fundingMax: number;
  /** The close time has to lie further ahead than this. */
  minLeadMs: number;
};

export const QUESTION_MIN_LENGTH = 10;
export const QUESTION_MAX_LENGTH = 200;
export const DESCRIPTION_MAX_LENGTH = 2000;
/** The furthest a close time may lie ahead of now. */
export const MAX_CLOSE_AHEAD_MS = 366 * 24 * 3_600_000;

// ---------------------------------------------------------------------------------------------------------------
// Free text

const ANY_CONTROL = /\p{Cc}/u;
/** Every control character except tab, line feed and carriage return. */
const CONTROL_BUT_WHITESPACE = /[^\P{Cc}\t\n\r]/u;
/** An unpaired surrogate is not text a database accepts. */
const UNPAIRED_SURROGATE = /\p{Cs}/u;

interface TextRule {
  code: DomainErrorCode;
  field: string;
  min: number;
  max: number;
  banned: RegExp;
  sizeProblem: string;
  contentProblem: string;
}

const QUESTION_RULE: TextRule = {
  code: "invalid_question",
  field: "question",
  min: QUESTION_MIN_LENGTH,
  max: QUESTION_MAX_LENGTH,
  banned: ANY_CONTROL,
  sizeProblem: `question needs between ${QUESTION_MIN_LENGTH} and ${QUESTION_MAX_LENGTH} characters`,
  contentProblem: "question has to be plain text without control characters",
};

const DESCRIPTION_RULE: TextRule = {
  code: "invalid_description",
  field: "description",
  min: 0,
  max: DESCRIPTION_MAX_LENGTH,
  banned: CONTROL_BUT_WHITESPACE,
  sizeProblem: `description can have at most ${DESCRIPTION_MAX_LENGTH} characters`,
  contentProblem: "description has to be plain text without control characters",
};

/** Trims the text and counts it by code points, so an emoji is one character as in the database. */
function cleanText(raw: string, rule: TextRule): string {
  const text = raw.trim();
  const size = Array.from(text).length;
  if (size < rule.min || size > rule.max) throw new DomainError(rule.code, rule.sizeProblem, rule.field);
  if (rule.banned.test(text) || UNPAIRED_SURROGATE.test(text)) throw new DomainError(rule.code, rule.contentProblem, rule.field);
  return text;
}

export const validateQuestion = (question: string): string => cleanText(question, QUESTION_RULE);

export const validateDescription = (description: string | undefined): string => cleanText(description ?? "", DESCRIPTION_RULE);

// ---------------------------------------------------------------------------------------------------------------
// Time

/** An RFC 3339 date-time with a zone; the digits are range-checked separately because Date turns 02-30 into March. */
const RFC_3339 =
  /^(?<year>\d{4})-(?<month>\d{2})-(?<day>\d{2})T(?<hour>\d{2}):(?<minute>\d{2}):(?<second>\d{2})(?:\.\d{1,9})?(?:Z|[+-](?<offH>\d{2}):(?<offM>\d{2}))$/i;

const isLeapYear = (year: number): boolean => (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;

function lengthOfMonth(year: number, month: number): number {
  if (month === 2) return isLeapYear(year) ? 29 : 28;
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

/** Reads an RFC 3339 date-time with a zone, such as "2026-12-01T12:00:00Z". Null for anything else or a day that does not exist. */
export function parseDateTime(input: string): Date | null {
  const parts = RFC_3339.exec(input)?.groups;
  if (parts === undefined) return null;
  const num = (name: string): number => Number(parts[name] ?? 0);
  const year = num("year");
  const month = num("month");
  const inRange =
    month >= 1 &&
    month <= 12 &&
    num("day") >= 1 &&
    num("day") <= lengthOfMonth(year, month) &&
    num("hour") < 24 &&
    num("minute") < 60 &&
    num("second") < 60 &&
    num("offH") < 24 &&
    num("offM") < 60;
  if (!inRange) return null;
  const parsed = new Date(input);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/** More than minLeadMs after now and at most 366 days after it. */
export function validateCloseTime(text: string, now: Date, minLeadMs: number): Date {
  const closesAt = parseDateTime(text);
  if (closesAt === null) throw new DomainError("invalid_close_time", "closeTime has to be an ISO 8601 date-time that includes a time zone", "closeTime");
  const ahead = closesAt.getTime() - now.getTime();
  if (ahead <= minLeadMs) {
    throw new DomainError("invalid_close_time", `closeTime has to lie more than ${Math.ceil(minLeadMs / 60_000)} minutes ahead`, "closeTime");
  }
  if (ahead > MAX_CLOSE_AHEAD_MS) throw new DomainError("invalid_close_time", "closeTime cannot be more than 366 days ahead", "closeTime");
  return closesAt;
}

// ---------------------------------------------------------------------------------------------------------------
// Money

/**
 * A YES price between 0.01 and 0.99 with no more than two decimals. The test is exact: cents / 100 gives back the very
 * double the JSON literal parsed to, so 0.29 passes while 0.295 and 0.29000001 fail.
 */
export function validateStartingPrice(value: unknown): number {
  const cents = typeof value === "number" ? Math.round(value * 100) : Number.NaN;
  if (typeof value === "number" && cents >= 1 && cents <= 99 && cents / 100 === value) return value;
  throw new DomainError("invalid_starting_price", "startingPrice has to be between 0.01 and 0.99 with at most two decimals", "startingPrice");
}

/** What NO starts at: 1 - startingPrice, computed in cents so no floating point dust is left. */
export function noStartingPrice(yesPrice: number): number {
  const yesCents = Math.round(yesPrice * 100);
  return (100 - yesCents) / 100;
}

/** A whole number of credits inside the configured bounds. */
export function validateFundingAmount(amount: unknown, { fundingMin, fundingMax }: MarketRules): number {
  if (typeof amount !== "number" || !Number.isSafeInteger(amount) || amount < fundingMin || amount > fundingMax) {
    throw new DomainError("invalid_funding_amount", `fundingAmount has to be a whole number between ${fundingMin} and ${fundingMax}`, "fundingAmount");
  }
  return amount;
}

// ---------------------------------------------------------------------------------------------------------------
// Enumerations

const memberOf = <T extends string>(allowed: readonly T[], value: unknown): value is T => allowed.some((candidate) => candidate === value);

export const isOutcome = (value: unknown): value is Outcome => memberOf(OUTCOMES, value);

export const isMarketStatus = (value: unknown): value is MarketStatus => memberOf(MARKET_STATUSES, value);

export function parseOutcome(candidate: unknown): Outcome {
  if (isOutcome(candidate)) return candidate;
  throw new DomainError("invalid_outcome", `outcome has to be one of ${OUTCOMES.join(", ")}`, "outcome");
}

// ---------------------------------------------------------------------------------------------------------------
// Creating

export type NewMarketInput = {
  id: string; tenantId: string; createdBy: string; now: Date;
  question: string; description?: string | undefined; closeTime: string;
  startingPrice: number; fundingAmount: number;
  sharing?: SharingInput | undefined;
};

/** Checks the fields the creator chose, in the order of the request body, so the first problem found is the one reported. */
function checkTerms(raw: NewMarketInput, rules: MarketRules): Terms {
  return {
    question: validateQuestion(raw.question),
    description: validateDescription(raw.description),
    closeTime: validateCloseTime(raw.closeTime, raw.now, rules.minLeadMs),
    startingPrice: validateStartingPrice(raw.startingPrice),
    fundingAmount: validateFundingAmount(raw.fundingAmount, rules),
    sharing: parseSharing(raw.sharing),
  };
}

/** Where every market begins: a draft that has not been opened, closed or resolved. */
const BEGINNING: Progress = {
  status: "draft", outcome: null, version: 1,
  openedAt: null, closedAt: null, closedBy: null, resolvedAt: null, resolvedBy: null,
};

/** A draft at version 1, or the first rule the input breaks. */
export function newMarket(input: NewMarketInput, rules: MarketRules): Market {
  const { id, tenantId, createdBy, now } = input;
  return { ...checkTerms(input, rules), ...BEGINNING, id, tenantId, createdBy, createdAt: now, updatedAt: now };
}

// ---------------------------------------------------------------------------------------------------------------
// Moving a market through its life
//
// draft -> opening -> open -> closed -> resolved, plus opening -> draft when the funding did not go through. Any other
// move is refused with invalid_transition, which the web layer reports as a 409.

const MOVES: ReadonlyArray<readonly [from: MarketStatus, to: MarketStatus]> = [
  ["draft", "opening"],
  ["opening", "open"],
  ["opening", "draft"],
  ["open", "closed"],
  ["closed", "resolved"],
];

export const canTransition = (from: MarketStatus, to: MarketStatus): boolean => MOVES.some(([source, target]) => source === from && target === to);

/** The one place a status changes: checks the move, then bumps the version and the update time. */
function advance(market: Market, to: MarketStatus, now: Date, patch: Partial<Progress> = {}): Market {
  if (!canTransition(market.status, to)) {
    throw new DomainError("invalid_transition", `A ${market.status} market cannot become ${to}`, "status");
  }
  return { ...market, ...patch, status: to, version: market.version + 1, updatedAt: now };
}

/**
 * draft -> opening, just before trading is asked for the credits. Not once the close time has come: the market would be
 * closed at once, with nobody able to trade on the credits it took. Later steps do not ask again, because by then the
 * credits may be gone.
 */
export function beginOpening(market: Market, now: Date): Market {
  const opening = advance(market, "opening", now);
  if (market.closeTime.getTime() <= now.getTime()) {
    throw new DomainError("invalid_close_time", "The closeTime of this market has passed, so it can no longer be opened", "closeTime");
  }
  return opening;
}

/** opening -> open once the credits were taken. */
export const completeOpening = (market: Market, now: Date): Market => advance(market, "open", now, { openedAt: now });

/** opening -> draft when nothing was taken; the creator may open again. */
export const revertOpening = (market: Market, now: Date): Market => advance(market, "draft", now);

/** open -> closed. */
export const closeMarket = (market: Market, closedBy: string, now: Date): Market => advance(market, "closed", now, { closedAt: now, closedBy });

/** closedBy of a market that the service closed by itself. It cannot be mistaken for a subject, which is a UUID. */
export const AUTO_CLOSE_ACTOR = "system:auto-close";

/** True for an open market whose close time has come, the very moment included. */
export const isDueForClose = (market: Market, now: Date): boolean => market.status === "open" && market.closeTime.getTime() <= now.getTime();

/** closed -> resolved. The outcome is checked before the move, so a bad one is reported first. */
export function resolveMarket(market: Market, proposed: Outcome, resolvedBy: string, now: Date): Market {
  const outcome = parseOutcome(proposed);
  return advance(market, "resolved", now, { outcome, resolvedAt: now, resolvedBy });
}
