# markets

The prediction markets of Chance. Inside one tenant (an organization), a tenant admin creates a draft market: a yes/no question with a close time, a starting price and a funding amount. Members of the tenant list the markets they may see and read one. Every market belongs to exactly one tenant, and the tenant always comes from the token. The data is kept in memory for now.

## API

Contract: [`contracts/openapi.yaml`](contracts/openapi.yaml) (OpenAPI 3.1). Every endpoint except the health probes needs a bearer token from the identity provider. Errors are RFC 9457 problem details (`application/problem+json`) with a stable `code`. Every API answer carries `Cache-Control: private, no-store` and `X-Correlation-Id`.

| Method and path | Who | What |
|---|---|---|
| `GET /v1/markets?status=&limit=&cursor=` | trader, tenant admin | List the tenant's markets, newest first, with a cursor. A trader sees open, closed and resolved ones only |
| `GET /v1/markets/{id}` | trader, tenant admin | One market; a draft or opening market is `404` for a trader |
| `POST /v1/markets` | tenant admin | Create a market in `draft` (`201` and `Location`) |
| `GET /health/startup`, `/health/ready`, `/health/live` | Kubernetes | Probes; readiness answers `503` as soon as the process gets SIGTERM, liveness only checks the process |

Token contract v2: the token names exactly one organization (the tenant). The tenant role is that organization's group, `/tenant-admin` or `/trader`, in `organization.<alias>.groups`. A token with both groups, another group or none has no tenant role, and a realm role `trader` or `tenant-admin` counts for nothing. `platform-admin` stays a realm role. A platform admin sees no tenant's data and gets `403` on every markets endpoint, as does a token without a tenant or without a tenant role. A market of another tenant answers `404`, exactly like one that does not exist. A trader who asks for `status=draft` or `status=opening` gets `403`.

A market has a `question` (10 to 200 characters), a `description` (up to 2000), a `closeTime` (later than now plus `MARKET_MIN_LEAD_MS`, at most 366 days ahead), a `startingPrice` (the YES price, 0.01 to 0.99, at most 2 decimals; NO starts at 1 minus it) and a `fundingAmount` (a positive integer in the same unit as payments' amount, between `MARKET_FUNDING_MIN` and `MARKET_FUNDING_MAX`). Its status is one of `draft`, `opening`, `open`, `closed` and `resolved`. Every change raises its `version` by one (DM-04).

Status codes worth knowing:

- `401` means the token is wrong (expired, bad signature, wrong issuer or audience, unknown key id, malformed).
- `503` with `Retry-After` means the request cannot be served right now and may be repeated: the identity provider's signing keys cannot be fetched (`identity_provider_unavailable`), or the caller's tenant is not registered in this service yet (`tenant_not_ready`).
- `400` also for an unknown field in a body and for a `cursor` this service did not issue.

## Configuration

Settings are read once at startup. A bad value stops the process and names every problem; the value itself is never printed. `APP_ENV=local` is the only mode that may leave out the settings marked required.

| Name | Default | Meaning |
|---|---|---|
| `APP_ENV` | `production` | `local` allows the local defaults. Any other value is a deployed environment. |
| `PORT` | `8080` | HTTP port, 1 to 65535. |
| `LOG_LEVEL` | `info` | One of `fatal`, `error`, `warn`, `info`, `debug`, `trace`, `silent`. |
| `AUTH_JWKS_URL` | required (local default) | Where the token signing keys are published. |
| `AUTH_ISSUER` | required (local default) | Expected `iss` of the tokens. |
| `AUTH_AUDIENCE` | required (local default) | Expected `aud` of the tokens. |
| `AUTH_ROLES_CLAIM` | `realm_access.roles` | Claim path of the realm roles. |
| `AUTH_TENANT_CLAIM` | `organization` | Claim of the tenant (the organization alias is the tenant id); the tenant role is read from `<claim>.<alias>.groups`. |
| `MARKET_FUNDING_MIN` | `100` | Smallest funding amount of a market, in credits (1 to 1000000, not above the maximum). |
| `MARKET_FUNDING_MAX` | `100000` | Largest funding amount (1 to 1000000). |
| `MARKET_MIN_LEAD_MS` | `300000` | How far ahead of now a new market's close time must lie (0 to one week). |
| `SHUTDOWN_DELAY_MS` | `5000` (`0` when `APP_ENV=local`) | After SIGTERM, readiness answers 503 and the process keeps serving for this long, then it closes. 0 to 15000. |

With `APP_ENV=local` the token settings default to a Keycloak on port 8081 (`AUTH_JWKS_URL`, `AUTH_ISSUER` and `AUTH_AUDIENCE` as in `src/config.ts`). Tokens are always verified.

## Shutdown

On SIGTERM (Kubernetes) or SIGINT (a terminal):

- readiness answers 503 at once, and the process keeps serving for `SHUTDOWN_DELAY_MS` so the load balancer can stop sending requests;
- the HTTP server then closes and the process exits.

The close itself may take another 10 seconds. Together with the delay that fits the chart's 30 second grace period.

## Run locally

Node.js 24 is required.

```bash
npm ci
npm run build
APP_ENV=local npm start
```

The data stays in memory and a tenant is registered the first time the service sees it, so any token with an organization claim works at once. Tokens are always verified: point `AUTH_JWKS_URL`, `AUTH_ISSUER` and `AUTH_AUDIENCE` at the identity provider or at a key set of your own.

## Tests

```bash
npm run lint
npm run typecheck
npm test
```

The use cases run against in-memory adapters and the web tests send real signed JWTs. The contract tests fail when a route is missing from `contracts/openapi.yaml` (or the other way round) and when a response does not match its documented schema. `npm test -- --coverage` writes the coverage report and enforces 80 %.

The chart is checked with `helm lint` and `kubeconform` on the dev values and on the prod values (the image repository and tag set, as the pipeline does).

## Layout

| Path | What |
|---|---|
| `src/domain` | The market and its rules, the tenant ids and schema names; no I/O |
| `src/usecases` | One class per use case, and the ports (interfaces) they need |
| `src/adapters` | In-memory versions for local runs and tests, the system clock and id generator, the holder of the settings that may change |
| `src/web` | Fastify routes, token checks, problem details |
| `src/main.ts` | Process entry: configuration, adapters, use cases, server, shutdown |
| `src/config.ts`, `src/shutdown.ts` | Startup settings and the shutdown order |
| `contracts` | The OpenAPI contract |
| `helm` | Chart: Deployment, Service, ConfigMap, smoke test |

The linter keeps dependencies pointing inward.

## Delivery

A pull request runs the shared pipeline: lint, type check, tests and the chart. A merge to `main` builds the image and does not deploy yet.

The chart installs a Deployment, a Service, a ConfigMap, a smoke test and expects the Secret `markets-env` for secret settings.

## What it needs

- **The identity provider**: the signing keys of the tokens.
- **The API gateway**, which routes the prefix `/v1/markets` (the health paths are not routed).

## Follow-ups

Still to come:

- Delivery of the chart into the cluster once the service is complete.
- The bounds of a market's funding amount (`MARKET_FUNDING_MIN`, `MARKET_FUNDING_MAX`) are not final.
- `AUTH_ISSUER` is empty in `helm/values-prod.yaml` and needs the identity provider's public address before a deploy.
