import type { OutgoingHttpHeaders } from "node:http";
import { Writable } from "node:stream";
import type { FastifyInstance } from "fastify";
import { createLogger } from "../../src/logger.js";
import { buildApp } from "../../src/web/app.js";

export function createHarness() {
  const logLines: string[] = [];
  const sink = new Writable({
    write(chunk, _encoding, callback) {
      logLines.push(chunk.toString());
      callback();
    },
  });
  let draining = false;
  const core = { store: { ping: (): Promise<void> => Promise.resolve() } };
  const app = buildApp({
    logger: createLogger("info", sink),
    health: { ping: () => core.store.ping(), isDraining: () => draining },
  });
  return {
    app,
    core,
    logLines,
    setDraining(value: boolean) {
      draining = value;
    },
  };
}

export interface CallOptions {
  body?: string | Record<string, unknown>;
  headers?: OutgoingHttpHeaders;
}

export interface Answer {
  status: number;
  body: Record<string, unknown>;
  headers: OutgoingHttpHeaders;
}

export async function call(
  harness: { app: FastifyInstance },
  method: string,
  url: string,
  options: CallOptions = {},
): Promise<Answer> {
  const response = await harness.app.inject({
    method: method as "GET" | "POST" | "PUT" | "DELETE",
    url,
    headers: options.headers,
    payload: options.body,
  });
  const text = response.body;
  return {
    status: response.statusCode,
    body: text ? (JSON.parse(text) as Record<string, unknown>) : {},
    headers: response.headers,
  };
}
