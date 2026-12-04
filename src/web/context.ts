import type { FastifyRequest } from "fastify";
import type { Actor } from "../usecases/ports.js";
import type { MarketUseCases } from "../usecases/use-cases.js";
import { requireMember } from "./auth.js";

export type UseCases = MarketUseCases;

/**
 * Who is calling and which request it is. The tenant and the role come only from the token (403 for a platform admin, a
 * token without a tenant or without a market role); the ids that tie the work to the request are the caller's
 * correlation id and the id of this request.
 */
export function actorOf(request: FastifyRequest): Actor {
  const member = requireMember(request);
  return { ...member, correlationId: request.correlationId, causationId: request.id };
}
