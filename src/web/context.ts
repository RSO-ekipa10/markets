import type { FastifyRequest } from "fastify";
import type { Actor } from "../usecases/ports.js";
import type { MarketUseCases, ShareLinkUseCases, Visitor } from "../usecases/use-cases.js";
import { marketRoleOf, requireMember } from "./auth.js";

export type UseCases = MarketUseCases & ShareLinkUseCases;

/**
 * Who calls and which request it is. The tenant and the role come from the token alone (403 for a platform admin, for
 * a token with no tenant or with no market role). The correlation id is the caller's; the causation id is this request's.
 */
export function actorOf(request: FastifyRequest): Actor {
  const { userId, tenantId, role } = requireMember(request);
  return { userId, tenantId, role, correlationId: request.correlationId, causationId: request.id };
}

/** Who opens a share link. Any valid token will do, since the point of a link is to reach people outside the tenant. */
export function visitorOf({ auth }: FastifyRequest): Visitor | null {
  if (auth === null) return null;
  const { tenantId, email, emailVerified } = auth;
  return { tenantId: tenantId === null ? null : tenantId.toLowerCase(), role: marketRoleOf(auth), email, emailVerified };
}
