import { describe, expect, it } from "vitest";
import { DomainError } from "../../src/domain/errors.js";
import {
  MAX_CLOSE_AHEAD_MS,
  MARKET_STATUSES,
  beginOpening,
  canTransition,
  closeMarket,
  completeOpening,
  isMarketStatus,
  isOutcome,
  newMarket,
  noStartingPrice,
  parseDateTime,
  parseOutcome,
  resolveMarket,
  revertOpening,
  validateCloseTime,
  validateDescription,
  validateFundingAmount,
  validateQuestion,
  validateStartingPrice,
} from "../../src/domain/market.js";
import type { Market, NewMarketInput } from "../../src/domain/market.js";

const now = new Date("2026-11-01T10:00:00.000Z");
const rules = { fundingMin: 100, fundingMax: 100_000, minLeadMs: 5 * 60_000 };
const input: NewMarketInput = {
  id: "00000000-0000-7000-8000-000000000001",
  tenantId: "018f3c1e-7a00-7000-8000-0000000000aa",
  question: "  Will it rain in Ljubljana tomorrow?  ",
  closeTime: "2026-11-02T10:00:00Z",
  startingPrice: 0.35,
  fundingAmount: 1000,
  createdBy: "admin-1",
  now,
};

/** The error of a call that must throw a DomainError; fails the test otherwise. */
function domainError(fn: () => unknown): DomainError {
  try {
    fn();
  } catch (error) {
    if (error instanceof DomainError) return error;
    throw error;
  }
  throw new Error("expected a DomainError");
}

const codeOf = (fn: () => unknown): string => domainError(fn).code;

describe("newMarket", () => {
  it("creates a draft at version 1 with trimmed text and no lifecycle times", () => {
    expect(newMarket(input, rules)).toEqual({
      id: input.id,
      tenantId: input.tenantId,
      question: "Will it rain in Ljubljana tomorrow?",
      description: "",
      closeTime: new Date("2026-11-02T10:00:00.000Z"),
      startingPrice: 0.35,
      fundingAmount: 1000,
      status: "draft",
      outcome: null,
      version: 1,
      createdBy: "admin-1",
      createdAt: now,
      updatedAt: now,
      openedAt: null,
      closedAt: null,
      closedBy: null,
      resolvedAt: null,
      resolvedBy: null,
    } satisfies Market);
  });

  it("names the first invalid field", () => {
    const fieldOf = (change: Partial<NewMarketInput>) => domainError(() => newMarket({ ...input, ...change }, rules)).field;
    expect(fieldOf({ question: "short" })).toBe("question");
    expect(fieldOf({ description: "x".repeat(2001) })).toBe("description");
    expect(fieldOf({ closeTime: "tomorrow" })).toBe("closeTime");
    expect(fieldOf({ startingPrice: 1 })).toBe("startingPrice");
    expect(fieldOf({ fundingAmount: 99 })).toBe("fundingAmount");
  });
});

describe("validateQuestion", () => {
  it("accepts 10 to 200 characters counted as code points", () => {
    expect(validateQuestion("a".repeat(10))).toHaveLength(10);
    expect(validateQuestion("a".repeat(200))).toHaveLength(200);
    // Ten emoji are ten characters for a character count, twenty UTF-16 units for JavaScript.
    expect(validateQuestion("\u{1F600}".repeat(10))).toBe("\u{1F600}".repeat(10));
    expect(codeOf(() => validateQuestion("\u{1F600}".repeat(5)))).toBe("invalid_question");
    expect(codeOf(() => validateQuestion("a".repeat(9)))).toBe("invalid_question");
    expect(codeOf(() => validateQuestion("a".repeat(201)))).toBe("invalid_question");
    expect(codeOf(() => validateQuestion(`   ${"a".repeat(9)}   `))).toBe("invalid_question");
  });

  it("refuses control characters and lone surrogates", () => {
    expect(codeOf(() => validateQuestion("Will it\nrain tomorrow?"))).toBe("invalid_question");
    expect(codeOf(() => validateQuestion("Will it rain\u0000 tomorrow?"))).toBe("invalid_question");
    expect(codeOf(() => validateQuestion("Will it rain \ud800 tomorrow?"))).toBe("invalid_question");
  });
});

describe("validateDescription", () => {
  it("defaults to empty, trims, and allows tabs and line breaks", () => {
    expect(validateDescription(undefined)).toBe("");
    expect(validateDescription("  Rules:\n\t1. Official data.\r\n  ")).toBe("Rules:\n\t1. Official data.");
    expect(validateDescription("x".repeat(2000))).toHaveLength(2000);
  });

  it("refuses more than 2000 characters, other controls and lone surrogates", () => {
    expect(codeOf(() => validateDescription("x".repeat(2001)))).toBe("invalid_description");
    expect(codeOf(() => validateDescription("bell \u0007"))).toBe("invalid_description");
    expect(codeOf(() => validateDescription("half \udc00"))).toBe("invalid_description");
  });
});

describe("parseDateTime and validateCloseTime", () => {
  it("reads RFC 3339 times with a zone and refuses anything else", () => {
    expect(parseDateTime("2026-11-02T10:00:00Z")?.toISOString()).toBe("2026-11-02T10:00:00.000Z");
    expect(parseDateTime("2026-11-02T11:30:00.250+01:30")?.toISOString()).toBe("2026-11-02T10:00:00.250Z");
    expect(parseDateTime("2026-11-02t10:00:00z")?.toISOString()).toBe("2026-11-02T10:00:00.000Z");
    for (const bad of ["2026-11-02T10:00:00", "2026-11-02", "2026-02-30T00:00:00Z", "2026-13-01T00:00:00Z", "2026-11-02T24:00:00Z", "2026-11-02T10:60:00Z", "2026-11-02T10:00:00+24:00", "now"]) {
      expect(parseDateTime(bad), bad).toBeNull();
    }
    expect(parseDateTime("2028-02-29T00:00:00Z")).not.toBeNull();
  });

  it("needs a close time later than now plus the lead and at most 366 days ahead", () => {
    const lead = 5 * 60_000;
    expect(codeOf(() => validateCloseTime("2026-11-01T10:05:00Z", now, lead))).toBe("invalid_close_time");
    expect(validateCloseTime("2026-11-01T10:05:00.001Z", now, lead).toISOString()).toBe("2026-11-01T10:05:00.001Z");
    const last = new Date(now.getTime() + MAX_CLOSE_AHEAD_MS).toISOString();
    expect(validateCloseTime(last, now, lead).toISOString()).toBe(last);
    const tooLate = new Date(now.getTime() + MAX_CLOSE_AHEAD_MS + 1).toISOString();
    expect(codeOf(() => validateCloseTime(tooLate, now, lead))).toBe("invalid_close_time");
    expect(codeOf(() => validateCloseTime("2026-10-01T00:00:00Z", now, 0))).toBe("invalid_close_time");
  });
});

describe("validateStartingPrice", () => {
  it("accepts every price with two decimals from 0.01 to 0.99", () => {
    for (let cents = 1; cents <= 99; cents += 1) {
      const price = Number(`0.${String(cents).padStart(2, "0")}`);
      expect(validateStartingPrice(price)).toBe(price);
    }
  });

  it("refuses more decimals, the bounds 0 and 1, and anything that is not a finite number", () => {
    for (const bad of [0, 1, 0.001, 0.295, 0.29000001, 0.999, -0.5, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "0.5", null, undefined]) {
      expect(codeOf(() => validateStartingPrice(bad)), String(bad)).toBe("invalid_starting_price");
    }
  });

  it("gives NO the rest of 1 without a floating point remainder", () => {
    expect(noStartingPrice(0.35)).toBe(0.65);
    expect(noStartingPrice(0.29)).toBe(0.71);
    expect(noStartingPrice(0.01)).toBe(0.99);
  });
});

describe("validateFundingAmount", () => {
  it("accepts whole credits within the configured bounds", () => {
    expect(validateFundingAmount(100, rules)).toBe(100);
    expect(validateFundingAmount(100_000, rules)).toBe(100_000);
    for (const bad of [99, 100_001, 150.5, 0, -100, "1000", Number.NaN, 2 ** 53]) {
      expect(codeOf(() => validateFundingAmount(bad, rules)), String(bad)).toBe("invalid_funding_amount");
    }
  });
});

describe("isMarketStatus", () => {
  it("knows exactly the five statuses", () => {
    expect(["draft", "opening", "open", "closed", "resolved"].every(isMarketStatus)).toBe(true);
    expect(isMarketStatus("cancelled")).toBe(false);
    expect(isMarketStatus(undefined)).toBe(false);
  });
});

describe("outcomes and statuses", () => {
  it("knows YES and NO as outcomes and nothing else", () => {
    expect(isOutcome("YES") && isOutcome("NO")).toBe(true);
    for (const other of ["yes", "DRAW", "", 1, null, undefined]) expect(isOutcome(other), String(other)).toBe(false);
    expect(parseOutcome("NO")).toBe("NO");
    const error = domainError(() => parseOutcome("MAYBE"));
    expect(error).toMatchObject({ code: "invalid_outcome", field: "outcome" });
  });
});

describe("the state machine", () => {
  const draft = newMarket(input, rules);
  const later = new Date(now.getTime() + 60_000);

  it("allows draft -> opening -> open -> closed -> resolved and opening -> draft, and nothing else", () => {
    const allowed = new Set(["draft>opening", "opening>open", "opening>draft", "open>closed", "closed>resolved"]);
    for (const from of MARKET_STATUSES) {
      for (const to of MARKET_STATUSES) expect(canTransition(from, to), `${from} > ${to}`).toBe(allowed.has(`${from}>${to}`));
    }
  });

  it("raises the version by one at every transition and sets only what the transition owns", () => {
    const opening = beginOpening(draft, later);
    expect(opening).toMatchObject({ status: "opening", version: 2, updatedAt: later, openedAt: null });
    const open = completeOpening(opening, later);
    expect(open).toMatchObject({ status: "open", version: 3, openedAt: later });
    const closed = closeMarket(open, "admin-2", later);
    expect(closed).toMatchObject({ status: "closed", version: 4, closedAt: later, closedBy: "admin-2", outcome: null });
    const resolved = resolveMarket(closed, "NO", "admin-3", later);
    expect(resolved).toMatchObject({ status: "resolved", version: 5, outcome: "NO", resolvedAt: later, resolvedBy: "admin-3" });
    expect(draft).toMatchObject({ status: "draft", version: 1 });
  });

  it("sends an opening that was not funded back to draft, one version further", () => {
    expect(revertOpening(beginOpening(draft, later), later)).toMatchObject({ status: "draft", version: 3, openedAt: null });
  });

  it("refuses a transition the machine does not allow", () => {
    const closed = closeMarket(completeOpening(beginOpening(draft, later), later), "admin-1", later);
    for (const attempt of [() => closeMarket(draft, "a", later), () => completeOpening(draft, later), () => revertOpening(draft, later), () => resolveMarket(draft, "YES", "a", later), () => beginOpening(closed, later)]) {
      expect(domainError(attempt)).toMatchObject({ code: "invalid_transition", field: "status" });
    }
  });

  it("checks the outcome of a resolution", () => {
    const closed = closeMarket(completeOpening(beginOpening(draft, later), later), "admin-1", later);
    expect(codeOf(() => resolveMarket(closed, "MAYBE" as never, "a", later))).toBe("invalid_outcome");
  });
});
