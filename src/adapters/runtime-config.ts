import type { RuntimeSettings } from "../config.js";
import type { MarketRules } from "../domain/market.js";
import type { MarketRulesSource } from "../usecases/ports.js";

/** The settings in force. Use cases ask it for the market rules on every request, so a change applies at once. */
export class RuntimeSettingsHolder implements MarketRulesSource {
  #settings: RuntimeSettings;

  // Copies on the way in, so the caller's object (the defaults, for one) stays untouched.
  constructor(initial: RuntimeSettings) {
    this.#settings = structuredClone(initial);
  }

  get(): RuntimeSettings {
    return this.#settings;
  }

  set(next: RuntimeSettings): void {
    this.#settings = structuredClone(next);
  }

  current(): MarketRules {
    return this.#settings.marketRules;
  }
}
