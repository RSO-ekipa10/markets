# markets

The prediction markets of Chance. Inside one tenant (an organization), a tenant admin creates a draft market: a yes/no question with a close time, a starting price and a funding amount. The creator opens it (their credits fund it), it is closed by a tenant admin or by the service when its close time has passed, and a tenant admin resolves it as YES or NO, or as INVALID when the question cannot be answered. Members of the tenant list the markets they may see and read one. Where the market's sharing policy lets them, they also make links that show it to other members, to named people or to everyone. Every market belongs to exactly one tenant, and the tenant always comes from the token. Opening calls trading, which takes the funding from the creator. Each opening, closing and resolution, and each link made or revoked, writes an event. The data is kept in PostgreSQL: the markets in one schema per tenant, so no query can reach another tenant's rows, and the share links in one table for all, because a link has to be found before its tenant is known.

## API

Contract: [`contracts/openapi.yaml`](contracts/openapi.yaml) (OpenAPI 3.1). Every endpoint needs a bearer token from the identity provider, except the health probes and the lookup of a share link, where it is optional. Errors are RFC 9457 problem details (`application/problem+json`) with a stable `code`. Every API answer carries `Cache-Control: private, no-store` and `X-Correlation-Id`.

| Method and path | Who | What |
|---|---|---|
| `GET /v1/markets?status=&limit=&cursor=` | trader, tenant admin | List the tenant's markets, newest first, with a cursor. A trader sees open, closed and resolved ones only |
| `GET /v1/markets/{id}` | trader, tenant admin | One market; a draft or opening market is `404` for a trader |
| `POST /v1/markets` | tenant admin | Create a market in `draft` (`201` and `Location`) |
| `POST /v1/markets/{id}/open` | tenant admin, the creator | Fund and open a draft market: `200` when it is open, `202` while the funding outcome is unknown and the market stays `opening`, `400` once its close time has passed |
| `POST /v1/markets/{id}/close` | tenant admin | Close an open market (the service does so itself at its close time) |
| `POST /v1/markets/{id}/resolve` | tenant admin | Resolve a closed market with `{"outcome": "YES"}`, `{"outcome": "NO"}` or `{"outcome": "INVALID"}` |
| `POST /v1/markets/{id}/share-links` | trader, tenant admin, as the market's policy says | Make a share link; `201` shows its token, this once. `409` (`too_many_share_links`) when the caller has 20 active links to the market already, `429` (`share_link_limit_reached`) when the caller has made 50 in the last 24 hours, to all markets together |
| `GET /v1/markets/{id}/share-links?limit=&cursor=` | trader, tenant admin | The market's links, newest first, without their tokens. A trader sees the own ones only |
| `DELETE /v1/markets/{id}/share-links/{linkId}` | tenant admin, the trader who made it | Revoke a link (`204`, also when it is revoked already) |
| `POST /v1/shared-markets/lookup` | anyone with a link, signed in or not | The market behind a link's token and what the caller can do next |
| `POST /v1/internal/share-links/admission` | the tenants service | Whether a link lets a person join its organization. Not routed by the gateway |
| `GET /health/startup`, `/health/ready`, `/health/live` | Kubernetes | Probes; the server listens first and the migrations run after, and startup and readiness answer `503` (`starting`) until they are done. Readiness also answers `503` until the first attempt to read the tenant events has ended, while the database does not answer, while the broker refuses the consumer of tenant events of a version that has not read yet, and as soon as the process gets SIGTERM, liveness only checks the process |

Token contract v2: the token names exactly one organization (the tenant). The tenant role is that organization's group, `/tenant-admin` or `/trader`, in `organization.<alias>.groups`. A token with both groups, another group or none has no tenant role, and a realm role `trader` or `tenant-admin` counts for nothing. `platform-admin` stays a realm role. A platform admin sees no tenant's data and gets `403` on every markets endpoint, as does a token without a tenant or without a tenant role. A market of another tenant answers `404`, exactly like one that does not exist. A trader who asks for `status=draft` or `status=opening` gets `403`.

A market has a `question` (10 to 200 characters), a `description` (up to 2000), a `closeTime` (later than now plus `MARKET_MIN_LEAD_MS`, at most 366 days ahead), a `startingPrice` (the YES price, 0.01 to 0.99, at most 2 decimals; NO starts at 1 minus it) and a `fundingAmount` (a positive integer in the same unit as payments' amount, between `MARKET_FUNDING_MIN` and `MARKET_FUNDING_MAX`). Its status is one of `draft`, `opening`, `open`, `closed` and `resolved`. Every change raises its `version` by one. A request that the status does not allow answers `409` with the code `invalid_state`. A market resolved as `INVALID` is `resolved` like any other and stays so; trading refunds its stakes on the event.

Status codes worth knowing:

- `401` means the token is wrong (expired, bad signature, wrong issuer or audience, unknown key id, malformed).
- `503` with `Retry-After` means the request cannot be served right now and may be repeated, except that creating a market or a share link needs a look first after `database_unavailable` (see below): the identity provider's signing keys cannot be fetched (`identity_provider_unavailable`), the caller's tenant is not registered in this service yet (`tenant_not_ready`), when opening a market, trading cannot be called and nothing was sent (`trading_unavailable`), or the database is down, starting, has no free connection or rolled the request back after a deadlock (`database_unavailable`).
- `database_unavailable` comes after 3 seconds without a connection, or after 5 seconds of one statement, waits for a lock included. PostgreSQL ends such a statement itself; when it says nothing at all (it hangs, or the network is gone), the service gives up a second later and closes the connection.
- After `database_unavailable` a change may have been made all the same, when only the answer of the commit was lost. List the markets or the links before creating again: a market created twice is two drafts, and a share link created twice is two links. An opening is safe to repeat, because the retry worker finishes it and every funding call for a market carries the same idempotency key.
- `429` with `Retry-After` means that as many were made in the last 24 hours as `MARKETS_PER_DAY_MAX` (`market_limit_reached`, for each organization) or `SHARE_LINKS_PER_DAY_MAX` (`share_link_limit_reached`, for each person, over all organizations) allows. All organizations share the disk and the event stream, so what one user can add to them is bounded. Whatever became of a market or a link, it counts, so closing or revoking makes no room. The count is taken in the transaction of the change, under a lock for that organization or person, so it also holds for requests at the same time in two Pods.
- `409` with `insufficient_credits` and `502` with `funding_rejected` answer an opening that was refused; the market is back in `draft` in both cases.
- `400` also for an unknown field in a body and for a `cursor` this service did not issue.

### Sharing a market

A market is created with a sharing policy that never changes afterwards: `sharing.whoMayShare` (`none`, `admins` or `members`) and `sharing.linkTypes`, the types of link it may have. Without a choice, members may share it with members. Links are made for a market that is `open`, `closed` or `resolved`.

| Type | Who sees the market | Whom it lets join the organization |
|---|---|---|
| `members` | Its members, signed in with that organization | Nobody |
| `profiles` | The people whose verified e-mail address is on the link's list (1 to 50 addresses) | The same people |
| `everyone` | Anyone who has the link | Anyone who has the link |

The token is 32 random bytes. The answer that makes the link shows it once, with `urlPath`, the path of the web app's page that opens it (`/share#<token>`; a browser does not send the part after `#`). The database keeps the token's SHA-256 only, so a lost link is replaced by a new one. A token never travels in a path or a query, and neither it nor a link's e-mail addresses go into a log or an event. A link may have an `expiresAt`, and it stops working at once when it is revoked.

A link that ended, by its expiry or by being revoked, stays in the list for 30 days, so that people see what became of it. Then the outbox relay deletes it, and the e-mail addresses with it. A link without an expiry stays until somebody revokes it.

The lookup shows the question, the status, the close time and the organization's name, never more than a trader of the organization sees, with `next`: `sign_in`, `join`, `trade` or nothing. Someone who has signed in gets nothing there when they are a member and the market is not open, and always while the organization is suspended. A token of a link that never was, has expired or was revoked gets the same `404`. A link that is not meant for the caller answers `403` with the code `share_link_not_permitted` and says what would help, and nothing about the market. A bearer token that is sent along has to be valid.

Joining is the tenants service's business. It asks the internal endpoint with a token of its client `tenants-markets`, together with the person's e-mail claims, and gets `join`, `members_only` or `denied`. A token of any other client, or of a person, does not open that endpoint.

### Two locks between organizations

The markets of an organization are in a schema of their own. The share links of all organizations are in one table, `shared.share_links`, so a query that forgets its organization would reach everybody's. Two things have to fail before that happens:

1. The queries name the organization, which comes from the checked token, or the hash of a link's token.
2. PostgreSQL checks it again with row-level security (`migrations/shared/005_share_link_policies.sql`, `008_share_links_of_a_person.sql`). Every statement on the table says what it is about: the links of one organization, the one link of a token (to read only), the links that ended before a moment (for the cleanup), or the links one person made (to read only, for the daily limit). Without that it finds nothing and may write nothing. It holds until the end of the transaction, so a pooled connection takes none of it along.

Opening a link costs no more round trips than without the second lock, as the scope and the query are one statement. Making or revoking one costs one more.

The policies hold the owner of the table too, but never a superuser or a role with `BYPASSRLS`, so the service's role must be neither. If they do not hold it, the service logs one warning at start and goes on; with the `compose.yaml` here it does.

- A later migration that changes rows of this table has to name the organization too, with `set_config('app.tenant_id', '<id>', true)` in its transaction, or it changes none.
- A dump needs a superuser. `pg_dump` as the service's role stops with an error, so it never leaves the links out quietly.
- An instance from before migration 005 names nothing. While one still runs during a rollout, or after a rollback to it, share links do not work there: opening or revoking one answers `404` and changes nothing, and making one answers `500`. Everything else works, and no link is lost.

## Events

Contract: [`contracts/asyncapi.yaml`](contracts/asyncapi.yaml) (AsyncAPI 3.0), with notes for consumers in [`contracts/README.md`](contracts/README.md).

| Event | When |
|---|---|
| `MarketOpened` | The creator's funding was taken and the market is `open` |
| `MarketClosed` | A tenant admin closed the market, or its close time passed (`closedBy` is then `system:auto-close`) |
| `MarketResolved` | A tenant admin resolved the market as YES, NO or INVALID |
| `ShareLinkCreated` | A member made a share link; the event has its id, type and expiry |
| `ShareLinkRevoked` | A share link was revoked |

Events are CloudEvents 1.0 (type `si.chance.markets.<Name>.v1`, subject `chance.markets.<Name>.<tenantId>`). The three about the market itself carry its `version`; a share link changes no market, so its events have none. A change and its event are stored in one transaction (an outbox), so neither exists without the other. A relay publishes the stored events, oldest first by the clock of the Pod that made the change, at least once, to the JetStream stream `MARKETS` (subjects `chance.markets.>`, file storage, messages kept for `STREAM_MAX_AGE_DAYS`). The event id is the `Nats-Msg-Id`, so the broker drops a repeat within two minutes. The stream is created or brought to the configured max age at every connect, and a broker that is down only delays the events. Without `NATS_URL` (`APP_ENV=local`) the events are logged and not published.

The service also consumes `TenantCreated`, `TenantSuspended` and `TenantReactivated` of the tenants service: the first gives a tenant its schema, the other two freeze and release it (see below).

## Consuming tenant events

A durable pull consumer `markets` reads the stream `TENANTS` (subject filters `chance.tenants.TenantCreated.*`, `chance.tenants.TenantSuspended.*` and `chance.tenants.TenantReactivated.*`, explicit acknowledgements, every message from the first one on). It is declared again at each connect. The service starts and serves without it: a broker that is down or a stream that does not exist yet is logged and tried again every five seconds, and when `TENANTS` is deleted and created again while the service runs, the consumer is declared on the new stream. A consumer that vanished is declared again too; it reads the stream from its first message once more, and the inbox turns away what was handled before. A broker that answers and refuses the consumer is different: such a version would serve and never learn of a tenant, so it does not get ready, and a rollout stops at it. For the same reason a service gets ready only after its first attempt has ended, which takes 3 seconds at most when the broker does not answer a connection. Once the consumer has read, a later refusal is only logged.

Messages are handled one at a time. The inbox entry (the event id), the tenant's schema with every tenant migration and the registration of the tenant are written in one transaction, and the message is acknowledged after the commit. A redelivered event finds its id in the inbox and changes nothing, except that a `TenantCreated` still names a tenant that has no name. A message that is not JSON, not a CloudEvent 1.0, of another type or without a valid id or `tenantid`, or whose `data.tenantId` names another tenant, is logged and acknowledged, so it cannot block the ones behind it. When the transaction fails, nothing is written and the broker delivers the event again after a pause. The tenant comes from the `tenantid` attribute, in lower case. `data.name` is kept as the organization's display name, which a share link shows; an event without a usable name registers the tenant all the same, and its links then show no name.

TenantSuspended and TenantReactivated set the tenant's `status` (`active` or `suspended`) in the registry, together with the event's `statusVersion` (`status_version`). An event applies only when its version is above the stored one, so a late or repeated event changes nothing; it is still noted in the inbox, under the consumer name `tenant-status`. A suspension that arrives before `TenantCreated` has been handled registers the tenant first, schema included, and applies the status; `TenantCreated` finds the tenant registered later, adds its name and leaves its status alone. A status event without a whole `data.statusVersion` above 0 is malformed and skipped.

Inbox entries are deleted by the outbox relay once they are older than `STREAM_MAX_AGE_DAYS` plus a day, by which time the broker no longer holds the event.

The migrator and the consumer take the same advisory lock, so a start that migrates every registered schema and a tenant that arrives meanwhile never interleave. A tenant whose schema exists already only gets the files it lacks. A registered tenant whose schema is gone, or has lost its list of applied files, is not given a new one at the start and at use, which would hide the loss behind an empty list of markets. It is logged as lost, its requests answer `503 tenant_not_ready`, its pending openings wait and the other tenants go on; once the schema is restored, so does this one, without a restart. Only a `TenantCreated` event with a new event id still makes an empty schema for it, so do not publish one again before the restore. The first time a process serves a tenant it checks that tenant's schema against the files under the same lock and applies what is missing, so a schema that an older instance provisioned during a rollout is brought up to date by the new one; later requests skip the check. Files are applied in the order of their numbers, so `1000_x.sql` follows `999_x.sql`.

## Suspended organizations

The platform admin can suspend an organization. The tenants service publishes `TenantSuspended` and `TenantReactivated`, and the service keeps each tenant's status in the tenant registry (see "Consuming tenant events"). While a tenant is suspended, creating, opening, closing, resolving and sharing one of its markets answer `403` with the code `tenant_suspended` (`urn:chance:problem:tenant-suspended`), and nothing is written. The automatic close leaves its markets open too, and closes those that are past their close time after the reactivation. Listing and reading markets work as before, so members can still see them. Share links can still be listed and revoked, and those that exist go on showing their market, but offer neither joining nor trading: the tenants service and trading refuse both for a suspended organization. The status is read at each request, so a suspension holds from the next request on, and a reactivation lifts it the same way.

An opening that was already under way when the tenant was suspended is not undone: the funding call has been or may have been made, so the market is settled (open, or back in draft) by the request in flight or by the retry worker.

Run this version of the service before the first suspension. When the consumer's filter changes, it keeps how far it has read, so a `TenantSuspended` that was published while an older version was running can be skipped.

## Closing markets automatically

An open market whose `closeTime` has passed is closed by the service: the same change and the same `MarketClosed` event as the admin's close, with `closedBy` set to `system:auto-close`. Every instance runs a worker that does this at start and then every `AUTO_CLOSE_INTERVAL_MS`, so a market shows `open` for up to about that long after its close time.

A run reads the tenant registry and asks each tenant's schema whether anything is due, one lookup in a partial index of the open markets. There is no separate list of deadlines that could disagree with the markets. A due market is claimed with `FOR UPDATE SKIP LOCKED` and closed in a transaction of its own, so instances that run at once take different markets, none is closed twice, and a crash leaves each market either closed with its event or still open. Times are those of the service's clock, not the database's.

A market that fails to close is logged, stays open and is tried again at the next run, and so is a tenant whose markets cannot be read; the others go on. A run takes at most 50 markets of a tenant. When a tenant used all of them, the next run follows at once, but not after a failure. The markets of a suspended tenant wait for its reactivation.

The kill switch `AUTO_CLOSE_ENABLED=false` closes nothing. It and the interval are runtime settings (see "Runtime configuration"); a change of the interval is noticed within 5 seconds.

## Opening a market

Opening needs credits from the creator, which another service holds, so it is a saga with a state that survives a crash:

1. **Begin.** In one transaction the market goes from `draft` to `opening` and a pending row is written. Of two concurrent requests one wins; a market that is already `opening` answers `202` without a new call.
2. **Fund.** One call to trading's internal endpoint (`POST /v1/internal/market-funding`, [`contracts/outgoing/trading-market-funding.openapi.yaml`](contracts/outgoing/trading-market-funding.openapi.yaml)) asks for `fundingAmount` credits of the creator, with `Idempotency-Key: <marketId>` and a bearer token of the client `markets`, fetched by the client-credentials grant and kept until shortly before it expires. When no token can be had, nothing is sent, and that does not count as a failure of trading. Each attempt has a timeout, a failed attempt is repeated with growing waits and jitter, and a run of failures opens a circuit that sends nothing for a while. Only a local run without `TRADING_URL` uses a fake instead, which answers by `FAKE_FUNDING_MODE`.
3. **Settle.** Funded: in one transaction the market becomes `open`, `MarketOpened` is written and the pending row goes. Insufficient credits, a refused request or a call that was never sent: the market goes back to `draft` and the row goes.

When the outcome of the call is unknown (a timeout, a network error, a server error) the market stays `opening`, the row is rescheduled and the answer is `202`. A retry worker takes due rows and repeats the same call with the same key, waiting 2 s, 4 s, 8 s and so on up to 5 minutes, and never gives up: the key makes a repeat safe. A request leases its row for 60 seconds and makes the first call itself; if it dies, the worker takes the row when the lease ends. A start whose funding settings allow a call longer than the lease, less a margin of 5 seconds, is refused. After a call whose answer was lost, "nothing was sent" and the answers of the authentication layer prove nothing, so a retry keeps the market `opening` in those cases.

## Configuration

Settings are read once at startup, except the eight marked **runtime**, which can also change later (see "Runtime configuration"). A bad value stops the process and names every problem; the value itself is never printed. `APP_ENV=local` is the only mode that may leave out the settings marked required.

The secret settings (`DATABASE_URL` and `MARKETS_CLIENT_SECRET`) come from files in the cluster (ADR-064, see "Delivery"). With `SECRETS_DIR` set, every file in that directory is a setting: its name is the variable, its content the value, without a line break at the end. The files are read at startup only, and a directory or a file that cannot be read stops the process. [`src/secret-files.ts`](src/secret-files.ts) is the same in every Node service of the platform.

| Name | Default | Meaning |
|---|---|---|
| `SECRETS_DIR` | none | The directory with the secret settings as files. A file there wins over the environment. Without it every setting comes from the environment, as in a local run. The chart sets it to where it mounts the Secret and refuses it in `env`. |
| `APP_ENV` | `production` | `local` allows the local defaults. Any other value is a deployed environment. |
| `PORT` | `8080` | HTTP port, 1 to 65535. |
| `METRICS_PORT` | `9464` | Port of the listener that serves `GET /metrics`, 1 to 65535; never the same as `PORT` (see "Metrics"). |
| `SERVICE_VERSION` | `unknown` | The running version, as the metric `service_info` and the traces name it. The image sets it itself, from its build argument `VERSION` (the commit), and the chart refuses it in `env`. |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | none | Where the traces go, e.g. `http://tempo:4318`: the base address of a receiver of OTLP over HTTP. Without it none are sent (see "Traces"). The chart sets it from `tracing.endpoint` and refuses it in `env`. |
| `RUNTIME_CONFIG_FILE` | none | The file with the runtime settings. Without it nothing is watched. The chart sets it to `/etc/markets/runtime/runtime.env` and refuses it in `env`. |
| `RUNTIME_CONFIG_POLL_MS` | `10000` | How often that file is read again, 1000 to 3600000. |
| `LOG_LEVEL` | `info` | **runtime.** One of `fatal`, `error`, `warn`, `info`, `debug`, `trace`, `silent`. The log is JSON lines in which credentials are replaced; at `trace`, a request that cannot be parsed is logged without its bytes. |
| `AUTH_JWKS_URL` | required (local default) | Where the token signing keys are published. |
| `AUTH_ISSUER` | required (local default) | Expected `iss` of the tokens. |
| `AUTH_AUDIENCE` | required (local default) | Expected `aud` of the tokens. |
| `AUTH_ROLES_CLAIM` | `realm_access.roles` | Claim path of the realm roles. |
| `AUTH_TENANT_CLAIM` | `organization` | Claim of the tenant (the organization alias is the tenant id); the tenant role is read from `<claim>.<alias>.groups`. |
| `INTERNAL_AUTH_AUDIENCE` | `AUTH_AUDIENCE` | Expected `aud` of the service tokens on `/v1/internal`. |
| `INTERNAL_AUTH_CLIENT_CLAIM` | `azp` | Claim that names the client of a service token. |
| `INTERNAL_AUTH_TENANTS_CLIENT_ID` | `tenants-markets` | The one client that may ask for the admission of a share link. |
| `MARKET_FUNDING_MIN` | `100` | **runtime.** Smallest funding amount of a market, in credits (1 to 1000000, not above the maximum). |
| `MARKET_FUNDING_MAX` | `100000` | **runtime.** Largest funding amount (1 to 1000000). |
| `MARKET_MIN_LEAD_MS` | `300000` | **runtime.** How far ahead of now a new market's close time must lie (0 to one week). |
| `MARKETS_PER_DAY_MAX` | `50` | **runtime.** New markets of one organization in any 24 hours, 1 to 1000000. A load test needs more. |
| `SHARE_LINKS_PER_DAY_MAX` | `50` | **runtime.** New share links of one person in any 24 hours, to all markets together, 1 to 1000000. |
| `AUTO_CLOSE_ENABLED` | `true` | **runtime.** The kill switch of the automatic close. `false` closes nothing, and so does any other value than `true`; at startup such a value in the environment stops the service. |
| `AUTO_CLOSE_INTERVAL_MS` | `15000` | **runtime.** The pause between two runs of the automatic close, 1000 to 3600000. |
| `DATABASE_URL` | required (local: none) | PostgreSQL connection string with its login, `postgres://` or `postgresql://`. It comes from the Secret and never from `env`; it is not printed. Only `APP_ENV=local` may leave it out, and the data then stays in memory. |
| `DATABASE_POOL_MAX` | `5` (the chart sets `4`) | Most connections the service opens to the database, 1 to 50. |
| `NATS_URL` | required (local: none) | The NATS server, `nats://` or `tls://`, for example `nats://nats:4222`. Only `APP_ENV=local` may leave it out, and then only without `DATABASE_URL`: with a database, no tenant is registered without the `TenantCreated` events from the broker, so it is required. Without it the events are only logged. |
| `OUTBOX_POLL_MS` | `300` | How often the relay looks for unpublished events, 50 to 60000. |
| `STREAM_MAX_AGE_DAYS` | `30` | How long the stream `MARKETS` keeps events, 1 to 365 days. The outbox keeps published rows as long and the inbox a day longer. |
| `OPENING_RETRY_INTERVAL_MS` | `5000` | How often the retry worker looks for due openings, 100 to 600000. |
| `TRADING_URL` | required | Base URL of trading's internal API, for example `http://trading:8081`. The chart renders it from `trading.host` and `trading.port` and refuses it in `env`. Without it a local run uses the fake funding client. |
| `KEYCLOAK_URL` | required with trading | Base URL of the identity provider, for the token sent to trading. |
| `KEYCLOAK_REALM` | required with trading | The realm of the token endpoint. |
| `MARKETS_CLIENT_ID` | `markets` | The client that asks for the token. |
| `MARKETS_CLIENT_SECRET` | required with trading | The secret of that client. It comes from the Secret and never from `env`; it is not printed. |
| `FUNDING_TIMEOUT_MS` | `3000` | Longest wait for one attempt, 100 to 60000. A token request before it may take 3 seconds more. The longest call must fit in the lease of an opening, so with 2 repeats at most 14000 is accepted. |
| `FUNDING_RETRIES` | `2` | Repeats of a failed attempt, 0 to 10, with waits that grow up to 2 seconds. |
| `FUNDING_CIRCUIT_FAILURES` | `5` | Failed calls in a row that open the circuit, 1 to 100. |
| `FUNDING_CIRCUIT_HALF_OPEN_MS` | `10000` | How long the open circuit sends nothing before one call is let through, 1000 to 600000. |
| `FAKE_FUNDING_MODE` | `funded` | `APP_ENV=local` only: how the fake funding answers, `funded`, `insufficient` or `unknown`. The chart refuses it. |
| `SHUTDOWN_DELAY_MS` | `5000` (`0` when `APP_ENV=local`) | After SIGTERM, readiness answers 503 and the process keeps serving for this long, then it closes. 0 to 15000. |

With `APP_ENV=local` the token settings default to a Keycloak on port 8081 (`AUTH_JWKS_URL`, `AUTH_ISSUER` and `AUTH_AUDIENCE` as in `src/config.ts`). Tokens are always verified. A local run may leave out `TRADING_URL`; once it is set, `KEYCLOAK_URL`, `KEYCLOAK_REALM` and `MARKETS_CLIENT_SECRET` are needed as well. A deployed run needs all of them.

### Runtime configuration

Eight keys change without a restart: `LOG_LEVEL`, `MARKET_FUNDING_MIN`, `MARKET_FUNDING_MAX`, `MARKET_MIN_LEAD_MS`, `MARKETS_PER_DAY_MAX`, `SHARE_LINKS_PER_DAY_MAX`, `AUTO_CLOSE_ENABLED` and `AUTO_CLOSE_INTERVAL_MS`. Their value comes from the defaults, then the file `RUNTIME_CONFIG_FILE`, then the environment, and the last one that sets a key wins (ADR-037). The file has `KEY=value` lines; blank lines and lines that start with `#` are skipped. It is read before the server listens and then every `RUNTIME_CONFIG_POLL_MS`, and applied when its content has changed. New market rules hold from the next request on; existing markets keep what they were created with.

- A key that is missing from the file has its startup value, so deleting a line undoes it.
- A bad or empty value is logged as a warning and the value in force stays. The same goes for both funding bounds when the minimum would be above the maximum.
- The kill switch is the exception: a value that is neither `true` nor `false`, an empty one included, switches the automatic close off and is logged as an error. A misspelled key is only an unknown line, so check the log after changing the switch.
- A key that the environment sets keeps that value, and the file's is logged and ignored.
- A key that comes from a file in `SECRETS_DIR` is only the startup value: the runtime file wins over it. Do not put one into the Secret.
- Any other line is logged and ignored.
- A file that cannot be read changes nothing and is logged once.

The chart writes its `runtime` values into the ConfigMap `markets-runtime` and mounts it as a directory. It is not part of the checksum that restarts the Pods, and the chart refuses the eight keys in `env`, where they would switch the file off.

#### Changing a runtime key in the cluster

Argo CD runs the chart, so a key changes in Git: by a pull request in the repository `deployments`, which sets it under `settings` of the service in `apps/values.yaml`:

```yaml
services:
  markets: { settings: { "runtime.MARKET_FUNDING_MAX": "50000", "runtime.AUTO_CLOSE_ENABLED": "false" } }
```

The quotes around each value stay, because the chart takes text only. After the merge Argo CD updates the ConfigMap. The image is the same and the Pods are not restarted: the kubelet updates the mounted file within about a minute, and the service applies it at its next read. The log line "Applied the runtime configuration" confirms it, unless the new `LOG_LEVEL` hides `info`. Taking the line out again brings back the value of `helm/values-prod.yaml`.

A change made by hand in the cluster does not last: Argo CD puts back what Git says.

## Metrics

`GET /metrics` answers in the Prometheus text format on `METRICS_PORT` (9464), a listener of its own that answers 404 to every other path. The API port never serves it, so the gateway has nothing to route there. [`src/adapters/metrics/metrics.ts`](src/adapters/metrics/metrics.ts) is the same module in every Node service of the platform (prom-client 15).

| Series | Type | Labels |
|---|---|---|
| `http_requests_total` | counter | `method`, `route`, `status_code`, `tenant` |
| `http_request_duration_seconds` | histogram, prom-client's default buckets | `method`, `route`, `status_code` |
| `markets_auto_close_total` | counter | `outcome` |
| `outbox_oldest_event_age_seconds` | gauge | none |
| `service_info` | gauge, always 1 | `version`: the commit that runs, or `unknown` |
| `db_pool_connections` | gauge | `state`: `total` (all the pool holds, at most `DATABASE_POOL_MAX`) or `idle` |
| `db_pool_waiting_clients` | gauge | none |
| `process_*`, `nodejs_*` | prom-client's default process metrics | |

- `route` is the route's template (`/v1/markets/:id`), or `unmatched` when no route matched, so an id or a raw URL never becomes a label value. A URL that Fastify cannot route (400 for a broken percent-encoding, 414 for a parameter over 512 characters) is answered before any hook and counts as `unmatched` too.
- `status_code` is `499` for a request whose connection closed before its answer was complete: a closed browser, or a gateway that gave up. Its duration ends there, so the slowest requests are in the histogram too.
- `outbox_oldest_event_age_seconds` is how long the oldest unpublished event has waited: 0 or below a second as a rule; while it grows, no other service hears of the changes. It is read from the database at every scrape, so it also grows while the relay itself hangs. Every Pod reports the same one: take the `max`. A scrape waits a second for it at most, and while the database does not answer this one series is missing.
- `tenant` is the organization of the token the service verified, or `none`: no token, a rejected one, one without an organization, or a service's own token. It is never read from a header or the body.
- The duration histogram has no `tenant` label. A histogram is 14 series for each combination of labels, and anybody can create a tenant.
- `outcome` is `closed` or `market_failed`, counting markets the automatic close closed or could not close, or `tenant_failed`, counting runs of a tenant that ended in an error. Markets closed before such an error in the same run are not counted.
- The two pool series are read at every scrape and exist only with a database.

In the chart the port is `metrics.port`: it becomes `METRICS_PORT`, the container port `metrics` and the Pod annotations `prometheus.io/scrape`, `prometheus.io/port` and `prometheus.io/path`. The Service does not expose it, and rendering fails when it equals `service.port`.

### Log lines that ask for a person

Some faults do not pass on their own. Their line has the level `error` and the field `needsPerson: true`, by which an alert finds it, and it has it once per case, not at every try:

- "The schema of a registered tenant is gone or incomplete": restore the schema from a backup. Each Pod says it once per loss.
- "Trading refused the authentication of a repeated funding call" and "Trading refused the funding request": check the client `markets`, its secret and trading's setup. In the first case the market stays `opening` and the call is repeated until it is answered; in the second the market is back in `draft`. Each Pod asks once for a refused authentication, until trading accepts the service again, and once for each other status; the lines after that one are errors without the field.
- "AUTO_CLOSE_ENABLED is neither true nor false": the automatic close is off until the runtime file has a right value.

## Traces

A trace shows one request on its way through the services and where its time went. The service takes part with OpenTelemetry (ADR-072); the folder [`src/adapters/tracing`](src/adapters/tracing/tracing.ts) is the platform's own set of small hooks, shared by its Node services. Only [`database.ts`](src/adapters/tracing/database.ts) differs here: it leaves out a schema in quotes, which would name the tenant.

| Span | Made for | Attributes besides the status |
|---|---|---|
| `POST /v1/markets/:id/open` | each request, from its arrival to the end of its answer; one that Fastify refuses before it looks for a route (a URL that does not decode, an id that is too long) is named `GET` or `POST` alone | `http.request.method`, `http.route`, `http.response.status_code`, `tenant.id` (of the checked token) |
| `POST trading` | each attempt of an HTTP call: to trading, and to Keycloak for the token and the signing keys | `http.request.method`, `server.address`, `server.port`, `http.response.status_code` |
| `INSERT shared.outbox`, `UPDATE markets`, `SELECT set_config`, `COMMIT` | each statement: what it does and to which table, or which function it calls; a tenant's table is named without its schema | `db.system.name`, `db.operation.name`, `db.collection.name` |
| `pool.connect` | the wait for a connection of the pool before a transaction; long ones mean that the pool is the bottleneck | `db.system.name` |
| `publish si.chance.markets.MarketOpened.v1` | each attempt to publish an event, in the trace of the work that wrote it | `messaging.system`, `messaging.operation.name`, `messaging.operation.type`, `messaging.destination.name` (the subject), `messaging.message.id` (the event's) |
| `process si.chance.tenants.TenantCreated.v1` | each delivery of a consumed event, in the trace that the message names; one in which there is no usable event is named `process` alone | the same |
| `opening retry` | each attempt to finish an opening whose funding call went unanswered | `tenant.id` |
| `auto-close` | the close of one market at its close time, from the moment it is claimed; the span ends before the transaction is committed | `tenant.id` |

- **Where they go.** To `OTEL_EXPORTER_OTLP_ENDPOINT` with OTLP over HTTP, in batches every 2 s and beside the requests. Without it nothing is sent and the SDK is not loaded, but the trace of a caller (the W3C header `traceparent`) still goes on to the next service, so markets leaves no hole between two others. A request whose header is missing, repeated or unreadable starts a new trace and does not fail for it.
- **Background work** has traces of its own, since the request that led to it has long had its answer: one for each attempt of an opening and one for each market that is closed automatically. The event of the change is published in the same trace.
- **Through the outbox.** The table keeps the `traceparent` of the work that wrote the event, and the relay publishes the event in that trace, whenever it gets to it. The message has a `traceparent` of its own as a header beside `Nats-Msg-Id`, never in the event, so a consumer can go on with the trace and none has to. An event written without a trace, or by a version before the column, goes out without the header.
- **Consumed events** are handled in the trace that the header `traceparent` of the message names. An event that comes again has a span for each delivery. A message without the header, or with one that is repeated or unreadable, is handled without a span.
- **From the log to the trace.** Every log line of a request, a consumed event or an attempt of an opening has `trace_id` and `span_id`; the logger adds them, not the code that logs.
- **What counts as failed.** An answer of `5xx`, a call that got none or `4xx` and up, a caller that hung up, and an event that is given back or skipped.
- **All are kept**, unless the caller's `traceparent` says that its trace is not (the sampled flag).
- **A store that is slow or gone** costs no request anything: at most 2048 spans wait, a batch is given up after 5 s and the shutdown waits 2 s for the last one. The log has one line when it starts and one when it is over, with the number of spans in the batches that were lost.
- **What is left out.** The token of a share link is in no span, and neither is its hash. No span has a URL, a header, a body, a user, an e-mail address or an amount, and a failed one has the code or the class of the error (`error.type`), never its message: PostgreSQL repeats the value it could not read. No span has a statement or its values. The ready-made instrumentations record some of these by themselves, which is why the few hooks here are the platform's own.
- **No span** for the probes, for `/metrics` and for the polls of the background loops.

In the chart the address is the value `tracing.endpoint`, empty by default and rendered as `OTEL_EXPORTER_OTLP_ENDPOINT` when it is not. The NetworkPolicy then also lets the Pods reach the namespace with the labels in `networkPolicy.egress.tracesNamespaceLabels` (`monitoring`) on the port of that address, and without an address it has no such rule. The store may need a rule of its own that lets this namespace in.

## Shutdown

Until the migrations are done there is nothing to finish, and a signal ends the process at once. A migration that it cuts off is rolled back.

After that, on SIGTERM (Kubernetes) or SIGINT (a terminal):

- readiness answers 503 at once, and the process keeps serving for `SHUTDOWN_DELAY_MS` so the load balancer can stop sending requests;
- the HTTP server then closes, and then the metrics listener. Requests in flight have the 10 seconds of the close (below) to finish; an opening that is cut off is taken up by the retry worker of a Pod that runs;
- the tenant events consumer finishes the message in hand and closes its connection;
- the opening-retry worker, the automatic close and the outbox relay stop after the row, market or batch in progress;
- the runtime file is no longer read;
- the publisher's NATS connection drains and closes;
- a look through the tenant schemas that is under way ends after the schema it is at, and the database connections close;
- the last traces are sent, for at most 2 seconds;
- the process exits.

The close itself may take another 10 seconds; what has not ended by then is cut off. Together with the delay that fits the chart's 30 second grace period.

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

The use cases run against in-memory adapters and the web tests send real signed JWTs. The contract tests fail when a route is missing from `contracts/openapi.yaml` (or the other way round) and when a response does not match its documented schema; the events the use cases write are checked against `contracts/asyncapi.yaml` too, and the funding request is checked against `contracts/outgoing/trading-market-funding.openapi.yaml`, and the admission endpoint against the contract tenants wrote for it (`contracts/external`). Two organizations with an admin and a trader each try every endpoint on the other's markets and links; an endpoint that is new in the contract fails that test until it is covered. The trading client and its token provider are tested without a network: `fetch` is replaced and the waits run on fake timers. The traces are tested over real connections: the store for them, Keycloak and trading are small servers on local ports. `npm test -- --coverage` writes the coverage report and enforces 80 %.

`npm run test:integration` needs a running Docker daemon; on GitHub its own workflow, [`integration.yml`](.github/workflows/integration.yml), runs it for every pull request and push to `main`. It starts PostgreSQL 18 and NATS 2.15 through Testcontainers. The PostgreSQL tests cover the migrations per tenant schema, the store, the outbox, the inbox, the claiming of pending openings and of due markets under concurrency, two relays and two retry workers side by side, the share links of two organizations in one table, the row-level security of that table, the database constraints and the spans of the statements. They run as a plain role that owns the database, as in the cluster. The NATS tests cover the stream `MARKETS` (created, updated to a new max age, duplicates dropped by message id, its size limit, publishing again after a lost connection, the trace in the header) and the consumer (provisioning, two instances that share the events, redelivery after a failure, poison messages, and a `TENANTS` stream that is deleted and created again), and both on a broker that is replaced by an empty one. The adapters of PostgreSQL and NATS are left out of the coverage figure for that reason.

The chart is checked with `helm lint` and `kubeconform` on the dev values and on the prod values (the image repository and tag set, as the pipeline does).

## Layout

| Path | What |
|---|---|
| `src/domain` | The market and its rules, the sharing policy, the share links, the tenant ids and schema names; no I/O |
| `src/usecases` | One class per use case, and the ports (interfaces) they need |
| `src/adapters` | In-memory versions for local runs and tests (store, event publisher, fake funding), the metrics module and the counter of the automatic close, the traces, the PostgreSQL store and migrator, the NATS publisher and the tenant events consumer, the trading client and its token provider, the outbox relay, the opening-retry and automatic-close workers, the system clock and id generator, the holder of the settings that may change and the runtime-file watcher |
| `src/web` | Fastify routes, token checks, problem details |
| `src/main.ts` | Process entry: configuration, adapters, use cases, server, shutdown |
| `src/config.ts`, `src/secret-files.ts`, `src/shutdown.ts` | Startup settings, the secret ones from files, and the shutdown order |
| `migrations/shared`, `migrations/tenant` | The SQL files: the schema `shared` once, and the tables of a tenant schema |
| `contracts` | The OpenAPI and AsyncAPI contracts, what markets expects of trading, and what tenants expects of markets |
| `helm` | Chart: Deployment, Service, ConfigMap, a watched runtime ConfigMap, disruption budget, smoke test |

The linter keeps dependencies pointing inward.

## Delivery

A pull request runs the shared pipeline: lint, type check, tests and the chart. A merge to `main` also releases the version: the pipeline writes the commit and the image digest into the repository [`deployments`](https://github.com/RSO-ekipa10/deployments), from where Argo CD brings it into the namespace `prod` and runs the smoke test of the chart. A version that fails is taken back. To go back by hand, revert the release commit there, or run the pipeline here with the older commit; neither undoes a migration. The image holds `dist/`, the production dependencies and the whole `migrations` tree.

The chart installs a Deployment, a Service, a ConfigMap, the runtime ConfigMap and a smoke test, and expects the Secret `markets-env` for secret settings (`DATABASE_URL` and `MARKETS_CLIENT_SECRET`), which `deployments` makes from the organization secret `MARKETS_ENV`.

The Secret is mounted read-only at `/run/secrets/app`, one file per key, open to root and the service's group only. So no secret is in the environment of the process, where child processes and anything that prints the environment would get it, and `kubectl describe` shows none. `kubectl exec -n prod deploy/markets -- ls /run/secrets/app` shows which keys are there; it lists names, and nobody needs `cat`. Kubernetes brings a changed value into the files of a running Pod, but the service reads them only at start: `deployments` restarts the Pods when a value has changed, and whoever changes the Secret by hand restarts them with `kubectl rollout restart deployment/markets -n prod`.

Two Pods run in prod (ADR-063), so the API stays up when one is lost, and a PodDisruptionBudget keeps one through a node drain. The scheduler prefers different machines for the two (`topologySpreadConstraints`); on a single machine both still start. A rollout takes one Pod down before it starts the new one (`maxSurge: 0`), because each Pod may open 4 connections (`DATABASE_POOL_MAX` in the chart), one more while it migrates at its start, and the database role is allowed 10. For the same reason the chart refuses a third replica. For a few seconds the Pod that is going still holds its connections while the new one starts: a new Pod that is refused one tries again, as it does for a database that is not ready yet.

Both Pods run every background job, and each job is safe with two:

- The automatic close claims one due market at a time with `FOR UPDATE SKIP LOCKED`, so a Pod passes over the market the other one is closing.
- The opening retry claims its rows the same way and leases them, so one Pod calls trading for an opening at a time, and always with the same idempotency key.
- The outbox relay holds an advisory lock while it publishes, so one Pod publishes at a time. Their order is that of the clocks of the Pods that made the changes, so a reader goes by the `version`.
- The tenant events consumer is one durable consumer on the broker, which gives an event to one of the Pods. The inbox drops an event that comes a second time, and the status version one that comes late.
- The migrations, at start and at the first use of a tenant, take turns under an advisory lock.
- Each Pod reads its own copy of the runtime file, so for up to a minute after a change the two may run with different settings, `AUTO_CLOSE_ENABLED` included.

`AUTH_ISSUER` is empty in `helm/values-prod.yaml` on purpose. The shared pipeline sets it to `https://<public host>/realms/chance` from the organization variable `PUBLIC_HOST`, for the production chart checks and for a release, and a release without the variable stops. A pull request that gets no organization variables, as from Dependabot or a fork, checks the chart with a stand-in host.

With `networkPolicy.enabled` it also installs a NetworkPolicy, off by default and on in the prod values. The HTTP port then admits only the API gateway, the smoke test of this release and the services in `networkPolicy.internal.allowedApps` (tenants), the metrics port admits only the namespace `networkPolicy.metrics.namespace` (`monitoring`), and the Pods reach only PostgreSQL, NATS, the identity provider, trading's internal port, DNS and, with `tracing.endpoint`, the store of the traces.

## What it needs

- **PostgreSQL 18**: the schema `shared` (tenant registry, outbox, inbox, pending openings, share links) and a schema `tenant_<32 hex digits>` per tenant with the table `markets`. The service's role owns the database and is a plain login, neither a superuser nor one with `BYPASSRLS` (see "Two locks between organizations"). At startup the service applies the files of `migrations` under an advisory lock, each schema recording its files and their checksums in `schema_migrations`, and it refuses to start when a file that was applied has changed: a change goes into a new file. A file waits at most 2 seconds for a lock (`lock_timeout`), because an `ALTER TABLE` that waits for a table also blocks every query that comes after it, those of the version still serving included; its schema then stays as it was. The migrations at the start have a connection of their own without a time limit, so a long one is not cut off; when a single tenant is provisioned or brought up to date, a statement and the wait for another Pod's migrations end after 20 seconds. A start whose migration fails, for this reason or because the database is not ready yet, tries again for up to two minutes, while the probes answer `503`; the chart's startup probe allows 150 seconds. What fails for one tenant holds up no other: they are migrated before the run counts as failed. The start still counts it as failed, so a fault that lasts (a file that was changed, a script that a schema refuses) ends the process after the last attempt, and Kubernetes starts it again. During a rollout a Pod of an older version may provision a tenant without the newest files, so all schemas are looked through again 30 seconds, 2 minutes and 10 minutes after the start. The first request for a tenant also brings its schema up to date; it waits for the migration lock only when a file is missing, and answers `503` (`tenant_not_ready`) when that file does not get its lock.
- **NATS with JetStream**: the stream `MARKETS` is created by the service itself, and again when the broker comes back without its data: a publish that finds no stream ends the connection, and the next one prepares the stream anew. The consumer of the tenant events is declared again in the same way. A broker that is not reachable at startup is retried at every publish. The stream takes at most 192 MiB, which the broker (1 GiB for the streams of all services) sets aside for it. A full stream refuses new events, so that no flood in one stream fills the broker for the others; the refused events wait in the outbox and go out in their order once older ones have reached their max age.
- **The tenants service**: its `TenantCreated`, `TenantSuspended` and `TenantReactivated` events on the stream `TENANTS`. A tenant has no schema here, and every request of it answers `503 tenant_not_ready`, until its event has been handled.
- **The identity provider**: the signing keys of the tokens (fetched again every 10 minutes in the background; when that fails, the last ones are used for up to an hour after they were fetched), and the client `markets` (a service account) whose client-credentials token goes to trading. The tokens of tenants come from its client `tenants-markets`.
- **Trading**: `POST /v1/internal/market-funding` on its internal port, as the outgoing contract describes.
- **The API gateway**, which routes the prefixes `/v1/markets` and `/v1/shared-markets`, the second one also without a token. It routes neither `/v1/internal` nor the health paths.

## Follow-ups

Still to come:

- Chart: the prod values install the NetworkPolicy, which the cluster enforces. A label in it that matches no Pod blocks the service, so check the labels when a Pod it talks to is renamed.
- Older `TenantCreated` events: the stream `TENANTS` keeps its events for 30 days by default, so a tenant created earlier has no schema here until its event is published again. A tenant that was registered before this service kept names, or by an older instance during a rollout, has none, and its share links show none. Publishing its `TenantCreated` again adds it, with the same event id or a new one; nothing does so on its own.
- The bounds of a market's funding amount (`MARKET_FUNDING_MIN`, `MARKET_FUNDING_MAX`) are not final.
