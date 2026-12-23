import type { FastifyInstance } from "fastify";
import type { LinkType } from "../../domain/sharing.js";
import type { AdmitShareLinkInput, ShareLinkUseCases, ShareLinkView } from "../../usecases/use-cases.js";
import { memberHook, onlyClient } from "../auth.js";
import type { RequestHook } from "../auth.js";
import { actorOf, visitorOf } from "../context.js";
import { schemas } from "../schemas.js";

export interface ShareLinkAuth {
  authenticate: RequestHook;
  authenticateIfPresent: RequestHook;
  authenticateService: RequestHook;
  /** The one client that may ask for an admission. */
  tenantsClientId: string;
}

/** A link as `components/schemas/ShareLink` of contracts/openapi.yaml. */
function toJson(link: ShareLinkView) {
  return {
    id: link.id,
    marketId: link.marketId,
    type: link.type,
    status: link.status,
    emails: link.emails,
    createdBy: link.createdBy,
    createdAt: link.createdAt.toISOString(),
    expiresAt: link.expiresAt?.toISOString() ?? null,
    revokedAt: link.revokedAt?.toISOString() ?? null,
  };
}

/**
 * The page of the web app that opens a link. Browsers do not send what follows the "#", so the token stays out of the
 * access logs of every proxy on the way.
 */
const sharePagePath = (token: string): string => `/share#${token}`;

interface OfMarket {
  Params: { id: string };
}

/**
 * Three audiences: members of the tenant make and revoke links, anyone may look one up, and the tenants service asks
 * whom one admits. A token of a link only ever comes in a body; in a path or a query it would be logged.
 */
export function registerShareLinkRoutes(app: FastifyInstance, useCases: ShareLinkUseCases, auth: ShareLinkAuth): void {
  const forMembers = { onRequest: auth.authenticate, preValidation: memberHook };

  app.post<OfMarket & { Body: { type: LinkType; emails?: string[]; expiresAt?: string } }>(
    "/v1/markets/:id/share-links",
    { schema: schemas.createShareLink, ...forMembers },
    async (request, reply) => {
      const marketId = request.params.id.toLowerCase();
      const { link, token } = await useCases.createShareLink.execute({ ...request.body, actor: actorOf(request), marketId });
      return reply
        .code(201)
        .header("location", `/v1/markets/${marketId}/share-links/${link.id}`)
        .send({ ...toJson(link), token, urlPath: sharePagePath(token) });
    },
  );

  app.get<OfMarket & { Querystring: { limit?: number; cursor?: string } }>(
    "/v1/markets/:id/share-links",
    { schema: schemas.listShareLinks, ...forMembers },
    async (request) => {
      const { limit, cursor } = request.query;
      const page = await useCases.listShareLinks.execute({ actor: actorOf(request), marketId: request.params.id.toLowerCase(), limit, cursor });
      return { items: page.items.map(toJson), nextCursor: page.nextCursor };
    },
  );

  app.delete<{ Params: { id: string; linkId: string } }>(
    "/v1/markets/:id/share-links/:linkId",
    { schema: schemas.revokeShareLink, ...forMembers },
    async (request, reply) => {
      const { id, linkId } = request.params;
      await useCases.revokeShareLink.execute({ actor: actorOf(request), marketId: id.toLowerCase(), linkId: linkId.toLowerCase() });
      return reply.code(204).send();
    },
  );

  app.post<{ Body: { token: string } }>(
    "/v1/shared-markets/lookup",
    { schema: schemas.lookupSharedMarket, onRequest: auth.authenticateIfPresent },
    async (request) => {
      const { linkType, market, organization, next } = await useCases.lookupSharedMarket.execute({ token: request.body.token, visitor: visitorOf(request) });
      return { linkType, market: { ...market, closeTime: market.closeTime.toISOString() }, organization, next };
    },
  );

  app.post<{ Body: AdmitShareLinkInput }>(
    "/v1/internal/share-links/admission",
    { schema: schemas.admitShareLink, onRequest: auth.authenticateService, preValidation: onlyClient(auth.tenantsClientId) },
    (request) => useCases.admitShareLink.execute(request.body),
  );
}
