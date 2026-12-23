import { describe, expect, it } from "vitest";
import { DomainError } from "../../src/domain/errors.js";
import {
  newMarket,
  validateQuestion,
  validateDescription,
  parseDateTime,
  validateCloseTime,
  MAX_CLOSE_AHEAD_MS,
  validateStartingPrice,
  noStartingPrice,
  validateFundingAmount,
  isMarketStatus,
  isOutcome,
  parseOutcome,
  MARKET_STATUSES,
  canTransition,
  beginOpening,
  completeOpening,
  revertOpening,
  closeMarket,
  resolveMarket,
  isDueForClose,
} from "../../src/domain/market.js";
import type { Market, MarketStatus, NewMarketInput } from "../../src/domain/market.js";

const NOW = new Date("2026-11-01T10:00:00.000Z");
const MINUTE = 60_000;
const RULES = { fundingMin: 100, fundingMax: 100_000, minLeadMs: 5 * MINUTE };
const VALID_INPUT: NewMarketInput = {
  id: "00000000-0000-7000-8000-000000000001",
  tenantId: "018f3c1e-7a00-7000-8000-0000000000aa",
  question: "  Will it rain in Ljubljana tomorrow?  ",
  closeTime: "2026-11-02T10:00:00Z",
  startingPrice: 0.35,
  fundingAmount: 1000,
  createdBy: "admin-1",
  now: NOW,
};

/** Runs `attempt`, which has to break a rule, and returns the DomainError it throws. */
function thrown(attempt: () => unknown): DomainError {
  try {
    attempt();
  } catch (error) {
    if (error instanceof DomainError) return error;
    throw error;
  }
  throw new Error("expected a DomainError");
}

const codeOf = (attempt: () => unknown): string => thrown(attempt).code;

describe("newMarket", () => {
  it("makes a draft at version 1 with trimmed text and no lifecycle times", () => {
    const expected: Market = {
      id: VALID_INPUT.id,
      tenantId: VALID_INPUT.tenantId,
      question: "Will it rain in Ljubljana tomorrow?",
      description: "",
      closeTime: new Date("2026-11-02T10:00:00.000Z"),
      startingPrice: 0.35,
      fundingAmount: 1000,
      status: "draft",
      outcome: null,
      version: 1,
      createdBy: "admin-1",
      createdAt: NOW,
      updatedAt: NOW,
      openedAt: null,
      closedAt: null,
      closedBy: null,
      resolvedAt: null,
      resolvedBy: null,
      sharing: { whoMayShare: "members", linkTypes: ["members"] },
    };

    expect(newMarket(VALID_INPUT, RULES)).toEqual(expected);
  });

  it("keeps the sharing policy the creator chose", () => {
    const sharing = { whoMayShare: "admins", linkTypes: ["everyone"] };
    expect(newMarket({ ...VALID_INPUT, sharing }, RULES).sharing).toEqual(sharing);
  });

  it.each([
    ["question", { question: "short" }],
    ["description", { description: "x".repeat(2001) }],
    ["closeTime", { closeTime: "tomorrow" }],
    ["startingPrice", { startingPrice: 1 }],
    ["fundingAmount", { fundingAmount: 99 }],
    ["sharing.whoMayShare", { sharing: { whoMayShare: "everybody" } }],
  ] satisfies Array<[string, Partial<NewMarketInput>]>)("reports a bad %s as the invalid field", (field, change) => {
    expect(thrown(() => newMarket({ ...VALID_INPUT, ...change }, RULES)).field).toBe(field);
  });
});

describe("text fields", () => {
  describe("validateQuestion", () => {
    it.each([10, 200])("accepts %i characters", (length) => {
      expect(validateQuestion("a".repeat(length))).toHaveLength(length);
    });

    it.each([
      ["9 characters", "a".repeat(9)],
      ["201 characters", "a".repeat(201)],
      ["9 characters padded with spaces", `   ${"a".repeat(9)}   `],
      ["5 emoji, which are 10 UTF-16 units but 5 characters", "\u{1F600}".repeat(5)],
      ["a line break", "Will it\nrain tomorrow?"],
      ["a NUL character", "Will it rain\u0000 tomorrow?"],
      ["a lone surrogate", "Will it rain \ud800 tomorrow?"],
    ])("refuses %s", (_what, question) => {
      expect(codeOf(() => validateQuestion(question))).toBe("invalid_question");
    });

    it("counts code points, so ten emoji are long enough", () => {
      expect(validateQuestion("\u{1F600}".repeat(10))).toBe("\u{1F600}".repeat(10));
    });
  });

  describe("validateDescription", () => {
    it("is empty when missing, is trimmed, and keeps tabs and line breaks inside", () => {
      expect(validateDescription(undefined)).toBe("");
      expect(validateDescription("  Rules:\n\t1. Official data.\r\n  ")).toBe("Rules:\n\t1. Official data.");
    });

    it("allows 2000 characters", () => {
      expect(validateDescription("x".repeat(2000))).toHaveLength(2000);
    });

    it.each([
      ["2001 characters", "x".repeat(2001)],
      ["a control character other than tab and line breaks", "bell \u0007"],
      ["a lone surrogate", "half \udc00"],
    ])("refuses %s", (_what, description) => {
      expect(codeOf(() => validateDescription(description))).toBe("invalid_description");
    });
  });
});

describe("close time", () => {
  describe("parseDateTime", () => {
    it.each([
      ["2026-11-02T10:00:00Z", "2026-11-02T10:00:00.000Z"],
      ["2026-11-02T11:30:00.250+01:30", "2026-11-02T10:00:00.250Z"],
      ["2026-11-02t10:00:00z", "2026-11-02T10:00:00.000Z"],
      ["2028-02-29T00:00:00Z", "2028-02-29T00:00:00.000Z"],
    ])("reads %s", (text, iso) => {
      expect(parseDateTime(text)?.toISOString()).toBe(iso);
    });

    it.each([
      "2026-11-02T10:00:00",
      "2026-11-02",
      "2026-02-30T00:00:00Z",
      "2026-13-01T00:00:00Z",
      "2026-11-02T24:00:00Z",
      "2026-11-02T10:60:00Z",
      "2026-11-02T10:00:00+24:00",
      "now",
    ])("refuses %s", (text) => {
      expect(parseDateTime(text)).toBeNull();
    });
  });

  describe("validateCloseTime", () => {
    const fails = (text: string, minLeadMs = RULES.minLeadMs) => codeOf(() => validateCloseTime(text, NOW, minLeadMs));
    const iso = (offsetMs: number) => new Date(NOW.getTime() + offsetMs).toISOString();

    it("needs more than the minimum lead", () => {
      expect(fails("2026-11-01T10:05:00Z")).toBe("invalid_close_time");
      expect(validateCloseTime("2026-11-01T10:05:00.001Z", NOW, RULES.minLeadMs).toISOString()).toBe("2026-11-01T10:05:00.001Z");
    });

    it("allows at most 366 days ahead", () => {
      expect(validateCloseTime(iso(MAX_CLOSE_AHEAD_MS), NOW, RULES.minLeadMs).toISOString()).toBe(iso(MAX_CLOSE_AHEAD_MS));
      expect(fails(iso(MAX_CLOSE_AHEAD_MS + 1))).toBe("invalid_close_time");
    });

    it("refuses a time in the past even without a lead", () => {
      expect(fails("2026-10-01T00:00:00Z", 0)).toBe("invalid_close_time");
    });
  });
});

describe("prices and amounts", () => {
  describe("validateStartingPrice", () => {
    it("accepts every price from 0.01 to 0.99 with two decimals", () => {
      const prices = Array.from({ length: 99 }, (_, index) => Number(`0.${String(index + 1).padStart(2, "0")}`));
      for (const price of prices) expect(validateStartingPrice(price)).toBe(price);
    });

    it.each([0, 1, 0.001, 0.295, 0.29000001, 0.999, -0.5, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "0.5", null, undefined])("refuses %j", (price) => {
      expect(codeOf(() => validateStartingPrice(price))).toBe("invalid_starting_price");
    });
  });

  describe("noStartingPrice", () => {
    it.each([
      [0.35, 0.65],
      [0.29, 0.71],
      [0.01, 0.99],
    ])("is the rest of 1 for %f, without a floating point remainder: %f", (yes, no) => {
      expect(noStartingPrice(yes)).toBe(no);
    });
  });

  describe("validateFundingAmount", () => {
    it.each([100, 100_000])("accepts %i, a limit of the configured range", (amount) => {
      expect(validateFundingAmount(amount, RULES)).toBe(amount);
    });

    it.each([99, 100_001, 150.5, 0, -100, "1000", Number.NaN, 2 ** 53])("refuses %j", (amount) => {
      expect(codeOf(() => validateFundingAmount(amount, RULES))).toBe("invalid_funding_amount");
    });
  });
});

describe("statuses and outcomes", () => {
  it("knows the five statuses and no other", () => {
    expect(MARKET_STATUSES.every(isMarketStatus)).toBe(true);
    expect(MARKET_STATUSES).toEqual(["draft", "opening", "open", "closed", "resolved"]);
    expect(isMarketStatus("cancelled")).toBe(false);
    expect(isMarketStatus(undefined)).toBe(false);
  });

  it("knows YES, NO and INVALID as outcomes and nothing else", () => {
    for (const outcome of ["YES", "NO", "INVALID"]) expect(isOutcome(outcome), outcome).toBe(true);
    for (const other of ["yes", "invalid", "DRAW", "", 1, null, undefined]) expect(isOutcome(other), String(other)).toBe(false);
  });

  it("parses an outcome, or names the field of a bad one", () => {
    expect(parseOutcome("NO")).toBe("NO");
    expect(thrown(() => parseOutcome("MAYBE"))).toMatchObject({ code: "invalid_outcome", field: "outcome" });
  });
});

describe("the life of a market", () => {
  const draft = newMarket(VALID_INPUT, RULES);
  const later = new Date(NOW.getTime() + MINUTE);
  const open = () => completeOpening(beginOpening(draft, later), later);
  const closed = () => closeMarket(open(), "admin-1", later);

  it("allows draft > opening > open > closed > resolved and opening > draft, and no other move", () => {
    const allowed = new Set<string>(["draft>opening", "opening>open", "opening>draft", "open>closed", "closed>resolved"]);
    const moves = MARKET_STATUSES.flatMap((from) => MARKET_STATUSES.map((to): [MarketStatus, MarketStatus] => [from, to]));

    for (const [from, to] of moves) expect(canTransition(from, to), `${from} > ${to}`).toBe(allowed.has(`${from}>${to}`));
  });

  it("raises the version by one with each move and sets only what that move owns", () => {
    const opening = beginOpening(draft, later);
    expect(opening).toMatchObject({ status: "opening", version: 2, updatedAt: later, openedAt: null });

    const opened = completeOpening(opening, later);
    expect(opened).toMatchObject({ status: "open", version: 3, openedAt: later });

    const shut = closeMarket(opened, "admin-2", later);
    expect(shut).toMatchObject({ status: "closed", version: 4, closedAt: later, closedBy: "admin-2", outcome: null });

    const settled = resolveMarket(shut, "NO", "admin-3", later);
    expect(settled).toMatchObject({ status: "resolved", version: 5, outcome: "NO", resolvedAt: later, resolvedBy: "admin-3" });
  });

  it("does not change the market it started from", () => {
    beginOpening(draft, later);

    expect(draft).toMatchObject({ status: "draft", version: 1 });
  });

  it("returns an unfunded opening to draft, one version further", () => {
    expect(revertOpening(beginOpening(draft, later), later)).toMatchObject({ status: "draft", version: 3, openedAt: null });
  });

  it.each([
    ["closing a draft", () => closeMarket(draft, "a", later)],
    ["completing the opening of a draft", () => completeOpening(draft, later)],
    ["reverting a draft", () => revertOpening(draft, later)],
    ["resolving a draft", () => resolveMarket(draft, "YES", "a", later)],
    ["opening a closed market", () => beginOpening(closed(), later)],
  ])("refuses %s", (_what, attempt) => {
    expect(thrown(attempt)).toMatchObject({ code: "invalid_transition", field: "status" });
  });

  it("checks the outcome of a resolution", () => {
    expect(codeOf(() => resolveMarket(closed(), "MAYBE" as never, "a", later))).toBe("invalid_outcome");
  });
});

describe("isDueForClose", () => {
  const open = completeOpening(beginOpening(newMarket(VALID_INPUT, RULES), NOW), NOW);
  const at = (offsetMs: number) => new Date(open.closeTime.getTime() + offsetMs);

  it("is true from the close time itself on, and false a millisecond before it", () => {
    expect([-1, 0, 1].map((offset) => isDueForClose(open, at(offset)))).toEqual([false, true, true]);
  });

  it("is false for a market that is not open, however late it is", () => {
    const others = [newMarket(VALID_INPUT, RULES), beginOpening(newMarket(VALID_INPUT, RULES), NOW), closeMarket(open, "a", NOW)];
    expect(others.map((market) => isDueForClose(market, at(MINUTE)))).toEqual([false, false, false]);
  });
});
