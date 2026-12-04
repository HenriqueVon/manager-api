# Data Model

Every table, column, constraint and enum of the database, as the code has them today. The schema is [`schema.prisma`](../src/services/database/prisma/schema.prisma) and the migrations are next to it; this document is the reading version. For what the tables mean and which rules the API enforces, see [DOMAIN.md](DOMAIN.md).

[`docs-coverage.spec.ts`](../src/__tests__/docs-coverage.spec.ts) fails when a model, a column or an enum value is missing here. What each row says is reviewed by hand, so update this file in the same change as `schema.prisma` and its migration.

## Conventions

- Database: PostgreSQL.
- Tables are plural snake_case (`@@map`) and multi-word columns are snake_case (`@map`).
- Every table has `id` (cuid), `created_at` and `updated_at`.
- Timestamps are `timestamp(3)` without time zone; `transaction_date` is a `date`. Money columns are `Decimal(18,2)`, which Prisma returns as strings.
- A "Null" of `yes` means the column accepts `NULL`.
- A table that belongs to a ledger has `ledger_id`. A fund, category or bank account that other records reference also has a unique key on `(id, ledger_id)`: it is the target of the composite foreign keys below, which keep a record in the same ledger as everything it references.
- The only CHECK constraint is in the migration `add_category_no_self_parent_check` (see `financial_categories`); Prisma cannot declare it.

## Foreign keys

| Kind | Behavior |
| --- | --- |
| Single column (`ledger_id`, `financial_currency_id`, `financial_description_id`) | `ON DELETE RESTRICT ON UPDATE CASCADE`: a ledger, currency or description in use cannot be deleted. |
| Composite on `(<reference>_id, ledger_id)` | `ON DELETE RESTRICT ON UPDATE RESTRICT`: the referenced fund, category or bank account must exist in the same ledger, and cannot be moved to another ledger while it is referenced. Added by the migration `add_ledger_scoped_foreign_keys` in place of the single-column keys. |

## Enums

| Enum | Values | Used by |
| --- | --- | --- |
| `LedgerType` | `FIAT`, `CRYPTO`, `MIXED` | `ledgers.type` |
| `FinancialBankAccountType` | `PERSONAL`, `BUSINESS` | `financial_bank_accounts.type` |
| `FinancialCategoryType` | `INCOME`, `EXPENSE`, `INCOME_EXPENSE` | `financial_categories.type` |
| `FinancialEntryType` | `PAYABLE`, `RECEIVABLE` | `financial_entries.type` |

## Tables

### `Ledger` (`ledgers`)

| Field | Column | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- | --- |
| `id` | `id` | text | no | `cuid()` | primary key |
| `name` | `name` | VarChar(100) | no |  | unique |
| `type` | `type` | enum `LedgerType` | no |  |  |
| `createdAt` | `created_at` | timestamp(3) | no | `now()` |  |
| `updatedAt` | `updated_at` | timestamp(3) | no |  |  |

Constraints and indexes:

- unique on `name`

### `FinancialCurrency` (`financial_currencies`)

| Field | Column | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- | --- |
| `id` | `id` | text | no | `cuid()` | primary key |
| `name` | `name` | VarChar(100) | no |  | unique |
| `symbol` | `symbol` | VarChar(10) | no |  |  |
| `createdAt` | `created_at` | timestamp(3) | no | `now()` |  |
| `updatedAt` | `updated_at` | timestamp(3) | no |  |  |

Constraints and indexes:

- unique on `name`

### `FinancialDescription` (`financial_descriptions`)

| Field | Column | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- | --- |
| `id` | `id` | text | no | `cuid()` | primary key |
| `description` | `description` | VarChar(100) | no |  | unique |
| `createdAt` | `created_at` | timestamp(3) | no | `now()` |  |
| `updatedAt` | `updated_at` | timestamp(3) | no |  |  |

Constraints and indexes:

- unique on `description`

### `FinancialPaymentMethod` (`financial_payment_methods`)

| Field | Column | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- | --- |
| `id` | `id` | text | no | `cuid()` | primary key |
| `name` | `name` | VarChar(100) | no |  | unique |
| `createdAt` | `created_at` | timestamp(3) | no | `now()` |  |
| `updatedAt` | `updated_at` | timestamp(3) | no |  |  |

Constraints and indexes:

- unique on `name`

### `FinancialBankAccount` (`financial_bank_accounts`)

| Field | Column | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- | --- |
| `id` | `id` | text | no | `cuid()` | primary key |
| `name` | `name` | VarChar(100) | no |  | unique |
| `type` | `type` | enum `FinancialBankAccountType` | no |  |  |
| `balance` | `balance` | Decimal(18,2) | yes |  |  |
| `financialCurrencyId` | `financial_currency_id` | text | no |  |  |
| `ledgerId` | `ledger_id` | text | no |  |  |
| `createdAt` | `created_at` | timestamp(3) | no | `now()` |  |
| `updatedAt` | `updated_at` | timestamp(3) | no |  |  |

Constraints and indexes:

- unique on `name`
- index on `financial_currency_id`
- index on `ledger_id`
- unique on `id`, `ledger_id`
- foreign key `financial_currency_id` → `financial_currencies` (`id`) (ON DELETE Restrict, ON UPDATE Cascade)
- foreign key `ledger_id` → `ledgers` (`id`) (ON DELETE Restrict, ON UPDATE Cascade)


### `FinancialFund` (`financial_funds`)

| Field | Column | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- | --- |
| `id` | `id` | text | no | `cuid()` | primary key |
| `name` | `name` | VarChar(100) | no |  |  |
| `balance` | `balance` | Decimal(18,2) | yes |  |  |
| `financialCurrencyId` | `financial_currency_id` | text | no |  |  |
| `ledgerId` | `ledger_id` | text | no |  |  |
| `createdAt` | `created_at` | timestamp(3) | no | `now()` |  |
| `updatedAt` | `updated_at` | timestamp(3) | no |  |  |

Constraints and indexes:

- index on `financial_currency_id`
- index on `ledger_id`
- unique on `ledger_id`, `name`
- unique on `id`, `ledger_id`
- foreign key `financial_currency_id` → `financial_currencies` (`id`) (ON DELETE Restrict, ON UPDATE Cascade)
- foreign key `ledger_id` → `ledgers` (`id`) (ON DELETE Restrict, ON UPDATE Cascade)


### `FinancialCategory` (`financial_categories`)

| Field | Column | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- | --- |
| `id` | `id` | text | no | `cuid()` | primary key |
| `ledgerId` | `ledger_id` | text | no |  |  |
| `parentCategoryId` | `parent_category_id` | text | yes |  |  |
| `name` | `name` | VarChar(100) | no |  |  |
| `type` | `type` | enum `FinancialCategoryType` | no |  |  |
| `balance` | `balance` | Decimal(18,2) | no | `0` |  |
| `createdAt` | `created_at` | timestamp(3) | no | `now()` |  |
| `updatedAt` | `updated_at` | timestamp(3) | no |  |  |

Constraints and indexes:

- unique on `ledger_id`, `parent_category_id`, `name`
- unique on `id`, `ledger_id`
- index on `ledger_id`
- index on `parent_category_id`
- foreign key `ledger_id` → `ledgers` (`id`) (ON DELETE Restrict, ON UPDATE Cascade)
- composite foreign key (`parent_category_id`, `ledger_id`) → `financial_categories` (`id`, `ledger_id`) (ON DELETE Restrict, ON UPDATE Restrict); a root category (`parent_category_id` null) is not checked
- CHECK `parent_category_id IS NULL OR parent_category_id <> id`: a category cannot be its own parent. Declared only in the migration `add_category_no_self_parent_check`; longer cycles are rejected by `UpdateFinancialCategoryUseCase`, not by the database


### `FinancialEntry` (`financial_entries`)

| Field | Column | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- | --- |
| `id` | `id` | text | no | `cuid()` | primary key |
| `type` | `type` | enum `FinancialEntryType` | no |  |  |
| `dueDate` | `due_date` | timestamp(3) | no |  |  |
| `paymentDate` | `payment_date` | timestamp(3) | yes |  |  |
| `amount` | `amount` | Decimal(18,2) | no |  |  |
| `amountPaid` | `amount_paid` | Decimal(18,2) | no | `0` |  |
| `additionalDescription` | `additional_description` | VarChar(100) | yes |  |  |
| `isMonthly` | `is_monthly` | boolean | no | `false` |  |
| `ledgerId` | `ledger_id` | text | no |  |  |
| `financialDescriptionId` | `financial_description_id` | text | no |  |  |
| `financialFundId` | `financial_fund_id` | text | no |  |  |
| `financialCategoryId` | `financial_category_id` | text | no |  |  |
| `createdAt` | `created_at` | timestamp(3) | no | `now()` |  |
| `updatedAt` | `updated_at` | timestamp(3) | no |  |  |

Constraints and indexes:

- index on `ledger_id`
- index on `financial_description_id`
- index on `financial_fund_id`
- index on `financial_category_id`
- foreign key `ledger_id` → `ledgers` (`id`) (ON DELETE Restrict, ON UPDATE Cascade)
- foreign key `financial_description_id` → `financial_descriptions` (`id`) (ON DELETE Restrict, ON UPDATE Cascade)
- composite foreign key (`financial_fund_id`, `ledger_id`) → `financial_funds` (`id`, `ledger_id`) (ON DELETE Restrict, ON UPDATE Restrict)
- composite foreign key (`financial_category_id`, `ledger_id`) → `financial_categories` (`id`, `ledger_id`) (ON DELETE Restrict, ON UPDATE Restrict)


### `FinancialFundTransaction` (`financial_fund_transactions`)

| Field | Column | Type | Null | Default | Notes |
| --- | --- | --- | --- | --- | --- |
| `id` | `id` | text | no | `cuid()` | primary key |
| `transactionDate` | `transaction_date` | date | no |  |  |
| `amountCredit` | `amount_credit` | Decimal(18,2) | no | `0` |  |
| `amountDebit` | `amount_debit` | Decimal(18,2) | no | `0` |  |
| `additionalDescription` | `additional_description` | VarChar(100) | yes |  |  |
| `ledgerId` | `ledger_id` | text | no |  |  |
| `financialDescriptionId` | `financial_description_id` | text | no |  |  |
| `financialFundId` | `financial_fund_id` | text | no |  |  |
| `financialCategoryId` | `financial_category_id` | text | no |  |  |
| `financialBankAccountId` | `financial_bank_account_id` | text | no |  |  |
| `createdAt` | `created_at` | timestamp(3) | no | `now()` |  |
| `updatedAt` | `updated_at` | timestamp(3) | no |  |  |

Constraints and indexes:

- index on `ledger_id`
- index on `financial_description_id`
- index on `financial_fund_id`
- index on `financial_category_id`
- index on `financial_bank_account_id`
- foreign key `ledger_id` → `ledgers` (`id`) (ON DELETE Restrict, ON UPDATE Cascade)
- foreign key `financial_description_id` → `financial_descriptions` (`id`) (ON DELETE Restrict, ON UPDATE Cascade)
- composite foreign key (`financial_fund_id`, `ledger_id`) → `financial_funds` (`id`, `ledger_id`) (ON DELETE Restrict, ON UPDATE Restrict)
- composite foreign key (`financial_category_id`, `ledger_id`) → `financial_categories` (`id`, `ledger_id`) (ON DELETE Restrict, ON UPDATE Restrict)
- composite foreign key (`financial_bank_account_id`, `ledger_id`) → `financial_bank_accounts` (`id`, `ledger_id`) (ON DELETE Restrict, ON UPDATE Restrict)
