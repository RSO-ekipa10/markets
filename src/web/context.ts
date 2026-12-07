import type { FastifyRequest } from "fastify";
import type { Actor } from "../usecases/ports.js";
import type { MarketUseCases } from "../usecases/use-cases.js";
import { requireMember } from "./auth.js";

export type UseCases = MarketUseCases;

/**
 * Who calls and which request it is. The tenant and the role come from the token alone (403 for a platform admin, for
 * a token with no tenant or with no market role). The correlation id is the caller's; the causation id is this request's.
 */
export function actorOf(request: FastifyRequest): Actor {
  const { userId, tenantId, role } = requireMember(request);
  return { userId, tenantId, role, correlationId: request.correlationId, causationId: request.id };
}
