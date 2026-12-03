import type { FastifyInstance } from "fastify";
import { HttpError } from "../problems.js";
import { schemas } from "../schemas.js";

export interface HealthChecks {
  ping(): Promise<void>;
  isDraining(): boolean;
}

/** Probes for Kubernetes. They take no token. */
export function registerHealthRoutes(app: FastifyInstance, checks: HealthChecks): void {
  const options = { schema: schemas.health, logLevel: "warn" } as const;

  app.get("/health/startup", options, () => ({ status: "up" }));

  app.get("/health/ready", options, async (request) => {
    if (checks.isDraining()) throw new HttpError(503, "shutting_down", "The service is shutting down");
    try {
      await checks.ping();
    } catch (error) {
      request.log.warn({ err: error }, "The database does not answer");
      throw new HttpError(503, "not_ready", "The database does not answer");
    }
    return { status: "up" };
  });

  app.get("/health/live", options, () => ({ status: "up" }));
}
