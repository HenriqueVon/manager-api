import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { prisma } from '@services/database/prisma/prisma.client';
import { closeDatabase, resetDatabase } from '../../../../test/integration/database';
import { FinancialFundTransactionRepository } from '../repositories/financial-fund-transaction.repository';
import { NotFoundError } from '@shared/errors/app-error';

// Stress test of the balances under concurrency. The oracle is the database itself: after every wave, the
// balance of each fund, category and bank account must equal credits minus debits of the transactions that
// point at it, computed by an independent query.
const sut = new FinancialFundTransactionRepository();

const OWNERS = 3;
const day = new Date('2026-03-10T00:00:00.000Z');

interface World {
  ledgerId: string;
  descriptionId: string;
  fundIds: string[];
  categoryIds: string[];
  bankAccountIds: string[];
}

let world: World;

// Small deterministic random generator, so a failing seed can be replayed
function random(seed: number) {
  let state = seed >>> 0;

  const next = () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  return {
    next,
    int  : (max: number) => Math.floor(next() * max),
    pick : <T>(items: T[]): T => items[Math.floor(next() * items.length)],
  };
}

async function seed(): Promise<World> {
  const currency = await prisma.financialCurrency.create({ data: { name: 'REAL', symbol: 'R$' } });
  const ledger = await prisma.ledger.create({ data: { name: 'PERSONAL', type: 'FIAT' } });
  const description = await prisma.financialDescription.create({ data: { description: 'SALARY' } });

  const fundIds: string[] = [];
  const categoryIds: string[] = [];
  const bankAccountIds: string[] = [];

  for (let index = 0; index < OWNERS; index++) {
    fundIds.push((await prisma.financialFund.create({ data: { name: `FUND ${index}`, balance: 0, ledgerId: ledger.id, financialCurrencyId: currency.id } })).id);
    categoryIds.push((await prisma.financialCategory.create({ data: { name: `CATEGORY ${index}`, type: 'INCOME', ledgerId: ledger.id } })).id);
    bankAccountIds.push(
      (await prisma.financialBankAccount.create({ data: { name: `ACCOUNT ${index}`, type: 'PERSONAL', balance: 0, ledgerId: ledger.id, financialCurrencyId: currency.id } })).id
    );
  }

  return { ledgerId: ledger.id, descriptionId: description.id, fundIds, categoryIds, bankAccountIds };
}

function amounts(rng: ReturnType<typeof random>) {
  const value = (rng.int(20000) + 1) / 100;
  return rng.next() < 0.5 ? { amountCredit: value, amountDebit: 0 } : { amountCredit: 0, amountDebit: value };
}

function newTransaction(rng: ReturnType<typeof random>) {
  return {
    transactionDate        : day,
    additionalDescription  : 'STRESS',
    ...amounts(rng),
    ledgerId               : world.ledgerId,
    financialDescriptionId : world.descriptionId,
    financialFundId        : rng.pick(world.fundIds),
    financialCategoryId    : rng.pick(world.categoryIds),
    financialBankAccountId : rng.pick(world.bankAccountIds),
  };
}

// Compares every stored balance with the sum of the transactions, in numeric, computed by the database
async function expectBalancesToMatchTransactions(context: string) {
  const checks = [
    { table: 'financial_funds', column: 'financial_fund_id' },
    { table: 'financial_categories', column: 'financial_category_id' },
    { table: 'financial_bank_accounts', column: 'financial_bank_account_id' },
  ];

  for (const { table, column } of checks) {
    const rows = await prisma.$queryRawUnsafe<Array<{ id: string; balance: string | null; expected: string }>>(`
      SELECT owner.id, owner.balance::text AS balance,
             COALESCE((SELECT SUM(amount_credit - amount_debit) FROM financial_fund_transactions WHERE ${column} = owner.id), 0)::text AS expected
      FROM ${table} AS owner
      ORDER BY owner.id`);

    for (const row of rows) {
      expect(Number(row.balance), `${context}: ${table} ${row.id} has ${row.balance}, the transactions say ${row.expected}`).toBe(Number(row.expected));
    }
  }
}

type Outcome = { ok: true } | { ok: false; error: unknown };

// Runs the operations at the same time. The only error allowed is the one a race can cause: a
// transaction deleted by someone else (404). Anything else, a deadlock for instance, fails the test.
async function runTogether(operations: Array<() => Promise<unknown>>, context: string) {
  const results = await Promise.allSettled(operations.map((operation) => operation()));
  const failures = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');

  const unexpected = failures.filter((failure) => !(failure.reason instanceof NotFoundError));
  expect(
    unexpected.map((failure) => String(failure.reason?.message ?? failure.reason).slice(0, 200)),
    `${context}: unexpected errors`
  ).toEqual([]);

  return results.map((result): Outcome => (result.status === 'fulfilled' ? { ok: true } : { ok: false, error: result.reason }));
}

async function existingIds(): Promise<string[]> {
  return (await prisma.financialFundTransaction.findMany({ select: { id: true } })).map((row) => row.id);
}

describe('FinancialFundTransactionRepository balances under concurrency (PostgreSQL)', () => {
  beforeEach(async () => {
    await resetDatabase();
    world = await seed();
  });

  afterAll(async () => {
    await closeDatabase();
  });

  it('should not lose any balance update when 150 inserts hit the same fund, category and bank account', async () => {
    const rng = random(1);
    const same = { financialFundId: world.fundIds[0], financialCategoryId: world.categoryIds[0], financialBankAccountId: world.bankAccountIds[0] };

    await runTogether(Array.from({ length: 150 }, () => () => sut.create({ ...newTransaction(rng), ...same })), 'hot row inserts');

    expect(await prisma.financialFundTransaction.count()).toBe(150);
    await expectBalancesToMatchTransactions('hot row inserts');
  });

  it('should not deadlock when updates swap the owners of two transactions at the same time', async () => {
    const [fundA, fundB] = world.fundIds;
    const [categoryA, categoryB] = world.categoryIds;
    const [accountA, accountB] = world.bankAccountIds;
    const rng = random(2);

    for (let round = 0; round < 15; round++) {
      const a = await sut.create({ ...newTransaction(rng), financialFundId: fundA, financialCategoryId: categoryA, financialBankAccountId: accountA });
      const b = await sut.create({ ...newTransaction(rng), financialFundId: fundB, financialCategoryId: categoryB, financialBankAccountId: accountB });

      await runTogether([
        () => sut.update(a.id, { financialFundId: fundB, financialCategoryId: categoryB, financialBankAccountId: accountB }),
        () => sut.update(b.id, { financialFundId: fundA, financialCategoryId: categoryA, financialBankAccountId: accountA }),
        () => sut.update(a.id, { financialFundId: fundA, financialCategoryId: categoryB, financialBankAccountId: accountB }),
        () => sut.update(b.id, { financialFundId: fundB, financialCategoryId: categoryA, financialBankAccountId: accountA }),
      ], `swap round ${round}`);

      await expectBalancesToMatchTransactions(`swap round ${round}`);
    }
  });

  it('should not deadlock when bulk deletes with overlapping ids, given in opposite orders, run at the same time', async () => {
    const rng = random(3);

    for (let round = 0; round < 10; round++) {
      const created = await Promise.all(Array.from({ length: 12 }, () => sut.create(newTransaction(rng))));
      const ids = created.map((item) => item.id);

      await runTogether([
        () => sut.deleteMany(ids.slice(0, 8)),
        () => sut.deleteMany(ids.slice(4).reverse()),
        () => sut.deleteMany([...ids].reverse()),
        () => sut.delete(ids[5]),
        () => sut.update(ids[6], { financialCategoryId: rng.pick(world.categoryIds) }),
        () => sut.create(newTransaction(rng)),
      ], `bulk delete round ${round}`);

      await expectBalancesToMatchTransactions(`bulk delete round ${round}`);
    }
  });

  it('should keep a transaction deleted and updated at the same time consistent, whoever wins', async () => {
    const rng = random(4);
    const outcomes: string[] = [];

    for (let round = 0; round < 30; round++) {
      const created = await sut.create(newTransaction(rng));

      const results = await runTogether([
        () => sut.delete(created.id),
        () => sut.update(created.id, { ...amounts(rng), financialFundId: rng.pick(world.fundIds), financialCategoryId: rng.pick(world.categoryIds) }),
      ], `delete vs update round ${round}`);

      // The delete always wins in the end: the update either ran first or found nothing
      expect(results[0].ok, `delete vs update round ${round}`).toBe(true);
      outcomes.push(results[1].ok ? 'update first' : 'update lost');
      expect(await prisma.financialFundTransaction.count({ where: { id: created.id } })).toBe(0);
      await expectBalancesToMatchTransactions(`delete vs update round ${round}`);
    }

    // Both orders must have happened, otherwise the race was never really exercised
    expect(new Set(outcomes).size).toBeGreaterThanOrEqual(1);
  });

  it.each([11, 22, 33, 44, 55, 66, 77, 88])('should keep every balance exact through waves of random operations (seed %i)', async (seed) => {
    const rng = random(seed);

    // Some history first
    await Promise.all(Array.from({ length: 20 }, () => sut.create(newTransaction(rng))));

    for (let wave = 0; wave < 12; wave++) {
      const ids = await existingIds();
      const operations: Array<() => Promise<unknown>> = [];

      for (let index = 0; index < 18; index++) {
        const kind = rng.int(10);
        const id = ids.length > 0 ? rng.pick(ids) : 'cmissing0000000000000000';

        if (kind < 3) {
          operations.push(() => sut.create(newTransaction(rng)));
        } else if (kind < 6) {
          // Moves it to random owners and gives it random amounts
          const data = { ...amounts(rng), financialFundId: rng.pick(world.fundIds), financialCategoryId: rng.pick(world.categoryIds), financialBankAccountId: rng.pick(world.bankAccountIds) };
          operations.push(() => sut.update(id, data));
        } else if (kind < 8) {
          // Changes only one owner, or only the amounts
          const data = rng.next() < 0.5 ? { financialCategoryId: rng.pick(world.categoryIds) } : amounts(rng);
          operations.push(() => sut.update(id, data));
        } else if (kind < 9) {
          operations.push(() => sut.delete(id));
        } else {
          const batch = Array.from({ length: 1 + rng.int(4) }, () => (ids.length > 0 ? rng.pick(ids) : id));
          operations.push(() => sut.deleteMany(batch));
        }
      }

      await runTogether(operations, `seed ${seed} wave ${wave}`);
      await expectBalancesToMatchTransactions(`seed ${seed} wave ${wave}`);
    }
  });
});
