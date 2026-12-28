import type { Actor, Clock, IdGenerator, Logger, MarketRole } from "../../src/usecases/ports.js";

// Doubles shared by the use-case, adapter and web tests.

export const TENANT_A = "018f3c1e-7a00-7000-8000-0000000000aa";
export const TENANT_B = "018f3c1e-7a00-7000-8000-0000000000bb";

/** The display name the tests give a tenant: "Organization aa" for TENANT_A. */
export const organizationName = (tenantId: string): string => `Organization ${tenantId.slice(-2)}`;

const HOUR_MS = 3_600_000;

/** A clock that only moves when a test says so. */
export class TestClock implements Clock {
  private epochMs: number;

  constructor(start: Date = new Date("2026-11-01T10:00:00.000Z")) {
    this.epochMs = start.getTime();
  }

  now(): Date {
    return new Date(this.epochMs);
  }

  advanceMs(ms: number): void {
    this.epochMs += ms;
  }

  /** One millisecond forward: rows written one after another then sort in a known order. */
  tick(): void {
    this.advanceMs(1);
  }
}

/** Valid, UUIDv7-like ids that grow by one: ...0001, ...0002 */
export class SequentialIds implements IdGenerator {
  private last = 0;

  newId(): string {
    this.last += 1;
    return `00000000-0000-7000-8000-${`${this.last}`.padStart(12, "0")}`;
  }
}

type Level = "info" | "warn" | "error";

export class RecordingLogger implements Logger {
  readonly lines: Array<{ level: string; fields: Readonly<Record<string, unknown>>; message: string | undefined }> = [];

  info(fields: object, message?: string): void {
    this.record("info", fields, message);
  }

  warn(fields: object, message?: string): void {
    this.record("warn", fields, message);
  }

  error(fields: object, message?: string): void {
    this.record("error", fields, message);
  }

  /** The messages logged so far, only those of one level when given. */
  messages(level?: string): Array<string | undefined> {
    const wanted = level === undefined ? this.lines : this.lines.filter((line) => line.level === level);
    return wanted.map((line) => line.message);
  }

  private record(level: Level, fields: object, message: string | undefined): void {
    this.lines.push({ level, fields: { ...fields }, message });
  }
}

/** A caller of the market endpoints, shaped like the web layer builds it from a token. */
export function actor(userId: string, role: MarketRole = "tenant-admin", tenantId = TENANT_A): Actor {
  return { userId, tenantId, role, causationId: `req-${userId}`, correlationId: `corr-${userId}` };
}

/** The close time of a market that closes `hours` after the clock's now, written as the API takes it. */
export function closeTimeIn(clock: Clock, hours: number): string {
  return new Date(clock.now().getTime() + hours * HOUR_MS).toISOString();
}
