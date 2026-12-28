import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RuntimeConfigWatcher, RuntimeSettingsHolder, applySettings } from "../../src/adapters/runtime-config.js";
import { DEFAULT_RUNTIME_SETTINGS } from "../../src/config.js";
import type { RuntimeSettings } from "../../src/config.js";
import { createLogger } from "../../src/logger.js";
import { RecordingLogger } from "../support/fakes.js";

describe("RuntimeSettingsHolder", () => {
  it("hands out the market rules and takes new settings", () => {
    const holder = new RuntimeSettingsHolder(DEFAULT_RUNTIME_SETTINGS);
    expect(holder.current()).toEqual(DEFAULT_RUNTIME_SETTINGS.marketRules);

    const next: RuntimeSettings = { logLevel: "debug", marketRules: { fundingMin: 1, fundingMax: 2, minLeadMs: 0 }, dailyLimits: { markets: 3, shareLinks: 4 }, autoClose: { enabled: false, intervalMs: 2000 } };
    holder.set(next);
    next.marketRules.fundingMax = 99;

    expect(holder.get()).toEqual({ logLevel: "debug", marketRules: { fundingMin: 1, fundingMax: 2, minLeadMs: 0 }, dailyLimits: { markets: 3, shareLinks: 4 }, autoClose: { enabled: false, intervalMs: 2000 } });
    expect(holder.autoClose()).toEqual({ enabled: false, intervalMs: 2000 });
    expect(holder.current()).toEqual({ fundingMin: 1, fundingMax: 2, minLeadMs: 0 });
    expect(holder.dailyLimits()).toEqual({ markets: 3, shareLinks: 4 });
  });

  it("copies the startup settings, so the defaults cannot be changed through it", () => {
    const holder = new RuntimeSettingsHolder(DEFAULT_RUNTIME_SETTINGS);
    holder.get().marketRules.fundingMax = 1;
    expect(DEFAULT_RUNTIME_SETTINGS.marketRules.fundingMax).toBe(100_000);
  });
});

describe("applySettings", () => {
  it("changes the rules and what the logger, and a child made later, writes", () => {
    const written: string[] = [];
    const logger = createLogger("info", { write: (line) => void written.push(line) });
    const holder = new RuntimeSettingsHolder(DEFAULT_RUNTIME_SETTINGS);
    const apply = applySettings(holder, logger);

    apply({ ...DEFAULT_RUNTIME_SETTINGS, logLevel: "debug", marketRules: { fundingMin: 1, fundingMax: 2, minLeadMs: 3 } });
    logger.debug("shown");
    logger.child({}).debug("shown by a child");
    apply({ ...DEFAULT_RUNTIME_SETTINGS, logLevel: "error" });
    logger.info("hidden");

    expect(written.map((line) => (JSON.parse(line) as { msg: string }).msg)).toEqual(["shown", "shown by a child"]);
    expect(holder.get()).toEqual({ ...DEFAULT_RUNTIME_SETTINGS, logLevel: "error" });
  });
});

describe("RuntimeConfigWatcher", () => {
  let folder: string;
  let file: string;
  let logger: RecordingLogger;
  let holder: RuntimeSettingsHolder;
  let watcher: RuntimeConfigWatcher;
  let applied: number;

  const watch = (envKeys: string[] = [], startup = DEFAULT_RUNTIME_SETTINGS): RuntimeConfigWatcher => {
    holder = new RuntimeSettingsHolder(startup);
    return new RuntimeConfigWatcher({
      file,
      pollMs: 5,
      startup,
      envKeys,
      inForce: () => holder.get(),
      apply: (settings) => {
        applied += 1;
        holder.set(settings);
      },
      logger,
    });
  };

  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), "markets-runtime-"));
    file = join(folder, "runtime.env");
    logger = new RecordingLogger();
    applied = 0;
    watcher = watch();
  });
  afterEach(async () => {
    await watcher.stop();
    await rm(folder, { recursive: true, force: true });
  });

  it("applies the file once per content", async () => {
    await writeFile(file, "MARKET_FUNDING_MAX=700\n");
    expect(await watcher.checkNow()).toBe(true);
    expect(await watcher.checkNow()).toBe(false);
    expect(holder.current()).toEqual({ ...DEFAULT_RUNTIME_SETTINGS.marketRules, fundingMax: 700 });

    await writeFile(file, "LOG_LEVEL=debug\n");
    expect(await watcher.checkNow()).toBe(true);
    expect(holder.get()).toEqual({ ...DEFAULT_RUNTIME_SETTINGS, logLevel: "debug" });
    expect(applied).toBe(2);
    expect(logger.messages("warn")).toEqual([]);
  });

  it("has the file's settings in force when start() resolves, follows it, and stops with stop()", async () => {
    await writeFile(file, "MARKET_MIN_LEAD_MS=1000\n");
    await watcher.start();
    expect(holder.current().minLeadMs).toBe(1000);

    await writeFile(file, "MARKET_MIN_LEAD_MS=2000\n");
    await vi.waitFor(() => expect(holder.current().minLeadMs).toBe(2000));

    await watcher.stop();
    await writeFile(file, "MARKET_MIN_LEAD_MS=3000\n");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(holder.current().minLeadMs).toBe(2000);
  });

  it("keeps a value that the file changed earlier when a later edit breaks it, and warns", async () => {
    await writeFile(file, "MARKET_FUNDING_MAX=700\n");
    await watcher.checkNow();
    await writeFile(file, "MARKET_FUNDING_MAX=7OO\nMARKET_FUNDING_MIN=10\n");
    await watcher.checkNow();

    expect(holder.current()).toMatchObject({ fundingMin: 10, fundingMax: 700 });
    expect(logger.lines.filter((line) => line.level === "warn").map((line) => line.fields)).toEqual([
      { file, problem: expect.stringContaining("MARKET_FUNDING_MAX must be an integer") },
    ]);
  });

  it("leaves a key of the environment alone", async () => {
    watcher = watch(["LOG_LEVEL"], { ...DEFAULT_RUNTIME_SETTINGS, logLevel: "error" });
    await writeFile(file, "LOG_LEVEL=trace\nMARKET_FUNDING_MIN=3\n");
    await watcher.checkNow();
    expect(holder.get().logLevel).toBe("error");
    expect(holder.current().fundingMin).toBe(3);
  });

  it("switches the automatic close off for a value that is no switch position, and logs that as an error", async () => {
    await writeFile(file, "AUTO_CLOSE_ENABLED=flase\n");
    await watcher.checkNow();

    expect(holder.autoClose().enabled).toBe(false);
    expect(logger.messages("error")).toEqual([expect.stringContaining("the automatic close is off")]);
  });

  it("asks for a person once while that value stays wrong, and again when it is wrong anew", async () => {
    const asked: unknown[] = [];
    for (const content of ["AUTO_CLOSE_ENABLED=flase\n", "AUTO_CLOSE_ENABLED=flase\nLOG_LEVEL=warn\n", "AUTO_CLOSE_ENABLED=true\n", "AUTO_CLOSE_ENABLED=ture\n"]) {
      await writeFile(file, content);
      await watcher.checkNow();
      asked.push(logger.lines.filter((line) => line.fields["needsPerson"] === true).length);
    }

    expect(asked).toEqual([1, 1, 1, 2]);
    expect(logger.messages("error")).toHaveLength(3);
  });

  it("keeps the settings while the file is missing, and logs that once per loss", async () => {
    expect(await watcher.checkNow()).toBe(false);
    expect(await watcher.checkNow()).toBe(false);
    expect(logger.messages("warn")).toHaveLength(1);

    await writeFile(file, "MARKET_FUNDING_MAX=700\n");
    expect(await watcher.checkNow()).toBe(true);
    await rm(file);
    expect(await watcher.checkNow()).toBe(false);
    expect(logger.messages("warn")).toHaveLength(2);
    expect(holder.current().fundingMax).toBe(700);
  });
});
