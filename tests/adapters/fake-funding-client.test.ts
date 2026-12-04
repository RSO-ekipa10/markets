import { describe, expect, it } from "vitest";
import { FakeFundingClient } from "../../src/adapters/memory/fake-funding-client.js";
import type { FundingRequest } from "../../src/usecases/ports.js";

const request: FundingRequest = { marketId: "m-1", tenantId: "t-1", creatorId: "admin-1", amount: 500 };

describe("FakeFundingClient", () => {
  it("funds by default and records every call with its idempotency key", async () => {
    const client = new FakeFundingClient();
    expect(await client.fund(request, "m-1")).toEqual({ kind: "funded" });
    expect(client.calls).toEqual([{ request, idempotencyKey: "m-1" }]);
  });

  it("answers by mode: insufficient credits, or an unknown outcome that names the mode", async () => {
    const client = new FakeFundingClient("insufficient");
    expect(await client.fund(request, "k1")).toEqual({ kind: "insufficient_credits" });
    client.mode = "unknown";
    expect(await client.fund(request, "k2")).toEqual({ kind: "unknown", reason: "FAKE_FUNDING_MODE=unknown" });
  });

  it("answers what was queued first, one result per call, and then falls back to the mode", async () => {
    const client = new FakeFundingClient("funded");
    client.enqueue({ kind: "unknown", reason: "timeout" }, { kind: "insufficient_credits" });
    expect((await client.fund(request, "k1")).kind).toBe("unknown");
    expect((await client.fund(request, "k1")).kind).toBe("insufficient_credits");
    expect((await client.fund(request, "k1")).kind).toBe("funded");
  });

  it("repeats what trading does: a key that was funded is funded again, before the queue; a refusal is not remembered", async () => {
    const client = new FakeFundingClient("insufficient");
    expect((await client.fund(request, "k1")).kind).toBe("insufficient_credits");
    client.enqueue({ kind: "funded" });
    expect((await client.fund(request, "k1")).kind).toBe("funded");

    client.enqueue({ kind: "unknown", reason: "timeout" });
    expect((await client.fund(request, "k1")).kind).toBe("funded");
    // The queued answer was not used up by the replay.
    expect((await client.fund(request, "k2")).kind).toBe("unknown");
  });

  it("copies the request it records, so a later change by the caller does not alter the record", async () => {
    const client = new FakeFundingClient();
    const mutable = { ...request };
    await client.fund(mutable, "k1");
    mutable.amount = 1;
    expect(client.calls[0]?.request.amount).toBe(500);
  });
});
