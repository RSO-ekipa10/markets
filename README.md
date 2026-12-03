# markets

The prediction markets of Chance. A tenant admin creates a market, opens it, closes it and resolves it. Traders read the markets of their own tenant. This repository starts with the process that will hold that service: configuration, JSON logs, three health probes and a graceful shutdown.

## Configuration

Settings are read once at startup. A bad value stops the process and names every problem; the value itself is never printed. `APP_ENV=local` is the only mode that starts with nothing else set.

| Name | Default | Meaning |
|---|---|---|
| `APP_ENV` | `production` | `local` allows the empty defaults. Any other value is a deployed environment. |
| `PORT` | `8080` | HTTP port, 1 to 65535. |
| `LOG_LEVEL` | `info` | One of `fatal`, `error`, `warn`, `info`, `debug`, `trace`, `silent`. |
| `SHUTDOWN_DELAY_MS` | `5000` (`0` when `APP_ENV=local`) | After SIGTERM, readiness answers 503 and the process keeps serving for this long, then it closes. 0 to 15000. |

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

## Tests

```bash
npm run lint
npm run typecheck
npm test
```

The chart is checked with `helm lint` and `kubeconform` on the dev values and on the prod values (the image repository and tag set, as the pipeline does).

## Layout

| Path | What |
|---|---|
| `src/web` | HTTP application, problem details and the health probes |
| `src/main.ts` | Process entry: configuration, server, shutdown |
| `src/config.ts`, `src/shutdown.ts` | Startup settings and the shutdown order |
| `helm` | Chart: Deployment, Service, ConfigMap, smoke test |

The linter keeps dependencies pointing inward.

## Delivery

A pull request runs the shared pipeline: lint, type check, tests and the chart. A merge to `main` builds the image and does not deploy yet.

The chart installs a Deployment, a Service, a ConfigMap, a smoke test and expects the Secret `markets-env` for secret settings.

## Follow-ups

Still to come:

- Delivery of the chart into the cluster once the service is complete.
