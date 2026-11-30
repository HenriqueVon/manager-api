# Running on AWS Lambda: trade-offs

What changes when this API runs on Lambda instead of on a server, what the project does about it, and what it does **not** do yet. It describes the code and `serverless.yml` as they are. The numbers of AWS (limits and quotas) are the defaults at the time of writing: confirm them in your account and in the AWS documentation before relying on them.

## How the app runs

- [`src/handler.ts`](../src/handler.ts) wraps the Express app with `serverless-http`. API Gateway (an HTTP API) forwards every path and method to one function (`/` and `/{proxy+}` in `serverless.yml`), in `sa-east-1`.
- A Lambda **container** is reused for the next invocations while it is warm. Everything created when the code loads (the Express app, the DI container and the Prisma client with its connection pool) is created once per container and shared by the requests it serves one after another. A container handles **one request at a time**; more concurrent requests mean more containers.
- [`src/local.ts`](../src/local.ts) runs the same app as an ordinary Node.js server. The Swagger UI exists only there: the Lambda bundle does not serve it.
- Current settings in `serverless.yml`: `memorySize: 256`, `timeout: 15` (seconds), `logRetentionInDays: 14`, Node.js 24.

## Cold starts

A cold start happens when a request needs a container that does not exist yet: AWS starts it and the code loads before the request is served.

| Factor | In this project |
|---|---|
| Size of the bundle | `serverless-esbuild` bundles the code (`bundle: true`, `minify: false`, `sourcemap: true`) and the package excludes tests and docs. Keep dependencies few, and check the size of the package after adding one. |
| Work done at load | `env.ts` validates the environment and the Prisma client and its pool are created at load, but no connection is opened until the first query. Avoid I/O at the top level of a module. |
| Memory | Lambda gives CPU in proportion to memory, so more memory shortens the load and the requests. It is 256 MB; measure before changing it. |

How to look at it: each invocation ends with a `REPORT` line in CloudWatch Logs, and a cold start adds `Init Duration`. Nothing is configured to avoid cold starts (no provisioned concurrency).

## Database connections

This is the limit that surprises teams first. The Prisma client of **each container** has its own `pg` pool, so the connections that the database sees are

```
containers running at once × DB_POOL_MAX
```

PostgreSQL has a `max_connections` that depends on the instance size. A burst of traffic starts many containers, and a pool of 10 each (the default of the `pg` library) can exhaust the database even when the load is small. The symptoms are `too many clients already` errors and requests that time out waiting for a connection.

What the project does:

- `DB_POOL_MAX` defaults to **2** (1 to 20), validated in [`env.ts`](../src/config/env.ts) and passed to the adapter in [`prisma.client.ts`](../src/services/database/prisma/prisma.client.ts). A container serves one request at a time, so a small pool is enough (two lets the two queries of a list run together).
- The migrations do not run in Lambda: the CI jobs `migrate-dev` and `migrate-prod` run `prisma migrate deploy` before each deploy. They use the same `DATABASE_URL` secret as the application, so there is no separate connection string for migrations.

What is **not** done yet:

1. **No cap on containers.** No reserved concurrency is set, so nothing limits the containers, and therefore the connections, except the quota of the account.
2. **No pooler** (RDS Proxy, PgBouncer, or the pooled endpoint of a managed PostgreSQL) between Lambda and the database.
3. **No alarm** on the connection count of the database.

Before raising `DB_POOL_MAX`, do the arithmetic: the expected peak concurrency × `DB_POOL_MAX` must stay well below the database's `max_connections`. If it does not fit, cap the containers with a reserved concurrency on the function or put a pooler in front, pointing `DATABASE_URL` at it (check the Prisma documentation for the pooler mode you use, because some modes need specific settings). The migration jobs then need a direct connection to the database, which would be a new secret.

## Concurrency and throttling

- AWS limits the concurrent executions of all functions in an account and region (1,000 by default; it can be raised). One busy API can use the whole quota and starve other functions in the account.
- `serverless.yml` sets a throttle on the whole HTTP API (`ThrottlingRateLimit` 50 requests per second, `ThrottlingBurstLimit` 100). Above it, **API Gateway answers `429 Too Many Requests` before the Lambda runs**, so the request costs nothing and does not reach the database. That response is produced by AWS, not by the application, so it is not in the OpenAPI document and has no `requestId`. The numbers are a starting point, not measured: tune them to the real traffic.
- The limit is global, shared by every route and every caller: one caller can use the whole budget, and the frontend can receive a `429` with a body that is not `{ message, code }`. The other `429` of this API comes from auth-api (`RATE_LIMITED`, relayed with `Retry-After`; see [ARCHITECTURE.md §10](ARCHITECTURE.md#10-authentication-and-security-boundary)).

## Limits that shape the API

| Limit | Value to design around |
|---|---|
| Time | The HTTP API gives up on the integration after 30 seconds. The function timeout is 15 s, so a slow request ends with a logged Lambda timeout instead of an opaque gateway error. Every request also calls auth-api, which has its own timeout (`AUTH_API_TIMEOUT_MS`, default 5000) inside that budget. Long work belongs in a queue and a worker, not in a request. |
| Payload | A synchronous Lambda accepts and returns up to 6 MB, and the HTTP API passes up to 10 MB. Large uploads and downloads should use pre-signed S3 URLs. |
| Body size | [`app.ts`](../src/app.ts) uses `express.json()` with its default of 100 KB and answers `413` above it. Raise it for a route that needs more, knowing the limit above. |
| Local files | Only `/tmp` is writable, and it belongs to the container: do not keep data there that must survive. |
| State | A container can be stopped at any moment and requests of one client reach different containers. Nothing that must be consistent may live in memory. Clients (database, HTTP) are fine as module-level singletons, because the container reuses them. `AuthService` does not cache token validations for this reason. |

## Observability

- Logs are JSON, one object per line, written with `console` to CloudWatch Logs; the lines and their fields are in [ARCHITECTURE.md §9](ARCHITECTURE.md#logging-and-the-request-id). Every line carries the `requestId`.
- On Lambda the `requestId` is the **API Gateway request id**, the one AWS shows in its own logs and metrics, so the application logs and the AWS logs can be matched. Locally it is a UUID. A caller can send its own `x-request-id` to follow a request across services, but on Lambda the gateway id wins. The response always returns the header.
- Lambda's default log format puts a timestamp, the Lambda request id and the level before the text, so the JSON is not at the start of the line. CloudWatch Logs Insights can still search the text, and Lambda's JSON log format (advanced logging controls of the function) removes the prefix. Check the AWS documentation for your runtime and enable what suits your queries.
- Never log a header, a body, a token, a key or a connection string.

Retention is 14 days (`logRetentionInDays`). **No alarms are created.** Useful ones are `5xx`, throttles (`Throttles`), duration, the `auth_api_failed` and `auth_api_unreachable` events, and the database connection count.

## When Lambda stops being the right choice

Lambda is a good fit for uneven, moderate traffic and for teams that do not want to operate servers. Consider a container (ECS Fargate or App Runner) when:

- the traffic is **steady and high**: you pay per request and per millisecond, and from some volume an always-on container costs less;
- you need **long-lived connections or streaming** (WebSockets, server-sent events, long polling) or work that runs for minutes;
- you need **predictable low latency** at the tail and do not want to pay for provisioned concurrency;
- the work needs **much memory or CPU** for a single request;
- the database cannot take many short-lived connections and you do not want to run a pooler.

The move is small because the Express app does not know where it runs: `src/local.ts` already starts it as a server. What changes is the deployment (a Dockerfile and the service definition) and the database settings (a long-lived process can use a larger `DB_POOL_MAX`).

## Before relying on it with real traffic

- [ ] `DB_POOL_MAX` and the expected concurrency checked against the database's `max_connections`.
- [ ] Reserved concurrency set, or a pooler in front of the database.
- [ ] The two throttle numbers in `serverless.yml` tuned to the traffic.
- [ ] Alarms on `5xx`, throttles, duration, `auth_api_failed` and database connections.
- [ ] `prd` environment protected with required reviewers ([ARCHITECTURE.md, Deployment](ARCHITECTURE.md#deployment)).
- [ ] A plan to rotate the keys ([ARCHITECTURE.md §10](ARCHITECTURE.md#limits-of-the-keys-and-how-to-rotate-them)).
