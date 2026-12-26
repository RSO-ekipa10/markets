import type { FastifyInstance, FastifyRequest } from "fastify";
import { HttpError } from "../problems.js";
import { schemas } from "../schemas.js";

export interface HealthChecks {
  ping(): Promise<void>;
  isDraining(): boolean;
  /** False while the database is still being migrated. */
  isStarted(): boolean;
  /** False until the first attempt to take the event consumers has ended, in whatever way. */
  consumersTried(): boolean;
  /** The event consumers that the broker has refused since the start (see TenantCreatedConsumer). */
  refusedConsumers(): string[];
}

const UP = { status: "up" } as const;

/** Kubernetes probes. They take no token and, being polled constantly, log only warnings. */
export function registerHealthRoutes(app: FastifyInstance, checks: HealthChecks): void {
  function requireStarted(): void {
    if (!checks.isStarted()) throw new HttpError({ status: 503, code: "starting", message: "The service is still applying migrations" });
  }

  // A broker that is away does not make the service unready: the API works without it. One that refuses this version's
  // consumer does: such a version answers as if all were well and learns of no new tenant and no suspension, so it
  // never gets ready and the one before goes on.
  async function ready(request: FastifyRequest) {
    if (checks.isDraining()) throw new HttpError({ status: 503, code: "shutting_down", message: "The service is shutting down" });
    requireStarted();
    // Not known yet is not "not refused": a rollout would go on before the broker has answered.
    if (!checks.consumersTried()) throw new HttpError({ status: 503, code: "starting", message: "The service has not tried to read the tenant events yet" });
    const refused = checks.refusedConsumers();
    if (refused.length > 0) throw new HttpError({ status: 503, code: "not_ready", message: `The broker refuses the consumers ${refused.join(", ")}` });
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
