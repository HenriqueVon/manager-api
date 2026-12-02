import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import { prisma } from '@services/database/prisma/prisma.client';
import { closeDatabase, resetDatabase } from '../../../../test/integration/database';
import { FinancialFundTransactionRepository } from '../repositories/financial-fund-transaction.repository';
import { CreateFinancialFundTransactionDto } from '../dtos';
import { ConflictError, NotFoundError } from '@shared/errors/app-error';

const MISSING_ID = 'ckl8p2x1a0000x8kq3b0c9a1z';

const day = (date: string) => new Date(`${date}T00:00:00.000Z`);

// Runs the real repository against PostgreSQL (see vitest.integration.config.ts): the three ledger-scoped
// composite foreign keys (fund, category and bank account), the Decimal amounts, the date column and the
// order of the pages.
describe('FinancialFundTransactionRepository (PostgreSQL)', () => {
  const sut = new FinancialFundTransactionRepository();

  // Two ledgers. The first has a fund, a category and a bank account; the second has its own, which a
  // transaction of the first ledger must not use.
  let fixture: Awaited<ReturnType<typeof seed>>;

  async function seed() {
    const currency = await prisma.financialCurrency.create({ data: { name: 'REAL', symbol: 'R$' } });
    const [ledger, otherLedger] = await Promise.all([
      prisma.ledger.create({ data: { name: 'PERSONAL', type: 'FIAT' } }),
      prisma.ledger.create({ data: { name: 'BUSINESS', type: 'FIAT' } }),
    ]);
    const [description, otherDescription] = await Promise.all([
      prisma.financialDescription.create({ data: { description: 'SALARY' } }),
      prisma.financialDescription.create({ data: { description: 'GROCERIES' } }),
    ]);
    const fund = (name: string, ledgerId: string) => prisma.financialFund.create({ data: { name, ledgerId, financialCurrencyId: currency.id } });
    const category = (name: string, ledgerId: string) => prisma.financialCategory.create({ data: { name, ledgerId, type: 'INCOME' } });
    const bankAccount = (name: string, ledgerId: string) =>
      prisma.financialBankAccount.create({ data: { name, type: 'PERSONAL', ledgerId, financialCurrencyId: currency.id } });

    return {
      ledger,
      otherLedger,
      description,
      otherDescription,
      fund             : await fund('WALLET', ledger.id),
      otherFund        : await fund('COMPANY', otherLedger.id),
      category         : await category('INCOME', ledger.id),
      otherCategory    : await category('SALES', otherLedger.id),
      bankAccount      : await bankAccount('MAIN ACCOUNT', ledger.id),
      otherBankAccount : await bankAccount('COMPANY ACCOUNT', otherLedger.id),
    };
  }

  // A credit of the first ledger
  function transaction(overrides: Partial<CreateFinancialFundTransactionDto> = {}): CreateFinancialFundTransactionDto {
    return {
      transactionDate        : day('2026-03-10'),
      amountCredit           : 100,
      amountDebit            : 0,
      additionalDescription  : 'MARCH',
      ledgerId               : fixture.ledger.id,
      financialDescriptionId : fixture.description.id,
      financialFundId        : fixture.fund.id,
      financialCategoryId    : fixture.category.id,
      financialBankAccountId : fixture.bankAccount.id,
      ...overrides,
    };
  }

  beforeEach(async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await resetDatabase();
    fixture = await seed();
  });

  afterAll(async () => {
    await closeDatabase();
  });

  describe('ledger-scoped foreign keys', () => {
    it('should store a transaction whose fund, category and bank account belong to its ledger, with the amounts as Decimal', async () => {
      const created = await sut.create(transaction({ amountCredit: 10.1, amountDebit: 0.05 }));

      expect(created.id).toMatch(/^c[a-z0-9]{20,}$/);
      expect(created.amountCredit.toFixed(2)).toBe('10.10');
      expect(created.amountDebit.toFixed(2)).toBe('0.05');
      expect(created.transactionDate).toEqual(day('2026-03-10'));
      expect(await sut.findById(created.id)).toEqual(created);
      expect(await sut.findById(MISSING_ID)).toBeNull();
    });

    it('should refuse a fund of another ledger with a ConflictError', async () => {
      await expect(sut.create(transaction({ financialFundId: fixture.otherFund.id }))).rejects.toBeInstanceOf(ConflictError);
    });

    it('should refuse a category of another ledger with a ConflictError', async () => {
      await expect(sut.create(transaction({ financialCategoryId: fixture.otherCategory.id }))).rejects.toBeInstanceOf(ConflictError);
    });

    it('should refuse a bank account of another ledger with a ConflictError', async () => {
      await expect(sut.create(transaction({ financialBankAccountId: fixture.otherBankAccount.id }))).rejects.toBeInstanceOf(ConflictError);
    });

    it('should refuse a description or a ledger that does not exist with a ConflictError', async () => {
      await expect(sut.create(transaction({ financialDescriptionId: MISSING_ID }))).rejects.toBeInstanceOf(ConflictError);
      await expect(sut.create(transaction({ ledgerId: MISSING_ID }))).rejects.toBeInstanceOf(ConflictError);
    });

    it('should refuse to move a transaction to another ledger that does not own its fund, category and bank account', async () => {
      const created = await sut.create(transaction());

      await expect(sut.update(created.id, { ledgerId: fixture.otherLedger.id })).rejects.toBeInstanceOf(ConflictError);
      expect((await sut.findById(created.id))?.ledgerId).toBe(fixture.ledger.id);
    });

    it('should keep the fund, the category and the bank account of a transaction (Restrict)', async () => {
      await sut.create(transaction());

      await expect(prisma.financialFund.delete({ where: { id: fixture.fund.id } })).rejects.toThrow();
      await expect(prisma.financialCategory.delete({ where: { id: fixture.category.id } })).rejects.toThrow();
      await expect(prisma.financialBankAccount.delete({ where: { id: fixture.bankAccount.id } })).rejects.toThrow();
    });

    it('should refuse an additional description longer than the column (VarChar(100))', async () => {
      await expect(sut.create(transaction({ additionalDescription: 'X'.repeat(101) }))).rejects.toThrow();
      await expect(sut.create(transaction({ additionalDescription: 'X'.repeat(100) }))).resolves.toBeDefined();
    });
  });

  describe('findMany', () => {
    // Same date and timestamps: only the id tie-breaker keeps the order, and so the pages, stable
    async function seedFive() {
      await prisma.financialFundTransaction.createMany({
        data: ['ft-1', 'ft-2', 'ft-3', 'ft-4', 'ft-5'].map((id) => ({
          id,
          transactionDate        : day('2026-03-10'),
          amountCredit           : 1,
          ledgerId               : fixture.ledger.id,
          financialDescriptionId : fixture.description.id,
          financialFundId        : fixture.fund.id,
          financialCategoryId    : fixture.category.id,
          financialBankAccountId : fixture.bankAccount.id,
        })),
      });
    }

    it('should list by date by default with the id as tie-breaker, and count them all', async () => {
      await seedFive();

      const { items, total } = await sut.findMany();

      expect(total).toBe(5);
      expect(items.map((item) => item.id)).toEqual(['ft-1', 'ft-2', 'ft-3', 'ft-4', 'ft-5']);
    });

    it('should paginate without repeating or skipping a record', async () => {
      await seedFive();

      const pages = await Promise.all([0, 2, 4].map((offset) => sut.findMany({}, { limit: 2, offset })));

      expect(pages.map((page) => page.total)).toEqual([5, 5, 5]);
      expect(pages.flatMap((page) => page.items.map((item) => item.id))).toEqual(['ft-1', 'ft-2', 'ft-3', 'ft-4', 'ft-5']);
    });

    it('should filter by the transaction date range (both ends included) and by an exact date, which wins over the range', async () => {
      await sut.create(transaction({ transactionDate: day('2026-03-01'), additionalDescription: 'FIRST' }));
      await sut.create(transaction({ transactionDate: day('2026-03-15'), additionalDescription: 'SECOND' }));
      await sut.create(transaction({ transactionDate: day('2026-03-31'), additionalDescription: 'THIRD' }));
      const descriptions = async (...args: Parameters<typeof sut.findMany>) =>
        (await sut.findMany(...args)).items.map((item) => item.additionalDescription);

      expect(await descriptions({}, {}, { from: day('2026-03-01'), to: day('2026-03-15') })).toEqual(['FIRST', 'SECOND']);
      expect(await descriptions({}, {}, { from: day('2026-03-16') })).toEqual(['THIRD']);
      expect(await descriptions({}, {}, { to: day('2026-03-14') })).toEqual(['FIRST']);
      expect(await descriptions({ transactionDate: day('2026-03-31') }, {}, { from: day('2026-03-01'), to: day('2026-03-15') })).toEqual(['THIRD']);
    });

    it('should filter by ledger, fund, category, bank account, description and amount', async () => {
      await sut.create(transaction({ additionalDescription: 'FIRST ONE', amountCredit: 5 }));
      await sut.create(transaction({
        additionalDescription  : 'OTHER LEDGER',
        amountCredit           : 0,
        amountDebit            : 7,
        ledgerId               : fixture.otherLedger.id,
        financialDescriptionId : fixture.otherDescription.id,
        financialFundId        : fixture.otherFund.id,
        financialCategoryId    : fixture.otherCategory.id,
        financialBankAccountId : fixture.otherBankAccount.id,
      }));
      const descriptions = async (filters: Parameters<typeof sut.findMany>[0]) =>
        (await sut.findMany(filters)).items.map((item) => item.additionalDescription);

      expect(await descriptions({ ledgerId: fixture.otherLedger.id })).toEqual(['OTHER LEDGER']);
      expect(await descriptions({ financialFundId: fixture.fund.id })).toEqual(['FIRST ONE']);
      expect(await descriptions({ financialCategoryId: fixture.otherCategory.id })).toEqual(['OTHER LEDGER']);
      expect(await descriptions({ financialBankAccountId: fixture.bankAccount.id })).toEqual(['FIRST ONE']);
      expect(await descriptions({ financialDescriptionId: fixture.otherDescription.id })).toEqual(['OTHER LEDGER']);
      expect(await descriptions({ amountDebit: 7 as never })).toEqual(['OTHER LEDGER']);
    });

    it('should never return more than 100 records, whatever the limit', async () => {
      await prisma.financialFundTransaction.createMany({
        data: Array.from({ length: 105 }, (_, index) => ({
          id                     : `bulk-${index}`,
          transactionDate        : day('2026-03-10'),
          ledgerId               : fixture.ledger.id,
          financialDescriptionId : fixture.description.id,
          financialFundId        : fixture.fund.id,
          financialCategoryId    : fixture.category.id,
          financialBankAccountId : fixture.bankAccount.id,
        })),
      });

      const { items, total } = await sut.findMany({}, { limit: 1000 });

      expect(items).toHaveLength(100);
      expect(total).toBe(105);
    });
  });

  describe('update and delete', () => {
    it('should change the given fields and move updatedAt forward, keeping createdAt', async () => {
      const created = await sut.create(transaction());
      await new Promise((resolve) => setTimeout(resolve, 10));

      const updated = await sut.update(created.id, { amountCredit: 0, amountDebit: 20.5, transactionDate: day('2026-04-01') });

      expect(updated.amountCredit.toFixed(2)).toBe('0.00');
      expect(updated.amountDebit.toFixed(2)).toBe('20.50');
      expect(updated.transactionDate).toEqual(day('2026-04-01'));
      expect(updated.createdAt).toEqual(created.createdAt);
      expect(updated.updatedAt.getTime()).toBeGreaterThan(created.updatedAt.getTime());
    });

    it('should refuse to change the fund to one of another ledger', async () => {
      const created = await sut.create(transaction());

      await expect(sut.update(created.id, { financialFundId: fixture.otherFund.id })).rejects.toBeInstanceOf(ConflictError);
      expect((await sut.findById(created.id))?.financialFundId).toBe(fixture.fund.id);
    });

    it('should translate a missing record (P2025) into a NotFoundError', async () => {
      await expect(sut.update(MISSING_ID, { amountCredit: 1 })).rejects.toBeInstanceOf(NotFoundError);
      await expect(sut.delete(MISSING_ID)).rejects.toBeInstanceOf(NotFoundError);
    });

    it('should find the ids that exist, check existence and delete one or several', async () => {
      const first = await sut.create(transaction({ additionalDescription: 'FIRST' }));
      const second = await sut.create(transaction({ additionalDescription: 'SECOND' }));
      const third = await sut.create(transaction({ additionalDescription: 'THIRD' }));

      expect((await sut.findExistingIds([first.id, second.id, MISSING_ID])).sort()).toEqual([first.id, second.id].sort());
      expect(await sut.exists(first.id)).toBe(true);
      expect(await sut.exists(MISSING_ID)).toBe(false);

      await sut.delete(first.id);
      await sut.deleteMany([second.id]);

      expect(await sut.exists(first.id)).toBe(false);
      expect(await sut.exists(second.id)).toBe(false);
      expect(await sut.exists(third.id)).toBe(true);
    });
  });

  // Credits minus debits of the transactions, for the fund, the category and the bank account of the fixture
  async function balances() {
    const [fund, category, bankAccount] = await Promise.all([
      prisma.financialFund.findUniqueOrThrow({ where: { id: fixture.fund.id } }),
      prisma.financialCategory.findUniqueOrThrow({ where: { id: fixture.category.id } }),
      prisma.financialBankAccount.findUniqueOrThrow({ where: { id: fixture.bankAccount.id } }),
    ]);

    return [fund.balance?.toFixed(2), category.balance.toFixed(2), bankAccount.balance?.toFixed(2)];
  }

  describe('balances', () => {
    it('should set the balance of the fund, the category and the bank account to credits minus debits, the new transaction included', async () => {
      await sut.create(transaction({ amountCredit: 100.5, amountDebit: 0 }));
      expect(await balances()).toEqual(['100.50', '100.50', '100.50']);

      await sut.create(transaction({ amountCredit: 0, amountDebit: 30.25 }));
      expect(await balances()).toEqual(['70.25', '70.25', '70.25']);
    });

    it('should recalculate from the transactions, ignoring a balance written by hand', async () => {
      await prisma.financialFund.update({ where: { id: fixture.fund.id }, data: { balance: 999 } });

      await sut.create(transaction({ amountCredit: 10 }));

      expect(await balances()).toEqual(['10.00', '10.00', '10.00']);
    });

    it('should only count the transactions that point at each row', async () => {
      const otherCategory = await prisma.financialCategory.create({ data: { name: 'OTHER', ledgerId: fixture.ledger.id, type: 'INCOME' } });

      await sut.create(transaction({ amountCredit: 100 }));
      await sut.create(transaction({ amountCredit: 40, financialCategoryId: otherCategory.id }));

      expect(await balances()).toEqual(['140.00', '100.00', '140.00']);
      expect((await prisma.financialCategory.findUniqueOrThrow({ where: { id: otherCategory.id } })).balance.toFixed(2)).toBe('40.00');
    });

    it('should leave every balance as it was when the insert fails', async () => {
      await sut.create(transaction({ amountCredit: 100 }));

      await expect(sut.create(transaction({ amountCredit: 50, financialCategoryId: fixture.otherCategory.id }))).rejects.toBeInstanceOf(ConflictError);

      expect(await balances()).toEqual(['100.00', '100.00', '100.00']);
    });

    it('should not lose a balance update when many transactions are inserted at the same time', async () => {
      const credits = Array.from({ length: 20 }, (_, index) => index + 1);
      const debits = Array.from({ length: 10 }, () => 2.5);

      await Promise.all([
        ...credits.map((amountCredit) => sut.create(transaction({ amountCredit, amountDebit: 0 }))),
        ...debits.map((amountDebit) => sut.create(transaction({ amountCredit: 0, amountDebit }))),
      ]);

      // 1 + 2 + ... + 20 = 210, minus 10 x 2.5 = 25
      expect(await balances()).toEqual(['185.00', '185.00', '185.00']);
      expect(await prisma.financialFundTransaction.count()).toBe(30);
    });

    it('should recalculate the balances when a transaction is deleted, down to 0 when none is left', async () => {
      const credit = await sut.create(transaction({ amountCredit: 100 }));
      const debit = await sut.create(transaction({ amountCredit: 0, amountDebit: 30 }));

      await sut.delete(debit.id);
      expect(await balances()).toEqual(['100.00', '100.00', '100.00']);

      await sut.delete(credit.id);
      expect(await balances()).toEqual(['0.00', '0.00', '0.00']);
    });

    it('should leave the balances alone when the transaction to delete does not exist', async () => {
      await sut.create(transaction({ amountCredit: 100 }));

      await expect(sut.delete(MISSING_ID)).rejects.toBeInstanceOf(NotFoundError);

      expect(await balances()).toEqual(['100.00', '100.00', '100.00']);
    });

    it('should recalculate every fund, category and bank account touched by a bulk delete', async () => {
      const otherFund = await prisma.financialFund.create({ data: { name: 'OTHER', ledgerId: fixture.ledger.id, financialCurrencyId: fixture.fund.financialCurrencyId } });
      const otherCategory = await prisma.financialCategory.create({ data: { name: 'OTHER', ledgerId: fixture.ledger.id, type: 'INCOME' } });

      const first = await sut.create(transaction({ amountCredit: 100 }));
      const second = await sut.create(transaction({ amountCredit: 40, financialFundId: otherFund.id, financialCategoryId: otherCategory.id }));
      await sut.create(transaction({ amountCredit: 5 }));

      await sut.deleteMany([first.id, second.id]);

      expect(await balances()).toEqual(['5.00', '5.00', '5.00']);
      expect((await prisma.financialFund.findUniqueOrThrow({ where: { id: otherFund.id } })).balance?.toFixed(2)).toBe('0.00');
      expect((await prisma.financialCategory.findUniqueOrThrow({ where: { id: otherCategory.id } })).balance.toFixed(2)).toBe('0.00');
    });

    it('should keep the balances exact when inserts and deletes run at the same time', async () => {
      const toDelete = await Promise.all(Array.from({ length: 10 }, () => sut.create(transaction({ amountCredit: 10 }))));

      await Promise.all([
        ...toDelete.slice(0, 5).map((created) => sut.delete(created.id)),
        sut.deleteMany(toDelete.slice(5).map((created) => created.id)),
        ...Array.from({ length: 10 }, () => sut.create(transaction({ amountCredit: 1 }))),
      ]);

      expect(await balances()).toEqual(['10.00', '10.00', '10.00']);
      expect(await prisma.financialFundTransaction.count()).toBe(10);
    });

    it('should recalculate the old and the new owners when an update moves a transaction', async () => {
      const otherFund = await prisma.financialFund.create({ data: { name: 'OTHER', ledgerId: fixture.ledger.id, financialCurrencyId: fixture.fund.financialCurrencyId } });
      const otherCategory = await prisma.financialCategory.create({ data: { name: 'OTHER', ledgerId: fixture.ledger.id, type: 'INCOME' } });
      const otherAccount = await prisma.financialBankAccount.create({
        data: { name: 'OTHER ACCOUNT', type: 'PERSONAL', ledgerId: fixture.ledger.id, financialCurrencyId: fixture.fund.financialCurrencyId },
      });
      const moved = await sut.create(transaction({ amountCredit: 100 }));
      await sut.create(transaction({ amountCredit: 5 }));

      await sut.update(moved.id, { financialFundId: otherFund.id, financialCategoryId: otherCategory.id, financialBankAccountId: otherAccount.id });

      expect(await balances()).toEqual(['5.00', '5.00', '5.00']);
      expect((await prisma.financialFund.findUniqueOrThrow({ where: { id: otherFund.id } })).balance?.toFixed(2)).toBe('100.00');
      expect((await prisma.financialCategory.findUniqueOrThrow({ where: { id: otherCategory.id } })).balance.toFixed(2)).toBe('100.00');
      expect((await prisma.financialBankAccount.findUniqueOrThrow({ where: { id: otherAccount.id } })).balance?.toFixed(2)).toBe('100.00');
    });

    it('should recalculate only the category that changed when an update moves a transaction between categories', async () => {
      const otherCategory = await prisma.financialCategory.create({ data: { name: 'OTHER', ledgerId: fixture.ledger.id, type: 'INCOME' } });
      const moved = await sut.create(transaction({ amountCredit: 100 }));

      await sut.update(moved.id, { financialCategoryId: otherCategory.id });

      expect(await balances()).toEqual(['100.00', '0.00', '100.00']);
      expect((await prisma.financialCategory.findUniqueOrThrow({ where: { id: otherCategory.id } })).balance.toFixed(2)).toBe('100.00');
    });

    it('should recalculate the balances when an update changes the amounts, including from credit to debit', async () => {
      const created = await sut.create(transaction({ amountCredit: 100 }));

      await sut.update(created.id, { amountCredit: 60 });
      expect(await balances()).toEqual(['60.00', '60.00', '60.00']);

      await sut.update(created.id, { amountCredit: 0, amountDebit: 25 });
      expect(await balances()).toEqual(['-25.00', '-25.00', '-25.00']);
    });

    it('should leave every balance as it was when the update fails or the transaction does not exist', async () => {
      const created = await sut.create(transaction({ amountCredit: 100 }));

      await expect(sut.update(created.id, { amountCredit: 1, financialCategoryId: fixture.otherCategory.id })).rejects.toBeInstanceOf(ConflictError);
      await expect(sut.update(created.id, { financialFundId: MISSING_ID })).rejects.toBeInstanceOf(ConflictError);
      await expect(sut.update(MISSING_ID, { amountCredit: 1 })).rejects.toBeInstanceOf(NotFoundError);

      expect(await balances()).toEqual(['100.00', '100.00', '100.00']);
    });

    it('should keep the balances exact when updates, deletes and inserts run at the same time', async () => {
      const otherCategory = await prisma.financialCategory.create({ data: { name: 'OTHER', ledgerId: fixture.ledger.id, type: 'INCOME' } });
      const created = await Promise.all(Array.from({ length: 12 }, () => sut.create(transaction({ amountCredit: 10 }))));

      await Promise.all([
        ...created.slice(0, 4).map((item) => sut.update(item.id, { financialCategoryId: otherCategory.id })),
        ...created.slice(4, 8).map((item) => sut.update(item.id, { amountCredit: 20 })),
        ...created.slice(8, 10).map((item) => sut.delete(item.id)),
        sut.deleteMany(created.slice(10).map((item) => item.id)),
        ...Array.from({ length: 5 }, () => sut.create(transaction({ amountCredit: 1 }))),
      ]);

      // 4 x 10 (moved) + 4 x 20 + 5 x 1 = 125, of which 40 moved to the other category
      const [fund, category, bankAccount] = await balances();
      expect([fund, bankAccount]).toEqual(['125.00', '125.00']);
      expect(category).toBe('85.00');
      expect((await prisma.financialCategory.findUniqueOrThrow({ where: { id: otherCategory.id } })).balance.toFixed(2)).toBe('40.00');
    });
  });
});
