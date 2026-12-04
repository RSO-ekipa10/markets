import type { FakeFundingMode } from "../../config.js";
import type { FundingClient, FundingRequest, FundingResult } from "../../usecases/ports.js";

/**
 * The funding client of local runs and of the use-case tests. Results put in with `enqueue` answer first, one per call;
 * after that the mode decides: funded, insufficient credits, or unknown (a timeout: the market stays opening and the
 * retry worker keeps trying). It never throws.
 *
 * It repeats what trading does: a key that was answered "funded" is answered "funded" again, whatever is queued. An
 * answer that took nothing is not remembered, so a market that went back to draft can be opened again after a top-up.
 */
export class FakeFundingClient implements FundingClient {
  /** Every call in order, with the idempotency key it carried. */
  readonly calls: Array<{ request: FundingRequest; idempotencyKey: string }> = [];
  private readonly queued: FundingResult[] = [];
  private readonly fundedKeys = new Set<string>();

  constructor(public mode: FakeFundingMode = "funded") {}

  enqueue(...results: FundingResult[]): void {
    this.queued.push(...results);
  }

  fund(request: FundingRequest, idempotencyKey: string): Promise<FundingResult> {
    this.calls.push({ request: { ...request }, idempotencyKey });
    if (this.fundedKeys.has(idempotencyKey)) return Promise.resolve({ kind: "funded" });
    const result = this.queued.shift() ?? this.answerByMode();
    if (result.kind === "funded") this.fundedKeys.add(idempotencyKey);
    return Promise.resolve(result);
  }

  private answerByMode(): FundingResult {
    switch (this.mode) {
      case "funded":
        return { kind: "funded" };
      case "insufficient":
        return { kind: "insufficient_credits" };
      case "unknown":
        return { kind: "unknown", reason: "FAKE_FUNDING_MODE=unknown" };
    }
  }
}
