import type { FakeFundingMode } from "../../config.js";
import type { FundingClient, FundingRequest, FundingResult } from "../../usecases/ports.js";

const funded = (): FundingResult => ({ kind: "funded" });

const ANSWERS: Record<FakeFundingMode, () => FundingResult> = {
  funded,
  insufficient: () => ({ kind: "insufficient_credits" }),
  // A timeout: the market stays opening and the retry worker keeps trying.
  unknown: () => ({ kind: "unknown", reason: "FAKE_FUNDING_MODE=unknown" }),
};

/**
 * Stands in for trading in local runs and in the use-case tests, and never throws. A result put in with `enqueue`
 * answers the next call; with none queued the mode decides.
 *
 * Like trading, it answers a key it has already funded with "funded" again, queue or not. Answers that took no credits
 * are forgotten, so a market that went back to draft can be opened once more after a top-up.
 */
export class FakeFundingClient implements FundingClient {
  /** Every call in order, with the idempotency key it carried. */
  readonly calls: Array<{ request: FundingRequest; idempotencyKey: string }> = [];
  private readonly pending: FundingResult[] = [];
  private readonly settledKeys = new Set<string>();

  constructor(public mode: FakeFundingMode = "funded") {}

  enqueue(...results: FundingResult[]): void {
    this.pending.push(...results);
  }

  fund(request: FundingRequest, idempotencyKey: string): Promise<FundingResult> {
    this.calls.push({ idempotencyKey, request: { ...request } });
    return Promise.resolve(this.settledKeys.has(idempotencyKey) ? funded() : this.take(idempotencyKey));
  }

  private take(idempotencyKey: string): FundingResult {
    const answer = this.pending.shift() ?? ANSWERS[this.mode]();
    if (answer.kind === "funded") this.settledKeys.add(idempotencyKey);
    return answer;
  }
}
