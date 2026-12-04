import { describe, expect, it } from "vitest";
import { RuntimeSettingsHolder } from "../../src/adapters/runtime-config.js";
import { DEFAULT_RUNTIME_SETTINGS } from "../../src/config.js";
import type { RuntimeSettings } from "../../src/config.js";

describe("RuntimeSettingsHolder", () => {
  it("hands out the market rules and takes new settings", () => {
    const holder = new RuntimeSettingsHolder(DEFAULT_RUNTIME_SETTINGS);
    expect(holder.current()).toEqual(DEFAULT_RUNTIME_SETTINGS.marketRules);

    const next: RuntimeSettings = { logLevel: "debug", marketRules: { fundingMin: 1, fundingMax: 2, minLeadMs: 0 } };
    holder.set(next);
    next.marketRules.fundingMax = 99;

    expect(holder.get()).toEqual({ logLevel: "debug", marketRules: { fundingMin: 1, fundingMax: 2, minLeadMs: 0 } });
    expect(holder.current()).toEqual({ fundingMin: 1, fundingMax: 2, minLeadMs: 0 });
  });

  it("copies the startup settings, so the defaults cannot be changed through it", () => {
    const holder = new RuntimeSettingsHolder(DEFAULT_RUNTIME_SETTINGS);
    holder.get().marketRules.fundingMax = 1;
    expect(DEFAULT_RUNTIME_SETTINGS.marketRules.fundingMax).toBe(100_000);
  });
});
