import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Market, MarketStatus } from "../../domain/market.js";
import { memberHook, tenantAdminHook } from "../auth.js";
import type { RequestHook } from "../auth.js";
import { actorOf } from "../context.js";
import type { UseCases } from "../context.js";
import { schemas } from "../schemas.js";

const isoOrNull = (date: Date | null): string | null => (date === null ? null : date.toISOString());

/** A market as `components/schemas/Market` of contracts/openapi.yaml: its dates are ISO 8601 text. */
function toJson(market: Market) {
  return {
    id: market.id,
    tenantId: market.tenantId,
    question: market.question,
    description: market.description,
    closeTime: market.closeTime.toISOString(),
    startingPrice: market.startingPrice,
    fundingAmount: market.fundingAmount,
    status: market.status,
    outcome: market.outcome,
    version: market.version,
    createdBy: market.createdBy,
    createdAt: market.createdAt.toISOString(),
    updatedAt: market.updatedAt.toISOString(),
    openedAt: isoOrNull(market.openedAt),
    closedAt: isoOrNull(market.closedAt),
    closedBy: market.closedBy,
    resolvedAt: isoOrNull(market.resolvedAt),
    resolvedBy: market.resolvedBy,
  };
}

interface WithId {
  Params: { id: string };
}

/** Ids are compared in lower case, whatever case the caller wrote the path in. */
const marketIdOf = (request: FastifyRequest<WithId>): string => request.params.id.toLowerCase();

/**
 * The routes for a tenant's markets. Authentication is an onRequest hook, so a missing token is a 401 first. The role
 * check runs in preValidation, ahead of the validation of query, path and body, so a caller without rights learns
 * nothing from the validation errors. The tenant is never read from the request: the use cases take it from the token
 * (see actorOf).
 */
export function registerMarketRoutes(app: FastifyInstance, useCases: UseCases, authenticate: RequestHook): void {
  const guarded = (preValidation: RequestHook) => ({ onRequest: authenticate, preValidation });
  const forReaders = guarded(memberHook);
  const forAdmins = guarded(tenantAdminHook);

  app.get<{ Querystring: { status?: MarketStatus; limit?: number; cursor?: string } }>(
    "/v1/markets",
    { schema: schemas.listMarkets, ...forReaders },
    async (request) => {
      const { status, limit, cursor } = request.query;
      const page = await useCases.listMarkets.execute({ actor: actorOf(request), status, limit, cursor });
      return { items: page.items.map(toJson), nextCursor: page.nextCursor };
    },
  );

  app.get<WithId>("/v1/markets/:id", { schema: schemas.getMarket, ...forReaders }, async (request) => {
    const market = await useCases.getMarket.execute({ actor: actorOf(request), marketId: marketIdOf(request) });
    return toJson(market);
  });

  app.post<{ Body: { question: string; description?: string; closeTime: string; startingPrice: number; fundingAmount: number } }>(
    "/v1/markets",
    { schema: schemas.createMarket, ...forAdmins },
    async (request, reply) => {
      const market = await useCases.createMarket.execute({ actor: actorOf(request), ...request.body });
      return reply.code(201).header("location", `/v1/markets/${market.id}`).send(toJson(market));
    },
  );

  // 200: the market is funded and open. 202: the funding outcome is unknown, the market stays "opening" and a worker
  // repeats the call.
  app.post<WithId>("/v1/markets/:id/open", { schema: schemas.openMarket, ...forAdmins }, async (request, reply) => {
    const { market, state } = await useCases.openMarket.execute({ actor: actorOf(request), marketId: marketIdOf(request) });
    return reply.code(state === "open" ? 200 : 202).send(toJson(market));
  });

  app.post<WithId>("/v1/markets/:id/close", { schema: schemas.closeMarket, ...forAdmins }, async (request) => {
    const market = await useCases.closeMarket.execute({ actor: actorOf(request), marketId: marketIdOf(request) });
    return toJson(market);
  });

  app.post<WithId & { Body: { outcome: string } }>("/v1/markets/:id/resolve", { schema: schemas.resolveMarket, ...forAdmins }, async (request) => {
    const { outcome } = request.body;
    const market = await useCases.resolveMarket.execute({ actor: actorOf(request), marketId: marketIdOf(request), outcome });
    return toJson(market);
  });
}
