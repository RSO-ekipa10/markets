import { readFile } from "node:fs/promises";
import { parseRuntimeFile } from "../config.js";
import type { AutoCloseSettings, RuntimeSettings } from "../config.js";
import type { MarketRules } from "../domain/market.js";
import type { DailyLimits, DailyLimitsSource, Logger, MarketRulesSource } from "../usecases/ports.js";
import { Poller } from "./poller.js";

/** The settings in force. Use cases ask it for the market rules and the daily limits on every request, so a change applies at once. */
export class RuntimeSettingsHolder implements MarketRulesSource, DailyLimitsSource {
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

  dailyLimits(): DailyLimits {
    return this.#settings.dailyLimits;
  }

  autoClose(): AutoCloseSettings {
    return this.#settings.autoClose;
  }
}

/** Puts new settings in force: the rules for the use cases, the level for the logger. */
export function applySettings(holder: RuntimeSettingsHolder, logger: { level: string }): (settings: RuntimeSettings) => void {
  return (settings) => {
    holder.set(settings);
    logger.level = settings.logLevel;
  };
}

export interface RuntimeConfigWatcherOptions {
  /** RUNTIME_CONFIG_FILE. Its ConfigMap has to be mounted as a directory; a subPath mount never changes. */
  readonly file: string;
  readonly pollMs: number;
  /** Defaults and environment: the value of a key that is not in the file. */
  readonly startup: RuntimeSettings;
  /** Runtime keys that the environment sets and the file therefore cannot. */
  readonly envKeys: readonly string[];
  /** The settings now in force, which a wrong value leaves as they are. */
  readonly inForce: () => RuntimeSettings;
  readonly apply: (settings: RuntimeSettings) => void;
  readonly logger: Logger;
}

/**
 * Applies the runtime file while the service runs (ADR-037). The kubelet updates a mounted ConfigMap by swapping a
 * link, which file events miss, so the file is read again every `pollMs` and compared with the last content. An
 * unreadable file changes nothing and is logged once until it can be read again.
 */
export class RuntimeConfigWatcher {
  private readonly poller: Poller;
  private lastContent: string | null = null;
  private unreadable = false;
  /** A person has been asked to mend AUTO_CLOSE_ENABLED, and it is still wrong. */
  private personAsked = false;

  constructor(private readonly options: RuntimeConfigWatcherOptions) {
    this.poller = new Poller(async () => {
      await this.checkNow();
      return options.pollMs;
    });
  }

  /** Reads the file once; true when new content was applied. */
  async checkNow(): Promise<boolean> {
    const content = await this.read();
    if (content === null || content === this.lastContent) return false;
    this.lastContent = content;

    const { file, startup, envKeys, inForce, apply, logger } = this.options;
    const { settings, problems, autoCloseFailedClosed } = parseRuntimeFile(content, startup, envKeys, inForce());
    for (const problem of problems) logger.warn({ file, problem }, "Ignored a setting of the runtime configuration file");
    // An error, so that it shows at any log level but the quietest.
    if (autoCloseFailedClosed) logger.error({ file, ...(this.personAsked ? {} : { needsPerson: true }) }, "AUTO_CLOSE_ENABLED is neither true nor false, so the automatic close is off");
    this.personAsked = autoCloseFailedClosed;
    apply(settings);
    logger.info({ file, ...settings }, "Applied the runtime configuration");
    return true;
  }

  /** Resolves after the first read, so the service starts with the file's settings. */
  async start(): Promise<void> {
    await this.checkNow();
    this.poller.start();
  }

  stop(): Promise<void> {
    return this.poller.stop();
  }

  private async read(): Promise<string | null> {
    const { file, logger } = this.options;
    try {
      const content = await readFile(file, "utf8");
      this.unreadable = false;
      return content;
    } catch (error) {
      if (!this.unreadable) logger.warn({ file, err: error }, "The runtime configuration file cannot be read; the settings stay as they are");
      this.unreadable = true;
      return null;
    }
  }
}
