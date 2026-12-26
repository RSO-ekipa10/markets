import { createServer } from "node:net";
import type { Server, Socket } from "node:net";

/** Sends `body` to whoever listens on the subject, with a status line instead of a message when `status` is given. */
type Send = (to: string, body: string, status?: string) => void;

/**
 * As much of a NATS server with JetStream as it takes to declare the consumer of tenant events and to begin reading, so
 * that a test without a container can make the broker refuse it. It holds one stream and delivers no message; whether the
 * real broker agrees is for the integration tests.
 */
export class FakeNats {
  /** Set, it answers with this to whoever wants to make or change a consumer. */
  creationError: { code: number; err_code: number; description: string } | null = null;
  /** Set, it keeps back its answer to whoever wants a consumer, until release(). */
  holding = false;
  private held: Array<() => void> = [];
  /** How often somebody asked for a consumer. */
  asked = 0;
  private config: object | null = null;
  private stream: string | null = null;
  /** The open requests for messages. */
  private pulls: Array<(status: string) => void> = [];
  private readonly sockets = new Set<Socket>();
  private server: Server | null = null;

  constructor(private readonly port: number) {}

  get url(): string {
    return `nats://127.0.0.1:${this.port}`;
  }

  /** How many requests for messages wait. */
  get readers(): number {
    return this.pulls.length;
  }

  addStream(name: string): void {
    this.stream = name;
  }

  /** Deletes the consumer and tells those who read from it, as the broker does. */
  deleteConsumer(): void {
    this.config = null;
    for (const end of this.pulls.splice(0)) end("409 Consumer Deleted");
  }

  release(): void {
    this.holding = false;
    for (const answer of this.held.splice(0)) answer();
  }

  async up(): Promise<void> {
    const server = createServer((socket) => this.serve(socket));
    this.server = server;
    await new Promise<void>((resolve) => server.listen(this.port, "127.0.0.1", resolve));
  }

  async down(): Promise<void> {
    const { server } = this;
    this.server = null;
    this.sockets.forEach((socket) => socket.destroy());
    if (server !== null) await new Promise((resolve) => server.close(resolve));
  }

  private serve(socket: Socket): void {
    this.sockets.add(socket.setNoDelay(true).on("error", () => undefined));
    socket.on("close", () => this.sockets.delete(socket));
    const subscriptions = new Map<string, string>();
    const send: Send = (to, body, status) => {
      const sid = [...subscriptions].find(([, pattern]) => (/\.[*>]$/.test(pattern) ? to.startsWith(pattern.slice(0, -1)) : pattern === to))?.[0];
      if (sid === undefined) return;
      const headers = status === undefined ? "" : `NATS/1.0 ${status}\r\n\r\n`;
      const sizes = headers === "" ? `${Buffer.byteLength(body)}` : `${Buffer.byteLength(headers)} ${Buffer.byteLength(headers + body)}`;
      socket.write(`${headers === "" ? "MSG" : "HMSG"} ${to} ${sid} ${sizes}\r\n${headers}${body}\r\n`);
    };
    socket.write(`INFO ${JSON.stringify({ server_id: "FAKE", version: "2.15.2", proto: 1, headers: true, max_payload: 1_048_576, jetstream: true })}\r\n`);

    let unread = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      unread = Buffer.concat([unread, chunk]);
      for (let end = unread.indexOf("\r\n"); end !== -1; end = unread.indexOf("\r\n")) {
        const [verb, ...words] = unread.toString("utf8", 0, end).split(" ");
        const start = end + 2;
        const size = verb === "PUB" ? Number(words.at(-1)) : null;
        if (size !== null && unread.length < start + size + 2) return;
        const body = size === null ? "" : unread.toString("utf8", start, start + size);
        unread = unread.subarray(size === null ? start : start + size + 2);

        const [first = "", second = ""] = words;
        if (verb === "PING") socket.write("PONG\r\n");
        else if (verb === "SUB") subscriptions.set(words.at(-1) ?? "", first);
        else if (verb === "UNSUB" && second === "") subscriptions.delete(first);
        else if (verb === "PUB") this.answer(first, words.length === 3 ? second : "", body, send);
      }
    });
  }

  /** $JS.API.INFO, $JS.API.CONSUMER.{DURABLE.CREATE,INFO,MSG.NEXT}.<stream>.<consumer>. */
  private answer(subject: string, reply: string, body: string, send: Send): void {
    const say = (value: object): void => send(reply, JSON.stringify(value));
    if (subject === "$JS.API.INFO") return say({ memory: 0, storage: 0, streams: 0, consumers: 0, limits: {}, api: { total: 0, errors: 0 } });
    const [action, stream, name] = subject.replace("$JS.API.CONSUMER.", "").replace("DURABLE.CREATE", "CREATE").replace("MSG.NEXT", "NEXT").split(".");
    if (action === "CREATE") {
      this.asked += 1;
      if (this.holding) return void this.held.push(() => this.create(stream, name, body, say));
      return this.create(stream, name, body, say);
    }
    if (stream !== this.stream) return say({ error: { code: 404, err_code: 10_059, description: "stream not found" } });
    if (this.config === null) return say({ error: { code: 404, err_code: 10_014, description: "consumer not found" } });
    if (action === "NEXT") {
      this.pulls.push((status) => send(reply, "", status));
      return;
    }
    this.describe(stream, name, say);
  }

  private create(stream: string | undefined, name: string | undefined, body: string, say: (value: object) => void): void {
    if (stream !== this.stream) return say({ error: { code: 404, err_code: 10_059, description: "stream not found" } });
    if (this.creationError !== null) return say({ error: this.creationError });
    this.config = (JSON.parse(body) as { config: object }).config;
    this.describe(stream, name, say);
  }

  private describe(stream: string | undefined, name: string | undefined, say: (value: object) => void): void {
    const none = { consumer_seq: 0, stream_seq: 0 };
    say({ stream_name: stream, name, created: new Date(0), config: this.config, delivered: none, ack_floor: none, num_ack_pending: 0, num_redelivered: 0, num_waiting: 0, num_pending: 0 });
  }
}
