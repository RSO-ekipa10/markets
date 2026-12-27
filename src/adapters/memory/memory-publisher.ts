import type { CloudEvent } from "../../domain/events.js";
import type { EventPublisher, Logger } from "../../usecases/ports.js";

export type PublishedMessage = {
  readonly messageId: string;
  readonly subject: string;
  readonly event: CloudEvent<unknown>;
  readonly headers: Readonly<Record<string, string>>;
};

/**
 * Publisher without a broker. Without a logger (tests) it records every message in `published`. With a logger (local
 * runs) it only logs them: a process that lives for days must not keep every event in memory, so `published` stays empty.
 */
export class MemoryEventPublisher implements EventPublisher {
  readonly published: PublishedMessage[] = [];
  /** The next this many publishes fail, like an unreachable broker. */
  failNext = 0;
  private readonly accept: (message: PublishedMessage) => void;

  constructor(logger?: Logger) {
    this.accept = logger
      ? ({ subject, messageId, event }) => logger.info({ subject, eventId: messageId, type: event.type }, "Event published (in memory)")
      : (message) => void this.published.push(message);
  }

  publish(subject: string, event: CloudEvent<unknown>, messageId: string, headers: Readonly<Record<string, string>> = {}): Promise<void> {
    if (this.takeFailure()) return Promise.reject(new Error("The in-memory publisher was told to fail"));
    this.accept({ messageId, subject, event, headers });
    return Promise.resolve();
  }

  private takeFailure(): boolean {
    if (this.failNext <= 0) return false;
    this.failNext -= 1;
    return true;
  }
}
