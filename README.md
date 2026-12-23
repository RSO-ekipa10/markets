# markets

The prediction markets of Chance. Inside one tenant (an organization), a tenant admin creates a draft market: a yes/no question with a close time, a starting price and a funding amount. The creator opens it (their credits fund it), and a tenant admin closes it and resolves it as YES or NO. Members of the tenant list the markets they may see and read one. Every market belongs to exactly one tenant, and the tenant always comes from the token. Opening calls trading, which takes the funding from the creator. Each opening, closing and resolution writes an event. The data is kept in PostgreSQL: one schema per tenant, so no query can reach another tenant's rows.

## API

Contract: [`contracts/openapi.yaml`](contracts/openapi.yaml) (OpenAPI 3.1). Every endpoint except the health probes needs a bearer token from the identity provider. Errors are RFC 9457 problem details (`application/problem+json`) with a stable `code`. Every API answer carries `Cache-Control: private, no-store` and `X-Correlation-Id`.

| Method and path | Who | What |
|---|---|---|
| `GET /v1/markets?status=&limit=&cursor=` | trader, tenant admin | List the tenant's markets, newest first, with a cursor. A trader sees open, closed and resolved ones only |
| `GET /v1/markets/{id}` | trader, tenant admin | One market; a draft or opening market is `404` for a trader |
| `POST /v1/markets` | tenant admin | Create a market in `draft` (`201` and `Location`) |
| `POST /v1/markets/{id}/open` | tenant admin, the creator | Fund and open a draft market: `200` when it is open, `202` while the funding outcome is unknown and the market stays `opening` |
| `POST /v1/markets/{id}/close` | tenant admin | Close an open market |
| `POST /v1/markets/{id}/resolve` | tenant admin | Resolve a closed market with `{"outcome": "YES"}` or `{"outcome": "NO"}` |
| `GET /health/startup`, `/health/ready`, `/health/live` | Kubernetes | Probes; the server listens first and the migrations run after, and startup and readiness answer `503` (`starting`) until they are done. Readiness also answers `503` while the database does not answer and as soon as the process gets SIGTERM, liveness only checks the process |

Token contract v2: the token names exactly one organization (the tenant). The tenant role is that organization's group, `/tenant-admin` or `/trader`, in `organization.<alias>.groups`. A token with both groups, another group or none has no tenant role, and a realm role `trader` or `tenant-admin` counts for nothing. `platform-admin` stays a realm role. A platform admin sees no tenant's data and gets `403` on every markets endpoint, as does a token without a tenant or without a tenant role. A market of another tenant answers `404`, exactly like one that does not exist. A trader who asks for `status=draft` or `status=opening` gets `403`.

A market has a `question` (10 to 200 characters), a `description` (up to 2000), a `closeTime` (later than now plus `MARKET_MIN_LEAD_MS`, at most 366 days ahead), a `startingPrice` (the YES price, 0.01 to 0.99, at most 2 decimals; NO starts at 1 minus it) and a `fundingAmount` (a positive integer in the same unit as payments' amount, between `MARKET_FUNDING_MIN` and `MARKET_FUNDING_MAX`). Its status is one of `draft`, `opening`, `open`, `closed` and `resolved`. Every change raises its `version` by one (DM-04). A request that the status does not allow answers `409` with the code `invalid_state`.

Status codes worth knowing:

- `401` means the token is wrong (expired, bad signature, wrong issuer or audience, unknown key id, malformed).
- `503` with `Retry-After` means the request cannot be served right now and may be repeated: the identity provider's signing keys cannot be fetched (`identity_provider_unavailable`), the caller's tenant is not registered in this service yet (`tenant_not_ready`), or, when opening a market, trading cannot be called and nothing was sent (`trading_unavailable`).
- `409` with `insufficient_credits` and `502` with `funding_rejected` answer an opening that was refused; the market is back in `draft` in both cases.
- `400` also for an unknown field in a body and for a `cursor` this service did not issue.

## Events

Contract: [`contracts/asyncapi.yaml`](contracts/asyncapi.yaml) (AsyncAPI 3.0), with notes for consumers in [`contracts/README.md`](contracts/README.md).

| Event | When |
|---|---|
| `MarketOpened` | The creator's funding was taken and the market is `open` |
| `MarketClosed` | A tenant admin closed the market |
| `MarketResolved` | A tenant admin resolved the market as YES or NO |

Events are CloudEvents 1.0 (type `si.chance.markets.<Name>.v1`, subject `chance.markets.<Name>.<tenantId>`) and carry the market's `version`. A change and its event are stored in one transaction (an outbox), so neither exists without the other. A relay publishes the stored events in the order they were written, at least once, to the JetStream stream `MARKETS` (subjects `chance.markets.>`, file storage, messages kept for `STREAM_MAX_AGE_DAYS`). The event id is the `Nats-Msg-Id`, so the broker drops a repeat within two minutes. The stream is created or brought to the configured max age at every connect, and a broker that is down only delays the events. Without `NATS_URL` (`APP_ENV=local`) the events are logged and not published.

The service also consumes `TenantCreated`, `TenantSuspended` and `TenantReactivated` of the tenants service: the first gives a tenant its schema, the other two freeze and release it (see below).

## Consuming tenant events

A durable pull consumer `markets` reads the stream `TENANTS` (subject filters `chance.tenants.TenantCreated.*`, `chance.tenants.TenantSuspended.*` and `chance.tenants.TenantReactivated.*`, explicit acknowledgements, every message from the first one on). It is declared again at each connect. The service starts and serves without it: a broker that is down or a stream that does not exist yet is logged and tried again every five seconds, and when `TENANTS` is deleted and created again while the service runs, the consumer is declared on the new stream.

Messages are handled one at a time. The inbox entry (the event id), the tenant's schema with every tenant migration and the registration of the tenant are written in one transaction, and the message is acknowledged after the commit. A redelivered event finds its id in the inbox and changes nothing. A message that is not JSON, not a CloudEvent 1.0, of another type or without a valid id or `tenantid`, or whose `data.tenantId` names another tenant, is logged and acknowledged, so it cannot block the ones behind it. When the transaction fails, nothing is written and the broker delivers the event again after a pause. The tenant comes from the `tenantid` attribute, in lower case, and no other field of the event is read.

TenantSuspended and TenantReactivated set the tenant's `status` (`active` or `suspended`) in the registry, together with the event's `statusVersion` (`status_version`). An event applies only when its version is above the stored one, so a late or repeated event changes nothing; it is still noted in the inbox, under the consumer name `tenant-status`. A suspension that arrives before `TenantCreated` has been handled registers the tenant first, schema included, and applies the status; `TenantCreated` finds the tenant registered later and leaves its status alone. A status event without a whole `data.statusVersion` above 0 is malformed and skipped.

Inbox entries are deleted by the outbox relay once they are older than `STREAM_MAX_AGE_DAYS` plus a day, by which time the broker no longer holds the event.

The migrator and the consumer take the same advisory lock, so a start that migrates every registered schema and a tenant that arrives meanwhile never interleave. A tenant whose schema exists already only gets the files it lacks. The first time a process serves a tenant it checks that tenant's schema against the files under the same lock and applies what is missing, so a schema that an older instance provisioned during a rollout is brought up to date by the new one; later requests skip the check. Files are applied in the order of their numbers, so `1000_x.sql` follows `999_x.sql`.
## Suspended organizations

The platform admin can suspend an organization. The tenants service publishes `TenantSuspended` and `TenantReactivated`, and the service keeps each tenant's status in the tenant registry (see "Consuming tenant events"). While a tenant is suspended, creating, opening, closing and resolving one of its markets answer `403` with the code `tenant_suspended` (`urn:chance:problem:tenant-suspended`), and nothing is written. Listing and reading markets work as before, so members can still see them. The status is read at each request, so a suspension holds from the next request on, and a reactivation lifts it the same way.

An opening that was already under way when the tenant was suspended is not undone: the funding call has been or may have been made, so the market is settled (open, or back in draft) by the request in flight or by the retry worker.

Run this version of the service before the first suspension. When the consumer's filter changes, it keeps how far it has read, so a `TenantSuspended` that was published while an older version was running can be skipped.

## Opening a market (saga, DM-19)

Opening needs credits from the creator, which another service holds, so it is a saga with a state that survives a crash:

1. **Begin.** In one transaction the market goes from `draft` to `opening` and a pending row is written. Of two concurrent requests one wins; a market that is already `opening` answers `202` without a new call.
2. **Fund.** One call to trading's internal endpoint (`POST /v1/internal/market-funding`, [`contracts/outgoing/trading-market-funding.openapi.yaml`](contracts/outgoing/trading-market-funding.openapi.yaml)) asks for `fundingAmount` credits of the creator, with `Idempotency-Key: <marketId>` and a bearer token of the client `markets`, fetched by the client-credentials grant and kept until shortly before it expires. Each attempt has a timeout, a failed attempt is repeated with growing waits and jitter, and a run of failures opens a circuit that sends nothing for a while. Only a local run without `TRADING_URL` uses a fake instead, which answers by `FAKE_FUNDING_MODE`.
3. **Settle.** Funded: in one transaction the market becomes `open`, `MarketOpened` is written and the pending row goes. Insufficient credits, a refused request or a call that was never sent: the market goes back to `draft` and the row goes.

When the outcome of the call is unknown (a timeout, a network error, a server error) the market stays `opening`, the row is rescheduled and the answer is `202`. A retry worker takes due rows and repeats the same call with the same key, waiting 2 s, 4 s, 8 s and so on up to 5 minutes, and never gives up: the key makes a repeat safe. A request leases its row for 60 seconds and makes the first call itself; if it dies, the worker takes the row when the lease ends. A start whose funding settings allow a call longer than the lease, less a margin of 5 seconds, is refused. After a call whose answer was lost, "nothing was sent" and the answers of the authentication layer prove nothing, so a retry keeps the market `opening` in those cases.

## Configuration

Settings are read once at startup, except the four marked **runtime**, which can also change later (see "Runtime configuration"). A bad value stops the process and names every problem; the value itself is never printed. `APP_ENV=local` is the only mode that may leave out the settings marked required.

| Name | Default | Meaning |
|---|---|---|
| `APP_ENV` | `production` | `local` allows the local defaults. Any other value is a deployed environment. |
| `PORT` | `8080` | HTTP port, 1 to 65535. |
| `RUNTIME_CONFIG_FILE` | none | The file with the runtime settings. Without it nothing is watched. The chart sets it to `/etc/markets/runtime/runtime.env` and refuses it in `env`. |
| `RUNTIME_CONFIG_POLL_MS` | `10000` | How often that file is read again, 1000 to 3600000. |
| `LOG_LEVEL` | `info` | **runtime.** One of `fatal`, `error`, `warn`, `info`, `debug`, `trace`, `silent`. |
| `AUTH_JWKS_URL` | required (local default) | Where the token signing keys are published. |
| `AUTH_ISSUER` | required (local default) | Expected `iss` of the tokens. |
| `AUTH_AUDIENCE` | required (local default) | Expected `aud` of the tokens. |
| `AUTH_ROLES_CLAIM` | `realm_access.roles` | Claim path of the realm roles. |
| `AUTH_TENANT_CLAIM` | `organization` | Claim of the tenant (the organization alias is the tenant id); the tenant role is read from `<claim>.<alias>.groups`. |
| `MARKET_FUNDING_MIN` | `100` | **runtime.** Smallest funding amount of a market, in credits (1 to 1000000, not above the maximum). |
| `MARKET_FUNDING_MAX` | `100000` | **runtime.** Largest funding amount (1 to 1000000). |
| `MARKET_MIN_LEAD_MS` | `300000` | **runtime.** How far ahead of now a new market's close time must lie (0 to one week). |
| `DATABASE_URL` | required (local: none) | PostgreSQL connection string with its login, `postgres://` or `postgresql://`. It comes from the Secret and never from `env`; it is not printed. Only `APP_ENV=local` may leave it out, and the data then stays in memory. |
| `DATABASE_POOL_MAX` | `5` | Most connections the service opens to the database, 1 to 50. |
| `NATS_URL` | required (local: none) | The NATS server, `nats://` or `tls://`, for example `nats://nats:4222`. Only `APP_ENV=local` may leave it out, and then only without `DATABASE_URL`: with a database, no tenant is registered without the `TenantCreated` events from the broker, so it is required. Without it the events are only logged. |
| `OUTBOX_POLL_MS` | `300` | How often the relay looks for unpublished events, 50 to 60000. |
| `STREAM_MAX_AGE_DAYS` | `30` | How long the stream `MARKETS` keeps events, 1 to 365 days. The outbox keeps published rows as long and the inbox a day longer. |
| `OPENING_RETRY_INTERVAL_MS` | `5000` | How often the retry worker looks for due openings, 100 to 600000. |
| `TRADING_URL` | required | Base URL of trading's internal API, for example `http://trading:8081`. The chart renders it from `trading.host` and `trading.port` and refuses it in `env`. Without it a local run uses the fake funding client. |
| `KEYCLOAK_URL` | required with trading | Base URL of the identity provider, for the token sent to trading. |
| `KEYCLOAK_REALM` | required with trading | The realm of the token endpoint. |
| `MARKETS_CLIENT_ID` | `markets` | The client that asks for the token. |
| `MARKETS_CLIENT_SECRET` | required with trading | The secret of that client. It comes from the Secret and never from `env`; it is not printed. |
| `FUNDING_TIMEOUT_MS` | `3000` | Longest wait for one attempt, token request included, 100 to 60000. |
| `FUNDING_RETRIES` | `2` | Repeats of a failed attempt, 0 to 10, with waits that grow up to 2 seconds. |
| `FUNDING_CIRCUIT_FAILURES` | `5` | Failed calls in a row that open the circuit, 1 to 100. |
| `FUNDING_CIRCUIT_HALF_OPEN_MS` | `10000` | How long the open circuit sends nothing before one call is let through, 1000 to 600000. |
| `FAKE_FUNDING_MODE` | `funded` | `APP_ENV=local` only: how the fake funding answers, `funded`, `insufficient` or `unknown`. The chart refuses it. |
| `SHUTDOWN_DELAY_MS` | `5000` (`0` when `APP_ENV=local`) | After SIGTERM, readiness answers 503 and the process keeps serving for this long, then it closes. 0 to 15000. |

With `APP_ENV=local` the token settings default to a Keycloak on port 8081 (`AUTH_JWKS_URL`, `AUTH_ISSUER` and `AUTH_AUDIENCE` as in `src/config.ts`). Tokens are always verified. A local run may leave out `TRADING_URL`; once it is set, `KEYCLOAK_URL`, `KEYCLOAK_REALM` and `MARKETS_CLIENT_SECRET` are needed as well. A deployed run needs all of them.

### Runtime configuration

Four keys change without a restart: `LOG_LEVEL`, `MARKET_FUNDING_MIN`, `MARKET_FUNDING_MAX` and `MARKET_MIN_LEAD_MS`. Their value comes from the defaults, then the file `RUNTIME_CONFIG_FILE`, then the environment, and the last one that sets a key wins (ADR-037). The file has `KEY=value` lines; blank lines and lines that start with `#` are skipped. It is read before the server listens and then every `RUNTIME_CONFIG_POLL_MS`, and applied when its content has changed. New market rules hold from the next request on; existing markets keep what they were created with.

- A key that is missing from the file has its startup value, so deleting a line undoes it.
- A bad or empty value is logged as a warning and the value in force stays. The same goes for both funding bounds when the minimum would be above the maximum.
- A key that the environment sets keeps that value, and the file's is logged and ignored.
- Any other line is logged and ignored.
- A file that cannot be read changes nothing and is logged once.

The chart writes its `runtime` values into the ConfigMap `markets-runtime` and mounts it as a directory. It is not part of the checksum that restarts the Pods, and the chart refuses the four keys in `env`, where they would switch the file off.

#### Changing a runtime key in the cluster

The usual way is a release, from an up-to-date `main`, because Helm also applies whatever else differs in the chart:

```bash
helm upgrade markets ./helm -n prod --reuse-values --set-string runtime.MARKET_FUNDING_MAX=50000
```

The same command with `--dry-run=server` shows first what would change. The Pods are not restarted: the kubelet updates the mounted file within about a minute, and the service applies it at its next read. The log line "Applied the runtime configuration" confirms it, unless the new `LOG_LEVEL` hides `info`.

Editing the ConfigMap by hand (`kubectl -n prod edit configmap markets-runtime`) is for an incident only. Either way the next deploy from the pipeline renders the values in Git again, so a change that should last goes into `helm/values-prod.yaml` through a pull request.

## Shutdown

On SIGTERM (Kubernetes) or SIGINT (a terminal):

- readiness answers 503 at once, and the process keeps serving for `SHUTDOWN_DELAY_MS` so the load balancer can stop sending requests;
- the HTTP server then closes, so requests in flight finish;
- the tenant events consumer finishes the message in hand and closes its connection;
- the opening-retry worker and the outbox relay stop after the row or batch in progress;
- the runtime file is no longer read;
- the publisher's NATS connection drains and closes;
- the database connections close;
- the process exits.

The close itself may take another 10 seconds. Together with the delay that fits the chart's 30 second grace period.

## Run locally

Node.js 24 is required.

```bash
npm ci
npm run build
APP_ENV=local npm start
```

Without `DATABASE_URL` (and so without `NATS_URL`) the data stays in memory and a tenant is registered the first time the service sees it, so a token with an organization claim and a role group works at once. Without `TRADING_URL` funding is answered by a fake: set `FAKE_FUNDING_MODE=insufficient` or `unknown` to see a refused or an undecided opening. To call a real trading service set `TRADING_URL`, `KEYCLOAK_URL`, `KEYCLOAK_REALM` and `MARKETS_CLIENT_SECRET`. Tokens are always verified: point `AUTH_JWKS_URL`, `AUTH_ISSUER` and `AUTH_AUDIENCE` at the identity provider or at a key set of your own.

`compose.yaml` starts PostgreSQL 18 and NATS with JetStream on `127.0.0.1` (`docker compose up -d`; its header has the command that starts the service against them). With `DATABASE_URL` set, a tenant's schema exists only after its `TenantCreated` event has arrived, so a fresh database answers `503 tenant_not_ready` until the tenants service has published one to the same NATS.

## Tests

```bash
npm run lint
npm run typecheck
npm test
npm run test:integration
```

The use cases run against in-memory adapters and the web tests send real signed JWTs. The contract tests fail when a route is missing from `contracts/openapi.yaml` (or the other way round) and when a response does not match its documented schema; the events the use cases write are checked against `contracts/asyncapi.yaml` too, and the funding request is checked against `contracts/outgoing/trading-market-funding.openapi.yaml`. The trading client and its token provider are tested without a network: `fetch` is replaced and the waits run on fake timers. `npm test -- --coverage` writes the coverage report and enforces 80 %.

`npm run test:integration` needs a running Docker daemon. It starts PostgreSQL 18 and NATS 2.15 through Testcontainers. The PostgreSQL tests cover the migrations per tenant schema, the store, the outbox, the inbox, the claiming of pending openings under concurrency and the database constraints. The NATS tests cover the stream `MARKETS` (created, updated to a new max age, duplicates dropped by message id, publishing again after a lost connection) and the consumer (provisioning, redelivery after a failure, poison messages, and a `TENANTS` stream that is deleted and created again). The adapters of PostgreSQL and NATS are left out of the coverage figure for that reason.

The chart is checked with `helm lint` and `kubeconform` on the dev values and on the prod values (the image repository and tag set, as the pipeline does), also with `--set networkPolicy.enabled=true`.

## Layout

| Path | What |
|---|---|
| `src/domain` | The market and its rules, the tenant ids and schema names; no I/O |
| `src/usecases` | One class per use case, and the ports (interfaces) they need |
| `src/adapters` | In-memory versions for local runs and tests (store, event publisher, fake funding), the PostgreSQL store and migrator, the NATS publisher and the tenant events consumer, the trading client and its token provider, the outbox relay, the opening-retry worker, the system clock and id generator, the holder of the settings that may change and the runtime-file watcher |
| `src/web` | Fastify routes, token checks, problem details |
| `src/main.ts` | Process entry: configuration, adapters, use cases, server, shutdown |
| `src/config.ts`, `src/shutdown.ts` | Startup settings and the shutdown order |
| `migrations/shared`, `migrations/tenant` | The SQL files: the schema `shared` once, and the tables of a tenant schema |
| `contracts` | The OpenAPI and AsyncAPI contracts, and what markets expects of trading |
| `helm` | Chart: Deployment, Service, ConfigMap, a watched runtime ConfigMap, smoke test |

The linter keeps dependencies pointing inward.

## Delivery

A pull request runs the shared pipeline: lint, type check, tests and the chart. A merge to `main` builds the image and does not deploy yet. The image holds `dist/`, the production dependencies and the whole `migrations` tree.

The chart installs a Deployment, a Service, a ConfigMap, the runtime ConfigMap and a smoke test, and expects the Secret `markets-env` for secret settings (`DATABASE_URL` and `MARKETS_CLIENT_SECRET`).

With `networkPolicy.enabled` it also installs a NetworkPolicy, which is off by default. The HTTP port then admits only the API gateway and the smoke test of this release, and the Pods reach only PostgreSQL, NATS, the identity provider, trading's internal port and DNS.

## What it needs

- **PostgreSQL 18**: the schema `shared` (tenant registry, outbox, inbox, pending openings) and a schema `tenant_<32 hex digits>` per tenant with the table `markets`. At startup the service applies the files of `migrations` under an advisory lock, each schema recording its files and their checksums in `schema_migrations`, and it refuses to start when a file that was applied has changed: a change goes into a new file. A database that is not ready yet is retried for up to two minutes, while the probes answer `503`; the chart's startup probe allows 150 seconds.
- **NATS with JetStream**: the stream `MARKETS` is created by the service itself. A broker that is not reachable at startup is retried at every publish.
- **The tenants service**: its `TenantCreated`, `TenantSuspended` and `TenantReactivated` events on the stream `TENANTS`. A tenant has no schema here, and every request of it answers `503 tenant_not_ready`, until its event has been handled.
- **The identity provider**: the signing keys of the tokens, and the client `markets` (a service account) whose client-credentials token goes to trading.
- **Trading**: `POST /v1/internal/market-funding` on its internal port, as the outgoing contract describes.
- **The API gateway**, which routes the prefix `/v1/markets` (the health paths are not routed).

## Follow-ups

Still to come:

- Delivery of the chart into the cluster.
- Chart: before `networkPolicy.enabled` is switched on, check its labels against the Pods in the cluster, which also needs a policy engine; a label that matches nothing blocks the service.
- Older `TenantCreated` events: the stream `TENANTS` keeps its events for 30 days by default, so a tenant created earlier has no schema here until its event is published again.
- The Keycloak client `markets` with its service account, and its secret in `markets-env`.
- Trading's funding endpoint, which the outgoing contract describes; until it answers, an opening in a cluster stays `opening` or goes back to `draft`.
- The bounds of a market's funding amount (`MARKET_FUNDING_MIN`, `MARKET_FUNDING_MAX`) are not final.
- `AUTH_ISSUER` is empty in `helm/values-prod.yaml` and needs the identity provider's public address before a deploy.
