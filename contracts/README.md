# Contracts of the markets service

The contracts are written first and the code follows them. Tests fail when the two differ.

| File | What it says |
|---|---|
| `openapi.yaml` | OpenAPI 3.1: every HTTP endpoint, the bearer JWT schemes for users and for services, `application/problem+json` errors and their codes, cursor pagination, the answers of opening a market (200, 202, 409, 502, 503), share links, and an example of every body |
| `asyncapi.yaml` | AsyncAPI 3.0: the five events the service publishes (MarketOpened, MarketClosed, MarketResolved, ShareLinkCreated, ShareLinkRevoked) and the three it consumes (TenantCreated, TenantSuspended and TenantReactivated of the tenants service) |
| `outgoing/trading-market-funding.openapi.yaml` | OpenAPI 3.1: the funding endpoint of trading that markets calls to open a market, with its idempotency rules and what markets does with each answer |
| `external/tenants-markets-admission.openapi.yaml` | OpenAPI 3.1: what the tenants service expects of `POST /v1/internal/share-links/admission`, which it calls |

The file in `external/` is a byte copy of `contracts/markets-admission.openapi.yaml` on `main` of the repository `tenants`
(SHA-256 `546b1b9c41dcf4eac2552930b9a84a29a39cffbabc2a4a1329d8ec7bfec1ed65`) and is never edited here. The tests send its
requests to the endpoint and check the answers against it, so this repository notices a difference on its own. To refresh it,
download the file again and replace the checksum:
`gh api -H "Accept: application/vnd.github.raw" repos/RSO-ekipa10/tenants/contents/contracts/markets-admission.openapi.yaml`.

## For the authors of consuming services

- **Where.** NATS JetStream, stream `MARKETS` (subjects `chance.markets.>`). One subject per event and tenant:
  `chance.markets.<Event>.<tenantId>`, for example `chance.markets.MarketOpened.<tenantId>`. Subscribe with a
  wildcard (`chance.markets.MarketOpened.*`) or to all of them (`chance.markets.>`).
- **Format.** CloudEvents 1.0 in structured JSON mode: the message body is the whole event (`specversion`, `id`,
  `source`, `type`, `subject`, `time`, `datacontenttype`, `data`) with the extension attributes `tenantid`,
  `correlationid` and `causationid`. The CloudEvents `subject` is `market/<marketId>`.
- **Types.** `si.chance.markets.MarketOpened.v1`, `si.chance.markets.MarketClosed.v1`,
  `si.chance.markets.MarketResolved.v1`, `si.chance.markets.ShareLinkCreated.v1`, `si.chance.markets.ShareLinkRevoked.v1`.
- **Delivery is at least once.** Deduplicate by the event `id` (a UUIDv7, also sent in the NATS header
  `Nats-Msg-Id`): store it in the same transaction as your change and skip a repeat.
- **Version guard.** The three events about a change of a market carry its `version` (1 at creation, +1 on every
  change). Update your copy of a market only when the event's version is greater than the one you hold; an older or
  repeated event then changes nothing.
- **Share links.** ShareLinkCreated and ShareLinkRevoked change no market and have no `version`. They are there for the
  audit log: acknowledge them if you only follow markets. The link's token and its e-mail addresses are in neither.
- **Outcomes.** `outcome` of MarketResolved is `YES`, `NO` or `INVALID`. A consumer has to handle all three; on
  `INVALID` no side has won.
- **Who closed a market.** `closedBy` of MarketClosed is the subject of the tenant admin, or `system:auto-close` when
  the service closed the market at its close time. Treat it as text, not as the id of a user.
- **Order.** Go by the `version`, not by the order of arrival. Events are published by the time of the change, taken from
  the clock of the replica that made it, so two quick changes of one market made by different replicas can arrive the
  wrong way round. There is no order between different markets or tenants either.
- **Tenant.** Take the tenant from `tenantid`, never from the payload alone.
- **Ignore unknown fields.** New fields are added as optional ones. A breaking change gets a new type
  (`...MarketOpened.v2`) and is published next to the old one for a while.
- **No personal data.** Events carry ids (`creatorId`, `closedBy`, `resolvedBy`, `actorId` are identity provider
  subjects). User names and e-mail addresses are never in them.
- **Retention.** The stream keeps messages 30 days by default (`STREAM_MAX_AGE_DAYS` of the service, 1 to 365), so
  a service that starts later still sees the events of that time and never older ones.

## What markets consumes

TenantCreated, TenantSuspended and TenantReactivated of the tenants service (stream `TENANTS`), through the durable
pull consumer `markets` (filters `chance.tenants.TenantCreated.*`, `chance.tenants.TenantSuspended.*` and
`chance.tenants.TenantReactivated.*`, explicit ack, deliver all):

- One transaction stores the event id in the inbox (one consumer name per kind of event), creates the tenant's
  schema if it is missing, applies every tenant migration and registers the tenant with `data.name`, which a share link
  shows. The message is acknowledged only after the commit.
- TenantSuspended and TenantReactivated set the tenant's status, each with a `data.statusVersion`. One
  transaction stores the event id, registers the tenant first if its TenantCreated has not been handled yet (a
  suspension that arrives first is kept, and the later TenantCreated only adds the name), and applies the
  status only when the version is above the one stored. An older or repeated event changes nothing. An event without
  a whole `statusVersion` of at least 1 is malformed.
- A repeat of the same event id commits nothing new and is acknowledged. A repeated TenantCreated still names a tenant
  that has no name yet.
- A transient failure (the store does not answer) is negatively acknowledged with a delay, so the event comes back.
- A malformed event or an unknown type is logged as a warning and acknowledged: a poison message never blocks the
  consumer.
- The tenant id comes from `tenantid` and must be a UUID; a `data.tenantId` that differs from it makes the event
  malformed.
- Until a tenant's TenantCreated is processed, its requests to markets answer `503` with `Retry-After` (code
  `tenant_not_ready`).
