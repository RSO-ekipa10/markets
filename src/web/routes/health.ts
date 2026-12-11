import type { FastifyInstance, FastifyRequest } from "fastify";
import { HttpError } from "../problems.js";
import { schemas } from "../schemas.js";

export interface HealthChecks {
  ping(): Promise<void>;
  isDraining(): boolean;
  /** False while the database is still being migrated. */
  isStarted(): boolean;
}

const UP = { status: "up" } as const;

/** Kubernetes probes. They take no token and, being polled constantly, log only warnings. */
export function registerHealthRoutes(app: FastifyInstance, checks: HealthChecks): void {
  function requireStarted(): void {
    if (!checks.isStarted()) throw new HttpError({ status: 503, code: "starting", message: "The service is still applying migrations" });
  }

  async function ready(request: FastifyRequest) {
    if (checks.isDraining()) throw new HttpError({ status: 503, code: "shutting_down", message: "The service is shutting down" });
    requireStarted();
    try {
      await checks.ping();
    } catch (error) {
      request.log.warn({ err: error }, "The store does not answer");
      throw new HttpError({ status: 503, code: "not_ready", message: "The store does not answer" });
    }
    return UP;
  }

  const probe = { schema: schemas.health, logLevel: "warn" } as const;
  app.get("/health/startup", probe, () => {
    requireStarted();
    return UP;
  });
  app.get("/health/ready", probe, ready);
  app.get("/health/live", probe, () => UP);
}
