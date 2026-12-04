import type { RuntimeSettings } from "../config.js";
import type { MarketRules } from "../domain/market.js";
import type { MarketRulesSource } from "../usecases/ports.js";

const copyOf = (settings: RuntimeSettings): RuntimeSettings => ({
  logLevel: settings.logLevel,
  marketRules: { ...settings.marketRules },
});

/** The settings now in force; the use cases read the market rules from it on every request. */
export class RuntimeSettingsHolder implements MarketRulesSource {
  private settings: RuntimeSettings;

  constructor(startup: RuntimeSettings) {
    this.settings = copyOf(startup);
  }

  current(): MarketRules {
    return this.settings.marketRules;
  }

  get(): RuntimeSettings {
    return this.settings;
  }

  set(settings: RuntimeSettings): void {
    this.settings = copyOf(settings);
  }
}
