# Manager API Architecture

This document describes how the Manager API is structured **today**, based on the current source code. It is descriptive, not prescriptive: it records the patterns the code actually follows, including their exceptions and known inconsistencies. Problems are listed only in [Section 15](#15-known-architectural-inconsistencies) and are not resolved here.

---

## 1. System Overview

### Purpose

The Manager API is a REST API for managing personal finance records. It exposes CRUD operations for:

| Resource | Base path | Module |
|---|---|---|
| Ledgers | `/v1/api/ledgers` | [`src/modules/ledger`](../src/modules/ledger) |
| Currencies | `/v1/api/financial/currencies` | [`financial-currency`](../src/modules/financial/financial-currency) |
| Descriptions | `/v1/api/financial/descriptions` | [`financial-description`](../src/modules/financial/financial-description) |
| Payment methods | `/v1/api/financial/payment-methods` | [`financial-payment-method`](../src/modules/financial/financial-payment-method) |
| Bank accounts | `/v1/api/financial/bank-accounts` | [`financial-bank-account`](../src/modules/financial/financial-bank-account) |
| Funds | `/v1/api/financial/funds` | [`financial-fund`](../src/modules/financial/financial-fund) |
| Fund transactions | `/v1/api/financial/funds/transactions` | [`financial-fund-transaction`](../src/modules/financial/financial-fund-transaction) |
| Categories (hierarchical) | `/v1/api/financial/categories` | [`financial-category`](../src/modules/financial/financial-category) |
| Entries (payable / receivable) | `/v1/api/financial/entries` | [`financial-entry`](../src/modules/financial/financial-entry) |

A `Ledger` is the parent record for bank accounts, funds, categories, entries and fund transactions. A ledger-scoped record may only reference funds, categories and bank accounts of its own ledger; the database enforces this ([Section 7](#7-data-and-persistence)). Currencies, descriptions and payment methods are global catalogs (not scoped to a ledger).

### Stack

| Concern | Technology |
|---|---|
| Language | TypeScript (`strict`, decorators + `emitDecoratorMetadata`; `module: preserve` without `baseUrl`, so it also works on TypeScript 6; esbuild bundles to CommonJS) — [`tsconfig.json`](../tsconfig.json) |
| HTTP framework | Express 4 |
| Dependency injection | tsyringe + `reflect-metadata` |
| Validation | Zod 4 |
| API docs | `@asteasolutions/zod-to-openapi` + `swagger-ui-express` |
| ORM / database | Prisma 7 with `@prisma/adapter-pg` on PostgreSQL |
| Tests | Vitest + Supertest |
| Lint | ESLint + typescript-eslint — [`eslint.config.mjs`](../eslint.config.mjs) |

### Runtime and entry points

| Entry point | Role |
|---|---|
| [`src/app.ts`](../src/app.ts) | Builds the Express app (global middleware, docs, routes, error handler, `/health`). |
| [`src/handler.ts`](../src/handler.ts) | AWS Lambda handler: `serverless(app)` via `serverless-http`. |
| [`src/local.ts`](../src/local.ts) | Local server used by `npm run dev`: an outer Express server that mounts `/docs` (when enabled) and then `app`, listening on `env.app.port`. |

### Deployment

How the app behaves on Lambda (cold starts, database connections, limits) and what is not configured yet is in [SERVERLESS.md](SERVERLESS.md).

- [`serverless.yml`](../serverless.yml) deploys a **single Lambda function** (`api`, Node 24, `sa-east-1`) bundled with esbuild. It receives every request through HTTP API routes `/` and `/{proxy+}`.
- [`.github/workflows/deploy.yml`](../.github/workflows/deploy.yml) runs a `validate` job (`npm ci`, `prisma generate`, lint, `tsc --noEmit`, tests) on pushes to `develop`/`main`, on pull requests targeting them and on manual dispatch. It also runs an `integration` job: the integration specs against a throwaway PostgreSQL service container, after applying every committed migration to it and checking that the result matches `schema.prisma` ([Section 12](#12-testing-architecture)). On pushes it then deploys `develop` → `dev` stage and `main` → `prod` stage. The migrate and deploy jobs are guarded by `github.ref`, so pull requests only run `validate` and `integration`.
- Each stage has a `migrate-<stage>` job (`migrate-dev`, `migrate-prod`) that runs `npm run prisma:migrate:prod` (`prisma migrate deploy`) with the environment's `DATABASE_URL` secret. `migrate-<stage>` has `needs: [validate, integration]` and `deploy-<stage>` has `needs: [validate, migrate-<stage>]`, so migrations are applied before `serverless deploy` and the deploy does not run if a migration fails. Each migrate job uses the same GitHub environment as its deploy job (`prd` requires reviewers) and a `concurrency` group per stage.

### General organization

```
src/
├── app.ts / handler.ts / local.ts / routes.ts
├── config/      env.ts (environment variables), zod-openapi.ts (Zod extension)
├── docs/openapi OpenAPI registry, document generation, Swagger UI router
├── services/    auth (client of the authentication API), database/prisma (client, schema, migrations)
├── shared/      container (DI composition root), http (adapter + middlewares),
│                errors, database (prismaCall), dtos, schemas, security, types
├── modules/     ledger/ and financial/<feature>/ — one folder per resource
└── test/        setup.ts
```

Path aliases (`@modules`, `@services`, `@shared`, `@config`, `@docs`) are defined in [`tsconfig.json`](../tsconfig.json).

---

## 2. High-Level Architecture

```
HTTP Request
  → Global middleware        (express.json, request container, API key, authentication;
                              the `/auth` session routes sit between API key and authentication)
  → Route                    (src/routes.ts → <module>.routes.ts)
  → Validation               (validateRequest + module Zod schemas)
  → Controller               (resolved per request by controllerAdapter)
  → Use Case                 (one class per operation, execute())
  → Repository Interface     (I<Module>Repository, injected by string token)
  → Repository Implementation (<Module>Repository, registered as singleton)
  → Prisma                   (shared PrismaClient singleton)
  → PostgreSQL
```

| Step | What happens | Main files |
|---|---|---|
| Middleware | Cross-cutting concerns applied to every request in registration order. | [`src/app.ts`](../src/app.ts), [`src/shared/http/middlewares/`](../src/shared/http/middlewares) |
| Route | Mounts each module router under `/v1/api/...`. | [`src/routes.ts`](../src/routes.ts) |
| Validation | Parses `params`, `query` and `body` with Zod and **replaces** them with the parsed output. Returns 400 on failure. | [`validate.middleware.ts`](../src/shared/http/middlewares/validate.middleware.ts) |
| Controller | Maps the Express request to a use case call and sets the HTTP status. | `<module>.controller.ts` |
| Use Case | Holds the application logic for a single operation. | `usecases/*.usecase.ts` |
| Repository Interface | TypeScript contract consumed by use cases. | `repositories/i<module>.repository.ts` |
| Repository Implementation | Performs Prisma queries. | `repositories/<module>.repository.ts` |
| Prisma | One `PrismaClient` with the PostgreSQL driver adapter. | [`prisma.client.ts`](../src/services/database/prisma/prisma.client.ts) |

The flow is linear. No events, queues, background jobs or database transactions exist, and no use case calls another use case or another module.

---

## 3. Module Structure

All nine modules have the **same set of source files**, differing only in the module name. Ledger lives at `src/modules/ledger`. The other eight live under `src/modules/financial/`.

Example ([`financial-fund`](../src/modules/financial/financial-fund)):

```
src/modules/financial/financial-fund/
├── financial-fund.routes.ts
├── financial-fund.controller.ts
├── financial-fund.openapi.ts
├── dtos/
│   ├── create-financial-fund.dto.ts
│   ├── update-financial-fund.dto.ts
│   └── index.ts
├── schemas/
│   ├── create-financial-fund.schema.ts
│   ├── update-financial-fund.schema.ts
│   ├── list-financial-fund-query.schema.ts
│   ├── financial-fund.schema.ts                 # response/entity schema (docs)
│   ├── list-financial-fund-response.schema.ts   # paginated response schema (docs)
│   └── index.ts
├── usecases/
│   ├── create-financial-fund.usecase.ts
│   ├── update-financial-fund.usecase.ts
│   ├── list-financial-fund.usecase.ts
│   ├── get-by-id-financial-fund.usecase.ts
│   ├── delete-financial-fund.usecase.ts
│   └── index.ts
├── repositories/
│   ├── ifinancial-fund.repository.ts            # interface
│   ├── financial-fund.repository.ts             # Prisma implementation
│   └── financial-fund.tokens.ts                 # DI token
└── __tests__/
    ├── financial-fund.routes.spec.ts
    └── usecases/*.usecase.spec.ts
```

### Responsibilities

**Routes** (`<module>.routes.ts`)
- Define exactly five endpoints: `GET /`, `POST /`, `GET /:id`, `PATCH /:id`, `DELETE /:id`.
- Each endpoint is `validateRequest({...})` followed by `controllerAdapter(Controller, 'method')`.

**Controllers** (`<module>.controller.ts`)
- `@injectable()` classes whose constructor injects the module's five use case classes.
- Methods `create` (201), `list` (200), `getById` (200), `update` (200), `delete` (204, no body).
- They return the use case result as JSON.
- `list` builds a `ListParamsDto` from `req.query`.

**Schemas** (`schemas/`)
- Zod schemas for create body, update body and list query; these are used by validation.
- Entity (response) and list-response schemas, which are used only by OpenAPI and the OpenAPI tests.

**DTOs** (`dtos/`)
- `CreateXDto` and `UpdateXDto`, defined as `z.infer<typeof schema>`.

**Use cases** (`usecases/`)
- One `@injectable()` class per operation with a single `execute()` method.
- Each depends on one repository interface.

**Repository interface** (`repositories/i<module>.repository.ts`)
- Declares `create`, `findById`, `findMany`, `update`, `delete`, `exists`.
- Some modules also declare `findByName` or `findByDescription`.
- Types are Prisma models and module DTOs.

**Repository implementation** (`repositories/<module>.repository.ts`)
- `@injectable()` class implementing the interface with the shared `prisma` client.

**Token** (`repositories/<module>.tokens.ts`)
- String constant used as the DI key, e.g. `export const LEDGER_REPOSITORY = 'LedgerRepository' as const;`.

**OpenAPI** (`<module>.openapi.ts`)
- Side-effect module that registers the module's input schemas and its five paths in the shared OpenAPI registry, using the shared error responses from [`docs/openapi/responses.ts`](../src/docs/openapi/responses.ts).

**Tests** (`__tests__/`)
- Route validation spec and use case unit specs (see [Section 12](#12-testing-architecture)).

---

## 4. Request Lifecycle

Traced for `POST /v1/api/financial/funds/transactions`. Every module follows the same path.

1. **Entry.** In Lambda, [`handler.ts`](../src/handler.ts) adapts the event into Express. Locally, [`local.ts`](../src/local.ts) listens on `PORT` with an outer Express server; when `env.nodeEnv !== 'production'` and `env.docsEnabled` it serves `/docs` first (before the API key check), then delegates everything to `app`. The Lambda never serves `/docs`.

2. **Global middleware**, in the order registered in [`app.ts`](../src/app.ts):
   1. **Request id:** [`requestIdMiddleware`](../src/shared/http/middlewares/request-id.middleware.ts) sets `req.requestId` (the API Gateway request id on Lambda, a valid `x-request-id` sent by the caller, or a new UUID) and returns it in the `x-request-id` response header.
   2. **Access log:** [`accessLogMiddleware`](../src/shared/http/middlewares/access-log.middleware.ts) writes one `http_request` log line when the response finishes.
   3. `express.json()`. A malformed or oversized body raises an error that `errorHandler` turns into 400 or 413; steps 1 and 2 come first so that these responses also have the id and a log line.
   4. **Request container:** [`requestContainerMiddleware`](../src/shared/http/middlewares/request-container.middleware.ts) sets `req.container = container.createChildContainer()` and starts the request context that carries the request id (see [Section 9](#logging-and-the-request-id)).
   5. **API key:** [`apiKeyMiddleware`](../src/shared/http/middlewares/api-key.middleware.ts) reads `x-api-key`. It throws `Unauthorized` (401) if the header is missing and `Forbidden` (403) if it does not match `env.apiKey`, using a timing-safe comparison ([`safe-compare.ts`](../src/shared/security/safe-compare.ts)).
   6. **Session routes:** `app.use(authRoutes)` mounts `/v1/api/auth/*` (see [Section 10](#10-authentication-and-security-boundary)). They need the API key but no Bearer token.
   7. **Authentication:** [`authMiddleware`](../src/shared/http/middlewares/auth.middleware.ts) creates `new AuthService()` and calls `authenticate(req.header('authorization'))`. It expects `Bearer <token>` and validates it with `POST ${AUTH_API_URL}/auth/validate` ([`auth.service.ts`](../src/services/auth/auth.service.ts)). Every route registered after it requires a valid token.

3. **Routing.** [`routes.ts`](../src/routes.ts) dispatches to `financialFundTransactionRoute`. This router is mounted **before** `/financial/funds`, so the funds router's `/:id` route does not capture `transactions`.

4. **Validation.** `validateRequest({ body: createFinancialFundTransactionSchema })` parses the body.
   - On failure it responds `400 { message: 'Invalid body', errors, issues }` directly.
   - On success `req.body` becomes the parsed value (e.g., `transactionDate` becomes a `Date`, missing amounts default to `0`).

5. **Controller resolution.** [`controllerAdapter`](../src/shared/http/controller.adapter.ts) calls `req.container.resolve(FinancialFundTransactionController)`. tsyringe builds the controller and its use cases. Errors thrown by the handler are forwarded with `next(err)`.

6. **Use case.** `CreateFinancialFundTransactionUseCase.execute(input)` applies its rule: the two amounts cannot both be greater than 0, nor both equal to 0. A violation throws `BadRequestError`. Otherwise it calls `repository.create(input)`.

7. **Repository.** `FinancialFundTransactionRepository.create` runs `prismaCall(() => prisma.financialFundTransaction.create({ data }))`.

8. **Database.** Prisma inserts into `financial_fund_transactions`.

9. **Response.** The controller returns `201` with the Prisma record as JSON.

10. **Error handling.** Any error passed to `next` reaches [`errorHandler`](../src/shared/http/middlewares/error-handlers.middleware.ts) (see [Section 9](#9-error-handling)).

Notes:
- `GET /health` is registered after `errorHandler`, and after the API key and authentication middleware. It therefore requires both a valid API key and a valid Bearer token.

---

## 5. Dependency Direction

### Dependencies used by the current pattern

```
<module>.routes.ts ──► validateRequest, controllerAdapter (shared/http), module schemas, idParamsSchema (shared/schemas)
Controller        ──► Use case classes (concrete)
Use case          ──► I<Module>Repository (type) + token, module DTOs, shared/errors, shared/dtos, @prisma/client types
Repository        ──► prisma client (services/database), prismaCall (shared/database), DTOs, @prisma/client types
Repository iface  ──► @prisma/client types, module DTOs, shared/dtos
DTOs              ──► module Zod schemas (z.infer)
Schemas           ──► zod; @prisma/client enums (ledger, bank-account, category, entry only)
<module>.openapi  ──► docs/openapi/registry, docs/openapi/responses, module schemas, shared/schemas
```

### Cross-cutting dependencies

- [`src/shared/container/index.ts`](../src/shared/container/index.ts) imports the concrete repository, interface and token of **every** module (shared → modules).
- [`src/docs/openapi/modules.ts`](../src/docs/openapi/modules.ts) imports every `<module>.openapi.ts`, and each of those imports [`docs/openapi/registry.ts`](../src/docs/openapi/registry.ts).
- [`src/routes.ts`](../src/routes.ts) imports every module router.

### Module isolation

- No module imports another module, either through `@modules/...` or through relative paths.
- Relationships between resources exist only in the database schema (foreign keys in [`schema.prisma`](../src/services/database/prisma/schema.prisma)); every table, column and constraint is described in [DATA-MODEL.md](DATA-MODEL.md).

### Where dependency inversion exists

- **Between use cases and repositories only.** Use cases depend on `I<Module>Repository` and receive the implementation through `@inject(<TOKEN>)`. The binding token → implementation is defined in the composition root ([`shared/container/index.ts`](../src/shared/container/index.ts)).

### Where dependency inversion does not exist

- **Controller → use case:** controllers inject concrete use case classes; there is no interface.
- **Repository → Prisma:** repositories import the `prisma` singleton directly; it is not injected.
- **Authentication:** `authMiddleware` instantiates `AuthService` with `new`. The use cases of the `auth` module receive it by injection (`@inject(AuthService)`, the class is the token).
- **Configuration:** `env` is imported directly ([`config/env.ts`](../src/config/env.ts)), which validates every variable with a Zod schema when the module loads.
- **Types across layers:** Prisma model types appear in use cases and repository interfaces, and DTO types are derived from HTTP validation schemas. Use cases and interfaces are therefore typed by the ORM and by the HTTP layer.

---

## 6. Dependency Injection

- **Library.** tsyringe. `reflect-metadata` is imported in [`app.ts`](../src/app.ts) and in the test setup ([`src/test/setup.ts`](../src/test/setup.ts)).

- **Repository tokens.** Each module exports a string token from `repositories/<module>.tokens.ts`. Use cases inject with `@inject(TOKEN)`.

- **Singleton repositories.**
  - [`shared/container/index.ts`](../src/shared/container/index.ts) calls `container.registerSingleton<IXRepository>(TOKEN, XRepository)` for all nine repositories on the **root** container.
  - It is loaded as a side effect by `import '@shared/container'` in `app.ts`.

- **Transient controllers and use cases.**
  - Controllers and use cases are not registered.
  - They are `@injectable()` classes resolved by class token. tsyringe creates a new instance on every resolution.
  - Controllers inject use cases by class (`@inject(CreateLedgerUseCase)`).

- **Child container per request.**
  - [`requestContainerMiddleware`](../src/shared/http/middlewares/request-container.middleware.ts) creates `container.createChildContainer()` for each request.
  - [`controllerAdapter`](../src/shared/http/controller.adapter.ts) resolves the controller from that child container.

- **Current limitation of the request scope.**
  - No registration uses `Lifecycle.ContainerScoped`, `registerScoped` or `ResolutionScoped`.
  - Repositories resolve from the root singletons, and controllers and use cases are transient regardless of the container.
  - The child container therefore does not currently provide per-request instances or state isolation.

- **Outside DI.** The Prisma client and `env`; `AuthService` only in `authMiddleware`.

---

## 7. Data and Persistence

### Prisma setup

| Item | Location |
|---|---|
| Schema | [`src/services/database/prisma/schema.prisma`](../src/services/database/prisma/schema.prisma) (`prisma-client-js` generator, PostgreSQL) |
| Migrations | [`src/services/database/prisma/migrations/`](../src/services/database/prisma/migrations), one migration per table plus later alterations |
| Prisma config | [`prisma.config.ts`](../prisma.config.ts) (uses `DATABASE_URL` and `SHADOW_DATABASE_URL`) |

The client lives in [`prisma.client.ts`](../src/services/database/prisma/prisma.client.ts):
- a single `PrismaClient` using `PrismaPg`;
- query logging when `NODE_ENV === 'development'`;
- cached on `global.prisma` outside production.

### Repository pattern

**Only repository implementations import the `prisma` client.** Every repository implements:
- `create(data)` → `prisma.<model>.create`, wrapped in `prismaCall`;
- `findById(id)` → `findUnique({ where: { id } })`;
- `findMany(filters, params)` → paginated query (see below);
- `update(id, data)` → `prisma.<model>.update`, wrapped in `prismaCall`;
- `delete(id)` → `prisma.<model>.delete`, wrapped in `prismaCall`;
- `exists(id)` → `count({ where: { id } }) > 0`;
- in ledger, currency, payment-method and bank-account, `findByName(name)`; in description, `findByDescription(description)`. Both are `findUnique` on the unique column.

All write operations go through `prismaCall`; no read operation does. Two repositories use `$transaction`: `FinancialEntryRepository.createMany` (to save the installments of an entry together) and `FinancialFundTransactionRepository` (`create`, `update`, `delete`, `deleteMany`: lock the fund, category and bank account rows, write the transaction and recompute their balances). Only the latter uses raw SQL (`SELECT ... FOR NO KEY UPDATE` and the balance `UPDATE`).

### `prismaCall`

[`src/shared/database/prisma/prisma-call.ts`](../src/shared/database/prisma/prisma-call.ts):
- Catches `Prisma.PrismaClientKnownRequestError` and translates three codes:
  - **`P2002`** (unique constraint violation): logs `unique_constraint_violation` with the model and fields (never the values), then throws `ConflictError` (409);
  - **`P2025`** (record to update or delete not found): throws `NotFoundError` (404);
  - **`P2003`** (foreign key violation): throws `ConflictError('Operation conflicts with related records')` (409). This covers a related id that does not exist or belongs to another ledger, a `ledgerId` change that no longer matches the related records, and deleting or moving a record that is still referenced.
- Rethrows every other error unchanged.

### Pagination

- `findMany` uses `limit = Math.min(params.limit ?? 20, 100)` and `offset = params.offset ?? 0`.
- The ledger, description, category, entry and fund transaction repositories sort by `params.orderBy`, or by a default field (`name`, `description`, `name`, `dueDate`, `transactionDate`), in `params.orderDirection ?? 'asc'`, with the `id` as a tie-breaker, so the order is total and a page never repeats or skips a row. The other repositories use `{ [params.orderBy]: params.orderDirection ?? 'asc' }` when `orderBy` is given, and no order otherwise.
- It runs `findMany` and `count` with `Promise.all` and returns `{ items, total }` (`PaginatedResponseDto`).
- The list query schemas also cap `limit` at 100 and restrict `orderBy` to a per-module enum.

**Filters.**
- `findMany` accepts `filters: Partial<Entity>`.
- Some list endpoints expose filters in their query schema: ledgers (`name`, `search`), descriptions (`description`, `search`), categories (`name`, `ledgerId`, `search`), and entries and fund transactions (`ledgerId` and an inclusive date range). The other lists do not filter.
- The date range is `dueDateFrom` / `dueDateTo` on entries and `transactionDateFrom` / `transactionDateTo` on fund transactions: ISO dates (`YYYY-MM-DD`), either end optional, both ends included, `400` when the end is before the start. The schema turns them into `Date` at midnight UTC, the use case passes them as a `DateRangeDto` (`src/shared/dtos/date-range.dto.ts`) in the third argument of `findMany`, and the repository applies `gte` and `lte`. An exact `dueDate` or `transactionDate` filter, which no endpoint uses, wins over the range.
- Non-empty filters are also used internally by the fund and category use cases for uniqueness checks.
- Prisma ignores filter keys whose value is `undefined`.

### Uniqueness

Every unique constraint in the schema has a corresponding pre-check in the create and update use cases:

| Model | DB constraint | Use case check |
|---|---|---|
| Ledger, FinancialCurrency, FinancialPaymentMethod, FinancialBankAccount | `name @unique` | `findByName(normalizedName)` |
| FinancialDescription | `description @unique` | `findByDescription(normalizedDescription)` |
| FinancialFund | `@@unique([ledgerId, name])` | `findMany({ name, ledgerId }, { limit: 1 })` |
| FinancialCategory | `@@unique([ledgerId, parentCategoryId, name])` | `findMany({ ledgerId, parentCategoryId, name }, { limit: 1 })` |

- The checked value is normalized with `trim().toUpperCase()`.
- The check is a separate query before the write, not atomic with it. Concurrent duplicates fall back to the DB constraint, and `prismaCall` translates that to 409.
- Entries and fund transactions have no business unique constraint.

### Ledger-scoped referential integrity

References between ledger-scoped records use **composite foreign keys** that include `ledger_id`, so the referenced record must exist **in the same ledger**:

| Referencing table | Composite foreign keys |
|---|---|
| `financial_entries` | `(financial_fund_id, ledger_id)` → funds, `(financial_category_id, ledger_id)` → categories |
| `financial_fund_transactions` | `(financial_fund_id, ledger_id)` → funds, `(financial_category_id, ledger_id)` → categories, `(financial_bank_account_id, ledger_id)` → bank accounts |
| `financial_categories` | `(parent_category_id, ledger_id)` → categories (not checked for root categories, where `parent_category_id` is `NULL`) |

- The referenced tables (`financial_funds`, `financial_categories`, `financial_bank_accounts`) declare `@@unique([id, ledgerId])` so they can be the target of these keys.
- All composite keys use `ON DELETE RESTRICT ON UPDATE RESTRICT`. As a consequence, the database rejects:
  - a reference to a fund, category or bank account of another ledger;
  - changing a record's `ledgerId` unless its references belong to the new ledger;
  - moving a referenced fund, category or bank account to another ledger;
  - deleting a category that has subcategories.
- References to global catalogs (currencies, descriptions) remain single-column foreign keys.
- The use cases do not check ledger membership themselves. Violations surface as Prisma `P2003`, which `prismaCall` translates to 409 ([Section 9](#9-error-handling)).

### Category hierarchy integrity

- The database blocks a category that is its own parent with `CHECK (parent_category_id IS NULL OR parent_category_id <> id)`. Prisma has no native CHECK, so the constraint exists only in the migration `add_category_no_self_parent_check`.
- Cycles longer than one level and the parent/child `type` rule are checked by the category use cases (`409`):
  - `UpdateFinancialCategoryUseCase` walks from the new parent up to the root with `findById` and rejects reaching the category itself. Changing `type` is rejected while subcategories with a type not allowed under the new one exist.
  - `CreateFinancialCategoryUseCase` and `UpdateFinancialCategoryUseCase` reject a parent with an incompatible `type` (same `type`, or an `INCOME_EXPENSE` parent; rule in `category-type-compatibility.ts`).
  - These checks are separate reads before the write, not atomic with it: two concurrent re-parentings can still create a cycle. Use a transaction with row locks or a trigger if that becomes real.

### Prisma models as application entities

- There is no separate domain or entity layer.
- The Prisma-generated model types (`Ledger`, `FinancialFund`, ...) are used as the return types of repositories and use cases.
- Controllers serialize these records directly as the HTTP response, with no mapping.

---

## 8. Validation and DTOs

**Zod schemas** live in each module's `schemas/` folder. They are applied by [`validateRequest`](../src/shared/http/middlewares/validate.middleware.ts) in the order params → query → body. The parsed output replaces `req.params`, `req.query` and `req.body`.

**Schema shapes** observed across all modules:
- `create<X>Schema`: required fields, `.strict()` (unknown keys → 400).
- `update<X>Schema`: all fields optional, plus `.refine(data => Object.keys(data).length > 0, 'At least one field must be provided')`. Eight of nine use `.strict()`; `updateLedgerSchema` does not.
- `list<X>QuerySchema`: `limit` (`z.coerce.number().int().min(1).max(100)`), `offset` (`min(0)`), `orderBy` (per-module enum), `orderDirection` (`asc`/`desc`), all with `.strict()`.
- `<x>Schema` / `list<X>ResponseSchema`: documentation-only response schemas (see [Section 11](#11-openapi-documentation)). The entity schema lists the Prisma model fields explicitly, typed as they are serialized to JSON, and is named with `.openapi('<X>')`.

**Enums** are taken from `@prisma/client` (e.g., `z.enum(LedgerType)`) in the ledger, bank-account, category and entry schemas.

**Transforms:**
- Date strings are validated with `z.iso.date()` and transformed into `Date`.
  - Entries use `new Date(`${value}T00:00:00.000Z`)`.
  - Fund transactions use `new Date(value)`.
- Numeric defaults use `.optional().default(0)` (e.g., `balance`, `amountCredit`, `amountDebit`, `amountPaid`).

**DTOs via `z.infer`:**
- Every module DTO file is `export type XDto = z.infer<typeof xSchema>`, so a DTO is the parsed output type of its schema.
- Create and update use cases, and the repository `create`/`update` methods, take these DTOs.

**`ListParamsDto`:**
- [`src/shared/dtos/list-params.dto.ts`](../src/shared/dtos/list-params.dto.ts) is a hand-written interface (`limit`, `offset`, `orderBy: string`, `orderDirection`), not inferred from Zod.
- List use cases receive it from the controller, which reads `req.query` with `Number(...)` and type casts.

**`PaginatedResponseDto<T>`** ([`paginated-response.dto.ts`](../src/shared/dtos/paginated-response.dto.ts)) is `{ items: T[]; total: number }`.

**ID validation:**
- [`idParamsSchema`](../src/shared/schemas/id.schema.ts) validates `:id` as a CUID (`z.cuid`, message `'Invalid id'`). It is used on `GET`, `PATCH` and `DELETE /:id` in every module.
- Foreign-key ids in request bodies (`ledgerId`, `financialFundId`, ...) are validated only as `z.string()`.

---

## 9. Error Handling

There are five distinct runtime behaviors.

### Validation errors

- Produced by `validateRequest` **without** going through the error handler.
- Response: `400 { message: 'Invalid params' | 'Invalid query' | 'Invalid body', errors: <zod format()>, issues: [{ path, message, code }] }`.

### AppError

- Defined in [`src/shared/errors/app-error.ts`](../src/shared/errors/app-error.ts): `AppError(statusCode, message, code)` and its subclasses `BadRequestError` (400), `Unauthorized` (401), `Forbidden` (403), `NotFoundError` (404), `ConflictError` (409), `PayloadTooLargeError` (413), and `UpstreamAuthError` (any status; an error of the authentication API relayed with its code, and `retryAfter` for a 429).
- Where they are thrown:
  - `Unauthorized`: API key middleware and `AuthService` (missing or malformed `Authorization`). `Forbidden`: API key middleware.
  - `UpstreamAuthError`: `AuthService`, for every failed call to the authentication API.
  - `NotFoundError`: the nine get-by-id use cases, and `prismaCall` (P2025, update or delete of a missing record).
  - `ResourcesNotFoundError` (a `NotFoundError`) and `ResourcesInUseError` (a `ConflictError`): the bulk-delete use cases, when some id does not exist or is still referenced; the body also carries `ids`, the ids that stopped the call.
  - `ConflictError`: uniqueness checks in create/update use cases, and `prismaCall` (P2002 unique violation, P2003 foreign-key violation).
  - `BadRequestError`: the fund-transaction create/update use cases, and `errorHandler` for malformed JSON bodies.
  - `PayloadTooLargeError`: `errorHandler`, for a JSON body above the body parser's limit.
- [`errorHandler`](../src/shared/http/middlewares/error-handlers.middleware.ts) logs `app_error` and responds `err.statusCode` with `{ message, code }`.  A `ResourcesNotFoundError` or `ResourcesInUseError` adds `ids` to the body.

### Body parser errors

- `express.json()` raises errors that are not `AppError`s but carry a `type`. `errorHandler` translates two of them before the `AppError` branch:
  - `entity.parse.failed` (malformed JSON) → `400 { message: 'Malformed JSON body', code: 'BAD_REQUEST' }`;
  - `entity.too.large` → `413 { message: 'Payload too large', code: 'PAYLOAD_TOO_LARGE' }`.
- The parser's own message is not returned, because it can echo part of the body.
- Other parser errors (e.g. unsupported charset or encoding) are still unexpected errors (500).

### Prisma errors

- `prismaCall` translates `P2002` and `P2003` to `ConflictError` (409) and `P2025` to `NotFoundError` (404). `P2003` includes the ledger-scoped composite keys ([Section 7](#7-data-and-persistence)).
- All other Prisma errors reach `errorHandler` as non-`AppError` errors.

### Unexpected errors

- Any non-`AppError` is logged as `unhandled_error`, with the error name, message and stack.
- Response: `500 { message: 'Internal server error' }`.
- This includes Prisma errors other than P2002/P2003/P2025 and body parser errors other than the two above. A network failure of the `fetch` call in `AuthService` is not unexpected: it becomes `503 AUTH_API_UNAVAILABLE`.

Use cases for update and delete do not check that the record exists before calling the repository; the 404 for a missing record comes from `prismaCall` (P2025).

### Logging and the request id

Everything that is logged goes through `logger` ([`src/shared/logging/logger.ts`](../src/shared/logging/logger.ts)), which writes **one JSON object per line** with `console.info`, `console.warn` or `console.error`, so CloudWatch Logs Insights can filter and group by field. The lines the application writes:

| `event` | Level | Written by | Fields besides `time`, `level`, `event` and `requestId` |
|---|---|---|---|
| `http_request` | info | `accessLogMiddleware`, when the response finishes | `method`, `path` (no query string), `status`, `durationMs` |
| `app_error` | warn | `errorHandler`, for an `AppError` | `status`, `code`, `message`, `method`, `path` |
| `unhandled_error` | error | `errorHandler`, for anything else (the response is 500) | `method`, `path`, `errorName`, `errorMessage`, `stack` |
| `unique_constraint_violation` | warn | `prismaCall` | `model`, `fields`, never the values |
| `auth_api_unreachable` | error | `AuthService`, when the `fetch` fails (timeout, DNS, refused) | `path`, `error` (the message, without headers or bodies) |
| `auth_api_failed` | error | `AuthService`, for a 5xx or `CLIENT_INVALID` from auth-api | `path`, `status`, `code` |

The **request id** is set by `requestIdMiddleware` ([Section 4](#4-request-lifecycle)) and returned in the `x-request-id` header of every response. It reaches code that has no `req` through an `AsyncLocalStorage` ([`request-context.ts`](../src/shared/logging/request-context.ts)): `logger` reads it, so `prismaCall` and `AuthService` log the id of the request without receiving it. Two places pass it explicitly, because the context is not started yet or not reachable there: the access log (a `finish` listener) and `errorHandler` (a body parser error happens before the context starts). The id is not sent to auth-api.

Rules: use `logger`, never `console` directly; log events and fields, not sentences; never log a header, a body, a query string, a token, a key or a connection string.

---

## 10. Authentication and Security Boundary

Every request to `app` passes the API key check. Every route except the session routes also passes the Bearer token check, in this order. `/docs` is outside `app`: it is served only by the local server (`local.ts`) and is public there.

The user is authenticated by the authentication API (auth-api), which manager-api calls as a Client with its own API key (`AUTH_API_KEY`). There are two different keys: `API_KEY` is checked by manager-api on its callers; `AUTH_API_KEY` is sent by manager-api to auth-api.

1. **API key.** [`apiKeyMiddleware`](../src/shared/http/middlewares/api-key.middleware.ts) requires the `x-api-key` header to equal `API_KEY`, compared with `crypto.timingSafeEqual`.
2. **Session routes** (`POST /v1/api/auth/exchange-code`, `/refresh`, `/logout`, `/logout-all`). The `auth` module relays them to auth-api through `AuthService`, which adds `x-api-key: AUTH_API_KEY` (and `x-client-secret` on the code exchange when `AUTH_CLIENT_SECRET` is set). They need only `API_KEY`, because the user has no token yet. The login itself is the Google flow of auth-api: the frontend sends the browser to auth-api, keeps the PKCE verifier and the state, and calls `exchange-code` with the `code` it receives. manager-api does not interpret, store or log tokens. The device of the user comes from the `x-end-user-ip` and `x-end-user-agent` headers of the frontend and is forwarded as reported.
3. **Bearer token.** [`authMiddleware`](../src/shared/http/middlewares/auth.middleware.ts) delegates to [`AuthService`](../src/services/auth/auth.service.ts), which:
   - requires `Authorization: Bearer <token>`;
   - calls `POST ${env.authApiBaseUrl}/auth/validate` with `x-api-key: AUTH_API_KEY` and the Bearer token (`env.authApiBaseUrl` comes from `AUTH_API_URL` and includes `/v1/api`);
   - relays a refusal of auth-api with its status and code (`UpstreamAuthError`);
   - has a timeout (`AUTH_API_TIMEOUT_MS`, default 5000) and no caching.

**Errors from auth-api.** `AuthService` turns a failed call into an `UpstreamAuthError`, which `errorHandler` answers as `{ message, code }` with the status of auth-api, plus `Retry-After` when auth-api sent one (429).

| auth-api answer | manager-api answer |
|---|---|
| `401` `AUTH_TOKEN_EXPIRED` | `401` `AUTH_TOKEN_EXPIRED`: the frontend should refresh |
| `401` `AUTH_TOKEN_INVALID`, `AUTH_SESSION_REVOKED`, `AUTH_CODE_INVALID` | same status and code: the user must log in again |
| `403` `CLIENT_DISABLED`, `MEMBERSHIP_NOT_FOUND`, `MEMBERSHIP_BLOCKED` | same status and code: the user has no access |
| `429` `RATE_LIMITED` | same, with `Retry-After` |
| `400` | `400` `BAD_REQUEST` |
| `5xx`, not JSON, timeout, network failure, or `401` `CLIENT_INVALID` | `503` `AUTH_API_UNAVAILABLE` |

`CLIENT_INVALID` means `AUTH_API_KEY` or `AUTH_CLIENT_SECRET` is wrong, which the user cannot fix and must not look like an expired session, so it becomes a `503` and is logged as `auth_api_failed`. A `503` is not a session problem: the frontend must not log the user out.

**Identity and authorization:**
- **Decision: manager-api is single-user for now** ([issue #19](https://github.com/HenriqueVon/manager-api/issues/19)). Authentication only establishes that the caller is allowed to use the API; there is no data ownership.
- The response body of the validation call is not read: user, roles and permissions are not attached to the request. This is intended for now (no `req.auth`).
- No authorization check exists: any request that passes both checks can access every ledger and every resource. This is intended under the single-user decision. Supporting multiple users would require a new decision.
- Who can log in is decided in auth-api: the Client needs an `ACTIVE` membership for the user. With `allowRegistration` on in auth-api, any Google account could create one and reach every ledger. Keep it off and invite the user.

**Configuration:**
- [`config/env.ts`](../src/config/env.ts) validates every variable with a Zod schema at module load. `DATABASE_URL`, `API_KEY`, `AUTH_API_URL` (an http or https URL) and `AUTH_API_KEY` are required. A missing or invalid value throws one error that lists every problem, never the values. An empty value counts as not set.
- `AUTH_CLIENT_SECRET` is optional (only for a confidential Client) and `AUTH_API_TIMEOUT_MS` defaults to 5000 (a positive integer).
- `PORT` defaults to 3000 (1 to 65535), `NODE_ENV` to `development` (only `development`, `test` or `production`), `DB_POOL_MAX` to 2 (1 to 20) and `DOCS_ENABLED` to `false` (only `true` or `false`, exposed as a boolean).
- [`serverless.yml`](../serverless.yml) forwards `NODE_ENV`, `DATABASE_URL`, `API_KEY`, `AUTH_API_URL`, `AUTH_API_KEY`, `AUTH_CLIENT_SECRET` and `AUTH_API_TIMEOUT_MS` to the Lambda environment, and the deploy jobs set `NODE_ENV` and take `DATABASE_URL`, `API_KEY`, `AUTH_API_URL`, `AUTH_API_KEY` and `AUTH_CLIENT_SECRET` from GitHub secrets (`AUTH_API_TIMEOUT_MS` keeps the default of `serverless.yml`).

### Limits of the keys and how to rotate them

`API_KEY` is a static shared secret. It is enough to keep out callers that do not know it, and nothing more:

- **It identifies no one.** The API cannot tell who called, only that the caller knew the key. Identity comes from the Bearer token; under the single-user decision above, nothing else is checked.
- **One key for every caller.** Changing it affects all callers at once.
- **It must stay secret.** Anything that runs in a browser or a mobile app can be read by its user, so a front end must not hold `API_KEY`; the calls go through a backend.
- **No browser support.** The app sets no CORS headers and no security headers (such as those of `helmet`), because it is called server to server.
- **No rate limit per caller.** The throttle of the gateway is global ([SERVERLESS.md](SERVERLESS.md#concurrency-and-throttling)); one caller can use the whole budget.
- **A leaked key removes the first of the two checks.** Until it is rotated, the Bearer token is the only protection of the routes behind it, and the session routes (`/auth/*`) have none other.
- **No expiry and no automatic rotation.**

The application accepts exactly one `API_KEY`, so a rotation has a short window in which callers that have not changed yet get `403`:

1. Generate a new key (`node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`).
2. Update the `API_KEY` secret in the GitHub environment (`dev` or `prd`) and run the deploy workflow, which redeploys the function with the new value.
3. Update every caller at the same moment, and watch the `http_request` lines with status `403` until they stop.

`AUTH_API_KEY` and `AUTH_CLIENT_SECRET` belong to the Client of this API in auth-api: the new value is issued there, then the GitHub secret is updated and the function redeployed. Until both sides match, requests fail with `503` `AUTH_API_UNAVAILABLE` (`CLIENT_INVALID`, logged as `auth_api_failed`).

If the window of a rotation is not acceptable, accepting a second `API_KEY` during it is a change to a security control: treat it as a decision, not as a task.

---

## 11. OpenAPI Documentation

- **Zod extension.** [`config/zod-openapi.ts`](../src/config/zod-openapi.ts) calls `extendZodWithOpenApi(z)`. It is imported first in `app.ts` and is a Vitest setup file.
- **Registry.** [`docs/openapi/registry.ts`](../src/docs/openapi/registry.ts) exports a single `OpenAPIRegistry` and registers two security schemes: `ApiKeyAuth` (header `x-api-key`) and `BearerAuth` (HTTP bearer, JWT).
- **Error schemas.** [`shared/schemas/error-response.schema.ts`](../src/shared/schemas/error-response.schema.ts) defines the three error bodies the runtime produces: `appErrorResponseSchema` (`{ message, code }`), `validationErrorResponseSchema` (`{ message, errors, issues }`) and `internalErrorResponseSchema` (`{ message: 'Internal server error' }`).
- **Shared responses.** [`docs/openapi/responses.ts`](../src/docs/openapi/responses.ts) registers those schemas as components and registers ten response components: `ValidationError` (400), `ValidationOrBusinessRuleError` (400, fund transactions), `Unauthorized` (401), `Forbidden` (403), `NotFound` (404), `Conflict` (409), `PayloadTooLarge` (413), `TooManyRequests` (429, with `Retry-After`), `InternalError` (500) and `ServiceUnavailable` (503). It exports:
  - `responseRef(name)`, a `$ref` to one of those components;
  - `globalErrorResponses`, the 401/403/413/500/503 responses produced by the global middlewares.
- **Response schemas.** Each module's `<x>.schema.ts` describes the Prisma model as serialized to JSON, using the primitives in [`shared/schemas/output.schema.ts`](../src/shared/schemas/output.schema.ts):
  - `decimalString` for `Decimal` columns (Prisma serializes them as strings);
  - `dateTimeString` for `DateTime` columns (ISO 8601 date-time).

  Entity and list-response schemas are named with `.openapi('<X>')` / `.openapi('List<X>Response')`, so they become components automatically.
- **Module files.** Each `<module>.openapi.ts`:
  - registers the create and update input schemas with `openApiRegistry.register(...)` and uses the **returned** schema, so request bodies reference the components. The update input adds `minProperties: 1` to document the "at least one field" rule;
  - defines one entity example and one input example;
  - calls `registerPath` for the five operations. Error responses use `responseRef(...)` plus `...globalErrorResponses`. 409 is documented on create/update of models with a unique constraint or with foreign keys, and on delete of models referenced by other models.
  - [`docs/openapi/modules.ts`](../src/docs/openapi/modules.ts) imports all of them for their side effects.
- **Tags.** [`docs/openapi/tags.ts`](../src/docs/openapi/tags.ts) defines one tag per module.
- **Document generation.**
  - [`docs/openapi/document.ts`](../src/docs/openapi/document.ts) builds an OpenAPI 3.0.0 document with `OpenApiGeneratorV3`.
  - The single server is `http://localhost:${PORT}/v1/api`.
  - Global security is a single requirement with both `ApiKeyAuth` and `BearerAuth` (both are required). The four `Auth` operations override it with `ApiKeyAuth` only.
- **Swagger UI.**
  - [`docs/openapi/openapi.routes.ts`](../src/docs/openapi/openapi.routes.ts) serves `GET /docs/openapi.json` plus Swagger UI at `/docs`.
  - The document is generated on the **first request** to `/docs` and then reused.
  - Only [`local.ts`](../src/local.ts) imports this router, and mounts it only when docs are enabled (see [Section 4](#4-request-lifecycle)). `app.ts` and `handler.ts` do not import any documentation module, so the docs code is not part of the Lambda bundle (`npm run offline`, which uses `handler.ts`, does not serve `/docs` either). The `zod-to-openapi` library itself is still loaded, because the response schemas imported by the routes use `.openapi()`.
- **Tests.** The `src/docs/openapi/__tests__/` specs check the document against the runtime (see [Section 12](#12-testing-architecture)).

**Known limitations of the documentation:**
- Response schema nullability is written by hand and not checked by the tests, because the Prisma 7 DMMF exposed by `@prisma/client` does not include whether a field is optional.
- `.strict()` on query schemas (unknown query parameters → 400) cannot be expressed for OpenAPI 3.0 parameters.
- The generated `offset` query parameter is marked `nullable: true` although the schema does not accept `null`.
- `BearerAuth` declares `bearerFormat: 'JWT'`; the runtime does not check the token format.

---

## 12. Testing Architecture

Configuration:
- Vitest ([`vitest.config.ts`](../vitest.config.ts)) with `globals: true`, `environment: 'node'`, `clearMocks: true`.
- Setup files: `config/zod-openapi.ts` and `test/setup.ts` (`reflect-metadata` and test values for the required environment variables).
- `*.integration.spec.ts` files are excluded from this config; they run with [`vitest.integration.config.ts`](../vitest.integration.config.ts) (see [Integration tests](#integration-tests-9-files)).
- Vitest aliases are defined for `@modules`, `@services`, `@shared`, `@config` and `@docs`.

There are 94 unit spec files, which `npm run test:run` runs, and 9 integration specs (below): 60 use case specs and 20 route specs co-located in each module's `__tests__/` folder, and 14 more for `env.ts`, `AuthService`, `prismaCall`, the logging and the global middlewares, the app, and the OpenAPI documentation.

### Use case unit tests (60 files)

- Each test builds a hand-written repository mock and instantiates the use case directly with `new`, without the DI container:
  ```ts
  repo = { findByName: vi.fn(), create: vi.fn() } as unknown as ILedgerRepository;
  sut = new CreateLedgerUseCase(repo);
  ```
- They assert repository call arguments, returned values and thrown errors. Errors are asserted either by class or by message, depending on the file.
- Seven modules have the six specs of a CRUD module (create, get by id, list, update, delete and bulk delete). `financial-entry` has 11 specs, `auth` 4 and `financial-currency` 3.

### Route validation tests (20 files)

- Each `<module>.routes.spec.ts` mounts the module router on a fresh `express()` app.
- It replaces `controllerAdapter` with `vi.mock('@shared/http/controller.adapter', ...)`, which returns a stub that records the request and responds 200.
- These tests cover Zod validation (400 responses, strict schemas, coercion, transforms) and route wiring.
- They do not execute controllers.

### `prismaCall` test (1 file)

- [`prisma-call.spec.ts`](../src/shared/database/prisma/__tests__/prisma-call.spec.ts) checks the P2002 → `ConflictError`, P2003 → `ConflictError` and P2025 → `NotFoundError` translations and that other errors are rethrown unchanged.

### Logging and global middleware tests

| Spec | What it checks |
|---|---|
| [`logger.spec.ts`](../src/shared/logging/__tests__/logger.spec.ts) | One JSON line per call on the console method of its level, the request id from the context, across awaits and apart for concurrent requests. |
| [`request-id.middleware.spec.ts`](../src/shared/http/middlewares/__tests__/request-id.middleware.spec.ts) | A new UUID, a valid caller `x-request-id` kept, an invalid one ignored, and the API Gateway id preferred. |
| [`access-log.middleware.spec.ts`](../src/shared/http/middlewares/__tests__/access-log.middleware.spec.ts) | One `http_request` line per response, with the real status, and no query string. |
| [`request-container.middleware.spec.ts`](../src/shared/http/middlewares/__tests__/request-container.middleware.spec.ts) | The child container, and the request id reachable from the context after the body parser and awaits. |
| [`app.logging.spec.ts`](../src/__tests__/app.logging.spec.ts) | The `x-request-id` header on every kind of response, the same id on the access and error lines, and no API key, header value or query string in the logs. |

### Integration tests (9 files)

`npm run test:integration` runs the `*.integration.spec.ts` files with [`vitest.integration.config.ts`](../vitest.integration.config.ts), against the real PostgreSQL of `TEST_DATABASE_URL`. The CI job `integration` provides one in a service container; the repository has no local database setup.

- [`src/test/integration/`](../src/test/integration): `test-database.ts` refuses a database whose name does not end with `_test`, because the tests delete every row; `setup.ts` points `DATABASE_URL` at it before `env.ts` loads; `global-setup.ts` runs `prisma migrate deploy` once and then `prisma migrate diff --exit-code` against `schema.prisma`, so a schema change without its migration fails before any test; `database.ts` has `resetDatabase()` (`TRUNCATE` of every table except `_prisma_migrations`), which each spec calls in `beforeEach`.
- The spec files share one database and run one at a time (`fileParallelism: false`).

| Spec | What it checks |
|---|---|
| [`ledger.repository.integration.spec.ts`](../src/modules/ledger/__tests__/ledger.repository.integration.spec.ts) | `prismaCall` against real Prisma errors: unique name → `ConflictError` with the `unique_constraint_violation` log (model and fields, never the values), P2025 → `NotFoundError`, delete of a ledger in use (`Restrict`) → `ConflictError`. Also the column limit, order with the id tie-breaker, pagination, search, `findIdsInUse` and `deleteMany`. |
| [`financial-entry.repository.integration.spec.ts`](../src/modules/financial/financial-entry/__tests__/financial-entry.repository.integration.spec.ts) | The ledger-scoped composite foreign keys (a fund or category of another ledger is refused), `createMany` storing all or nothing, `Decimal` sums of `summarize`, `summarizeByMonth`, `summarizeByCategory` and `summarizeAging` (band limits included), `payMany` changing nothing when an id is missing or paid, the due date range, the search and the pagination. |
| [`financial-currency.repository.integration.spec.ts`](../src/modules/financial/financial-currency/__tests__/financial-currency.repository.integration.spec.ts) | Unique name, the column limits, order and pagination, the 100 cap, and a currency kept by a fund or a bank account (`Restrict`). |
| [`financial-description.repository.integration.spec.ts`](../src/modules/financial/financial-description/__tests__/financial-description.repository.integration.spec.ts) | Unique description, the search, the order with the id tie-breaker, and a description kept by an entry or a fund transaction. |
| [`financial-payment-method.repository.integration.spec.ts`](../src/modules/financial/financial-payment-method/__tests__/financial-payment-method.repository.integration.spec.ts) | Unique name, the column limit, order, pagination and the 100 cap. |
| [`financial-bank-account.repository.integration.spec.ts`](../src/modules/financial/financial-bank-account/__tests__/financial-bank-account.repository.integration.spec.ts) | Unique name, foreign keys to the ledger and the currency (`Restrict`), the `Decimal` balance, the filters, and an account kept by a fund transaction. |
| [`financial-fund.repository.integration.spec.ts`](../src/modules/financial/financial-fund/__tests__/financial-fund.repository.integration.spec.ts) | Name unique only inside a ledger, the foreign keys, a fund with entries refusing to change ledger, the `Decimal` balance, and a fund kept by an entry or a fund transaction. |
| [`financial-category.repository.integration.spec.ts`](../src/modules/financial/financial-category/__tests__/financial-category.repository.integration.spec.ts) | The hierarchy with its ledger-scoped composite foreign key (a parent of another ledger is refused), the unique name under a parent, the `CHECK` against a category being its own parent, the search and the order, and a category kept by a child, an entry or a fund transaction. One test records the known gap: duplicate root names are not blocked ([Section 15](#15-known-architectural-inconsistencies)). |
| [`financial-fund-transaction.repository.integration.spec.ts`](../src/modules/financial/financial-fund-transaction/__tests__/financial-fund-transaction.repository.integration.spec.ts) | The three ledger-scoped composite foreign keys (fund, category and bank account), the `Decimal` amounts, the date column and its range filter (an exact date wins), the filters and the pagination with the id tie-breaker. |

Every repository has an integration spec.

### OpenAPI tests (3 files)

Located in [`src/docs/openapi/__tests__/`](../src/docs/openapi/__tests__). Required environment variables are set by [`src/test/setup.ts`](../src/test/setup.ts), which Vitest runs before every spec.

| Spec | What it checks |
|---|---|
| `openapi-document.spec.ts` | Every Express route mounted by `routes.ts` is documented, and vice versa. Each method uses the conventional success status. Security requires both schemes. Every operation documents 400/401/403/500 (and 404 when it has `{id}`) through shared response components, and 409 wherever a foreign key can be violated (derived from `Prisma.dmmf`). Every `$ref` resolves, no component is unused, `operationId`s are unique, path params and tags are declared. Each response schema has exactly the fields of its Prisma model, with the JSON type of each Prisma type. |
| `openapi-errors.spec.ts` | The bodies produced by the real `validateRequest`, `apiKeyMiddleware` and `errorHandler` (validation error, each `AppError` subclass, unexpected error) match the documented error schemas. |
| `openapi-contract.spec.ts` | Every documented operation runs through the real routes, validation, controllers and use cases, with each repository token registered as a mock that returns a Prisma-like record (`Prisma.Decimal`, `Date`) built from the documented example. The response must use the documented success status and match the documented example and response schema. |

The contract spec keeps an explicit table of modules (model, repository token, path, response schemas).

### Layers without tests

- `controllerAdapter` error paths, and controllers beyond the success paths exercised by the contract spec.
- The order of the whole global middleware chain is covered only in parts: request id and access log by `app.logging.spec.ts`; API key, session routes and authentication by `app.auth.spec.ts`; API key and error handler by `openapi-errors.spec.ts`.
- The external authentication API itself: `AuthService` is tested with a mocked `fetch`, never against a real auth-api.
- DI container registrations (`shared/container/index.ts`).
- End-to-end requests through the full middleware chain (only the authentication order is covered, by `app.auth.spec.ts`).

No coverage tool is configured in `package.json`. CI runs `npm run test:run` in the `validate` job and `npm run test:integration` in the `integration` job.

---

## 13. Architectural Invariants

These rules hold in **every** module without exception in the current code.

1. **Module file set.** Every module contains the same set of source files (routes, controller, openapi, `dtos/`, `schemas/`, `usecases/`, `repositories/` with interface, implementation and token) and a `__tests__/<module>.routes.spec.ts`.
2. **Route shape.** Every module router defines the same five endpoints, each composed as `validateRequest(...)` → `controllerAdapter(Controller, method)`.
3. **Controllers depend only on use cases.** Controllers import only `express`, `tsyringe` and their module's use cases, and inject exactly the five use case classes.
4. **One repository per use case.** All 45 use cases have exactly one `@inject`, a repository token, and a single public method `execute`.
5. **Only repositories access the database.** The `prisma` client is imported only by the nine repository implementations. Only `FinancialEntryRepository` (`createMany`, `payMany`) and `FinancialFundTransactionRepository` (`create`, `update`, `delete`, `deleteMany`) use `$transaction`; raw SQL is used only by the latter.
6. **Writes go through `prismaCall`; reads do not.** Each repository wraps exactly `create`, `update` and `delete`.
7. **Module DTO files are `z.infer` of module schemas.**
8. **No module imports another module.**
9. **Responses are Prisma records without mapping.** Single records, `{ items, total }` for lists, and an empty 204 for deletes.
10. **Path `:id` is validated as a CUID** with the shared `idParamsSchema`.
11. **Central registration.** Every module is registered in [`shared/container/index.ts`](../src/shared/container/index.ts), [`routes.ts`](../src/routes.ts), [`docs/openapi/modules.ts`](../src/docs/openapi/modules.ts) and [`docs/openapi/tags.ts`](../src/docs/openapi/tags.ts).
12. **Every DB unique constraint has a use case pre-check** that throws `ConflictError`.
13. **Pagination defaults.** `limit` defaults to 20 and is capped at 100 in every repository; list query schemas cap `limit` at 100 and use `.strict()`.
14. **Create schemas use `.strict()`; update schemas require at least one field.**
15. **Among use cases, `NotFoundError` is thrown only by get-by-id use cases**, and every get-by-id use case throws it when the record is missing. Outside use cases, `prismaCall` throws it for P2025.
16. **Repository tokens** are string constants of the form `'<Name>Repository' as const`, and every repository is registered with `registerSingleton`.
17. **Style rules are enforced by ESLint** ([`eslint.config.mjs`](../eslint.config.mjs)), e.g., aligned `key-spacing`, single quotes and 2-space indentation. CI runs lint.
18. **Test strategy.** All use case specs instantiate the use case with `new` and a hand-written mock. All route specs mock `controllerAdapter`.

---

## 14. Strong Conventions

These are followed by most applicable modules but have at least one exception.

| Convention | Followed by | Exception |
|---|---|---|
| Unique business keys are normalized with `trim().toUpperCase()` before checking and persisting | 7/7 modules with a unique key normalize the checked value; update persists the normalized value in 7/7 | `CreateFinancialCategoryUseCase` persists the original `input.name` |
| Update uniqueness check ignores the record being updated (`id !== id`) | 7/7 modules with a unique key | Two forms: `existing.id !== id` (5 modules) and `items[0].id !== id` (fund, category) |
| Unique lookup by dedicated finder (`findByName` / `findByDescription`) | 5 modules with single-column uniqueness | Composite keys (fund, category) use `findMany(..., { limit: 1 })` |
| Update schemas use `.strict()` | 8/9 | `updateLedgerSchema` |
| Controllers import use cases via `./usecases` | 8/9 | `ledger.controller.ts` imports `./usecases/index` |
| Every use case file has a unit test | 7/9 CRUD modules | `financial-currency` (3 specs for 6 use cases), `financial-entry` (11 for 13) |
| Spec files import `reflect-metadata` explicitly (redundant with setup) | 38/60 use case specs | 22 specs |

Patterns that appear in **only one or two modules**, and are therefore not conventions:
- A business rule beyond uniqueness: only the fund-transaction create/update use cases (credit XOR debit).
- Date transforms: entries and fund transactions, with different implementations.

---

## 15. Known Architectural Inconsistencies

Listed factually. No fixes are proposed in this document.

**Data and validation**
1. `CreateFinancialCategoryUseCase` checks uniqueness with the normalized name but persists the non-normalized name. `UpdateFinancialCategoryUseCase` persists the normalized name. The create unit test asserts the non-normalized persistence.
2. In the fund and category update use cases, the uniqueness filter uses `input.ledgerId` / `input.parentCategoryId`. When these are not in the request body they are `undefined`, Prisma ignores them, and the check spans all ledgers or parents. The same applies to category create when `parentCategoryId` is omitted.
3. The category unique index `(ledger_id, parent_category_id, name)` does not use `NULLS NOT DISTINCT`. Under PostgreSQL defaults it does not prevent duplicate root categories (`parent_category_id IS NULL`).
4. The fund-transaction update use case validates the credit/debit rule only when both amounts are present in the request.
5. `additionalDescription` is optional in the entry schemas but still required in the fund-transaction create schema, while the column is nullable.
6. `updateLedgerSchema` lacks `.strict()`, so unknown keys are stripped instead of rejected.

**Dependency injection and wiring**

7. The per-request child container has no scoped registrations, so it provides no per-request isolation.
8. The Prisma client and configuration are outside the DI container, and `authMiddleware` creates `AuthService` with `new`.
9. The composition root lives in `src/shared/` and imports every module.

**Runtime behavior**

10. `GET /health` is registered after `errorHandler` and behind the API key and authentication middleware.
11. The session routes (`/v1/api/auth/*`) are the only routes that do not require a Bearer token. They are mounted in `app.ts` through the named export `authRoutes` of `routes.ts`, not through the default router.

**Code-level oddities**

12. All nine get-by-id use cases declare `Promise<X | null>` but never return `null`.
13. `exists()` is declared and implemented in all repositories but is never called by application code (the OpenAPI contract spec only mocks it). `IdParamsDto` is declared but unused.
14. The lists that do not filter (currencies, payment methods, bank accounts and funds) pass empty filters, so the `findMany` filter support of their repositories is not reachable through the HTTP API.
15. `package.json` lists the npm package `crypto` as a dependency, while the code imports `crypto` (resolved to the Node built-in). `typescript-eslint` is listed under `dependencies`.
16. The repository `README.md` contains only the project title.

---

## 16. Architectural Classification

### What the architecture is

**Modular monolith.**
- One deployable unit (a single Lambda, one Express app, one database schema).
- Code is split into nine feature modules that never import each other.
- Modules are coupled only through the shared database schema and central registration files.

**Layered architecture by feature.**
- Inside every module the same layers appear in the same order: route → validation → controller → use case → repository → Prisma.
- Each layer depends only on the next one (invariants 2–6).
- Layering is per module (vertical slices with internal layers), not global horizontal folders.

**Repository pattern.**
- All data access goes through a repository interface and its Prisma implementation, selected by a DI token.
- No other code touches Prisma (invariant 5).

**Use case / application service pattern.**
- Every operation is a dedicated class with a single `execute()` method, injected into the controller.
- Most use cases are thin: list, get-by-id and delete delegate directly, and entry create/update are pass-through.
- Logic is limited to name normalization, uniqueness checks and one credit/debit rule.

### Why it is not pure Clean Architecture

- There is no entity or domain layer; Prisma-generated types serve as entities.
- Use cases and repository interfaces depend on `@prisma/client` types (36 of 45 use cases import them) and on DTOs inferred from HTTP validation schemas. The inner layers therefore depend on framework and delivery details.
- The composition root resides in `shared/` and depends on all modules.

### Why it is not pure Hexagonal (Ports and Adapters)

- Only the outbound side has ports (repository interfaces).
- There are no inbound ports: controllers depend on concrete use case classes.
- The ports are shaped by the ORM (Prisma types as parameters and return values).
- Other infrastructure (authentication HTTP call, Prisma client, configuration) is used directly, not through ports.

### Why it is not DDD

- There are no aggregates, value objects, domain services, domain events or repositories per aggregate.
- Models are anemic Prisma records.
- Cross-entity rules are not modeled in code: ledger consistency between related records is enforced only by database constraints, and balances are changed only by the create, update and delete of a fund transaction, inside a database transaction.
- The domain vocabulary appears in names only.

---

## 17. Adding a New Module — Architectural Checklist

The structural steps the existing pattern currently requires. Use an existing module (e.g., [`financial-fund`](../src/modules/financial/financial-fund)) as the reference.

**Persistence**
- [ ] Add the model (and enums, if any) to [`schema.prisma`](../src/services/database/prisma/schema.prisma) and create a migration in [`migrations/`](../src/services/database/prisma/migrations). Run `prisma generate`.
- [ ] If the model is ledger-scoped and references another ledger-scoped model, use a composite relation `fields: [<x>Id, ledgerId], references: [id, ledgerId]` with `onDelete: Restrict, onUpdate: Restrict`. The referenced model needs `@@unique([id, ledgerId])`.

**Module files** (under `src/modules/...`)
- [ ] `schemas/`: `create-<m>.schema.ts` (`.strict()`), `update-<m>.schema.ts` (optional fields, `.strict()`, at-least-one-field `refine`), `list-<m>-query.schema.ts` (`limit`/`offset`/`orderBy` enum/`orderDirection`, `.strict()`), `<m>.schema.ts` (every Prisma model field with its JSON type — `decimalString`, `dateTimeString`, `.nullable()` for optional columns — and `.openapi('<M>')`), `list-<m>-response.schema.ts` (`paginatedResponseSchema(...).openapi('List<M>Response')`), `index.ts`.
- [ ] `dtos/`: `create-<m>.dto.ts` and `update-<m>.dto.ts` as `z.infer<...>`, plus `index.ts`.
- [ ] `repositories/<m>.tokens.ts`: `export const <M>_REPOSITORY = '<Name>Repository' as const;`.
- [ ] `repositories/i<m>.repository.ts`: `create`, `findById`, `findMany`, `update`, `delete`, `exists`, plus a finder for any unique column.
- [ ] `repositories/<m>.repository.ts`: `@injectable()` implementation using `prisma`, with `prismaCall` around `create`/`update`/`delete` and the standard pagination in `findMany`.
- [ ] `usecases/`: `create`, `update`, `list`, `get-by-id`, `delete` use cases (`@injectable()`, `@inject(<M>_REPOSITORY)`, `execute()`), plus `index.ts`. Add a uniqueness pre-check for each DB unique constraint.
- [ ] `<m>.controller.ts`: `@injectable()`, inject the five use cases, same five methods and status codes as existing controllers.
- [ ] `<m>.routes.ts`: five routes with `validateRequest` (use `idParamsSchema` for `:id`) and `controllerAdapter`.
- [ ] `<m>.openapi.ts`: register the create/update input schemas (using the returned schemas), one entity example and one input example, and the five paths with `responseRef(...)` and `...globalErrorResponses` from `docs/openapi/responses.ts`. Document 409 on create/update if the model has a unique constraint or foreign keys, and on delete if other models reference it (`openapi-document.spec.ts` checks the foreign-key cases).

**Central registration**
- [ ] Register the repository in [`src/shared/container/index.ts`](../src/shared/container/index.ts) with `container.registerSingleton<I...>(TOKEN, Impl)`.
- [ ] Mount the router in [`src/routes.ts`](../src/routes.ts) under `/v1/api/...`. If the path is a prefix of, or is prefixed by, another module's path, check mount order (see `/financial/funds/transactions` before `/financial/funds`).
- [ ] Import `<m>.openapi.ts` in [`src/docs/openapi/modules.ts`](../src/docs/openapi/modules.ts).
- [ ] Add a tag in [`src/docs/openapi/tags.ts`](../src/docs/openapi/tags.ts).

**Tests**
- [ ] `__tests__/<m>.routes.spec.ts`: mount the router on a fresh Express app with `controllerAdapter` mocked, and cover validation.
- [ ] `__tests__/usecases/*.usecase.spec.ts`: instantiate each use case with `new` and a hand-written repository mock.
- [ ] Add the module to the `modules` table in [`openapi-contract.spec.ts`](../src/docs/openapi/__tests__/openapi-contract.spec.ts). The other OpenAPI specs pick up new routes and Prisma models automatically.

**Verification** (as run in CI)
- [ ] `npm run lint`, `npm run check:ts`, `npm run test:run`.
