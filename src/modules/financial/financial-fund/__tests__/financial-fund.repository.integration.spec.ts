import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import { prisma } from '@services/database/prisma/prisma.client';
import { closeDatabase, resetDatabase } from '../../../../test/integration/database';
import { FinancialFundRepository } from '../repositories/financial-fund.repository';
import { CreateFinancialFundDto } from '../dtos';
import { ConflictError, NotFoundError } from '@shared/errors/app-error';

const MISSING_ID = 'ckl8p2x1a0000x8kq3b0c9a1z';

// Runs the real repository against PostgreSQL (see vitest.integration.config.ts): the name that is unique
// only inside a ledger, the foreign keys, the Decimal balance and the references that keep a fund in use.
describe('FinancialFundRepository (PostgreSQL)', () => {
  const sut = new FinancialFundRepository();
  let fixture: Awaited<ReturnType<typeof seed>>;

  async function seed() {
    const [real, dollar] = await Promise.all([
      prisma.financialCurrency.create({ data: { name: 'REAL', symbol: 'R$' } }),
      prisma.financialCurrency.create({ data: { name: 'DOLLAR', symbol: 'US$' } }),
    ]);
    const [ledger, otherLedger] = await Promise.all([
      prisma.ledger.create({ data: { name: 'PERSONAL', type: 'FIAT' } }),
      prisma.ledger.create({ data: { name: 'BUSINESS', type: 'FIAT' } }),
    ]);
    const category = await prisma.financialCategory.create({ data: { name: 'HOME', type: 'EXPENSE', ledgerId: ledger.id } });
    const description = await prisma.financialDescription.create({ data: { description: 'ELECTRICITY BILL' } });
    const bankAccount = await prisma.financialBankAccount.create({
      data: { name: 'MAIN ACCOUNT', type: 'PERSONAL', ledgerId: ledger.id, financialCurrencyId: real.id },
    });

    return { real, dollar, ledger, otherLedger, category, description, bankAccount };
  }

  function fund(overrides: Partial<CreateFinancialFundDto> = {}): CreateFinancialFundDto {
    return {
      name                : 'WALLET',
      balance             : 0,
      ledgerId            : fixture.ledger.id,
      financialCurrencyId : fixture.real.id,
      ...overrides,
    };
  }

  function useInEntry(financialFundId: string) {
    return prisma.financialEntry.create({
      data: {
        type                   : 'PAYABLE', dueDate                : new Date('2026-03-10T00:00:00.000Z'), amount                 : 10, ledgerId               : fixture.ledger.id,
        financialDescriptionId : fixture.description.id, financialFundId, financialCategoryId    : fixture.category.id,
      },
    });
  }

  function useInFundTransaction(financialFundId: string) {
    return prisma.financialFundTransaction.create({
      data: {
        transactionDate        : new Date('2026-03-10T00:00:00.000Z'), amountCredit           : 10, ledgerId               : fixture.ledger.id,
        financialDescriptionId : fixture.description.id, financialFundId, financialCategoryId    : fixture.category.id,
        financialBankAccountId : fixture.bankAccount.id,
      },
    });
  }

  beforeEach(async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await resetDatabase();
    fixture = await seed();
  });

  afterAll(async () => {
    await closeDatabase();
  });

  describe('create and find', () => {
    it('should store a record with a generated id and the balance as Decimal, and read back a column without balance as null', async () => {
      const withBalance = await sut.create(fund({ balance: 10.1 }));
      const withoutBalance = await prisma.financialFund.create({
        data: { name: 'EMPTY', ledgerId: fixture.ledger.id, financialCurrencyId: fixture.real.id },
      });

      expect(withBalance.id).toMatch(/^c[a-z0-9]{20,}$/);
      expect(withBalance.balance?.toFixed(2)).toBe('10.10');
      expect((await sut.findById(withoutBalance.id))?.balance).toBeNull();
      expect(await sut.findById(withBalance.id)).toEqual(withBalance);
      expect(await sut.findById(MISSING_ID)).toBeNull();
      expect(await sut.exists(withBalance.id)).toBe(true);
      expect(await sut.exists(MISSING_ID)).toBe(false);
    });
  });

  describe('constraints', () => {
    it('should refuse the same name in the same ledger, and accept it in another ledger', async () => {
      await sut.create(fund());

      await expect(sut.create(fund({ financialCurrencyId: fixture.dollar.id }))).rejects.toBeInstanceOf(ConflictError);
      await expect(sut.create(fund({ ledgerId: fixture.otherLedger.id }))).resolves.toMatchObject({ name: 'WALLET' });
    });

    it('should refuse a name longer than the column (VarChar(100))', async () => {
      await expect(sut.create(fund({ name: 'X'.repeat(101) }))).rejects.toThrow();
      await expect(sut.create(fund({ name: 'X'.repeat(100) }))).resolves.toBeDefined();
    });

    it('should refuse a ledger or a currency that does not exist (foreign key) with a ConflictError', async () => {
      await expect(sut.create(fund({ ledgerId: MISSING_ID }))).rejects.toBeInstanceOf(ConflictError);
      await expect(sut.create(fund({ financialCurrencyId: MISSING_ID }))).rejects.toBeInstanceOf(ConflictError);
    });

    it('should refuse to move a fund that has entries to a ledger that does not own them (composite foreign key)', async () => {
      const created = await sut.create(fund());
      await useInEntry(created.id);

      await expect(sut.update(created.id, { ledgerId: fixture.otherLedger.id })).rejects.toBeInstanceOf(ConflictError);
      expect((await sut.findById(created.id))?.ledgerId).toBe(fixture.ledger.id);
    });

    it('should translate the delete of a fund in use (foreign key, Restrict) into a ConflictError', async () => {
      const created = await sut.create(fund());
      await useInFundTransaction(created.id);

      await expect(sut.delete(created.id)).rejects.toMatchObject({ statusCode: 409, message: 'Operation conflicts with related records' });
      expect(await sut.exists(created.id)).toBe(true);
    });
  });

  describe('findMany', () => {
    async function seedThree() {
      await sut.create(fund({ name: 'A WALLET', balance: 5 }));
      await sut.create(fund({ name: 'B SAVINGS', ledgerId: fixture.otherLedger.id }));
      await sut.create(fund({ name: 'C ABROAD', financialCurrencyId: fixture.dollar.id }));
    }

    it('should order and paginate by the field and direction asked, counting them all', async () => {
      await seedThree();

      const first = await sut.findMany({}, { limit: 2, offset: 0, orderBy: 'name', orderDirection: 'desc' });
      const second = await sut.findMany({}, { limit: 2, offset: 2, orderBy: 'name', orderDirection: 'desc' });

      expect(first.items.map((item) => item.name)).toEqual(['C ABROAD', 'B SAVINGS']);
      expect(second.items.map((item) => item.name)).toEqual(['A WALLET']);
      expect([first.total, second.total]).toEqual([3, 3]);
    });

    it('should filter by name, ledger, currency and balance', async () => {
      await seedThree();
      const names = async (filters: Parameters<typeof sut.findMany>[0]) =>
        (await sut.findMany(filters, { orderBy: 'name' })).items.map((item) => item.name);

      expect(await names({ name: 'B SAVINGS' })).toEqual(['B SAVINGS']);
      expect(await names({ ledgerId: fixture.ledger.id })).toEqual(['A WALLET', 'C ABROAD']);
      expect(await names({ financialCurrencyId: fixture.dollar.id })).toEqual(['C ABROAD']);
      expect(await names({ balance: 5 as never })).toEqual(['A WALLET']);
    });
  });

  describe('update and delete', () => {
    it('should change the given fields and move updatedAt forward, keeping createdAt', async () => {
      const created = await sut.create(fund());
      await new Promise((resolve) => setTimeout(resolve, 10));

      const updated = await sut.update(created.id, { name: 'RENAMED', balance: 20.5 });

      expect(updated).toMatchObject({ id: created.id, name: 'RENAMED' });
      expect(updated.balance?.toFixed(2)).toBe('20.50');
      expect(updated.createdAt).toEqual(created.createdAt);
      expect(updated.updatedAt.getTime()).toBeGreaterThan(created.updatedAt.getTime());
    });

    it('should translate a missing record (P2025) into a NotFoundError and a name already taken in the ledger into a ConflictError', async () => {
      await sut.create(fund({ name: 'TAKEN' }));
      const other = await sut.create(fund({ name: 'OTHER' }));

      await expect(sut.update(MISSING_ID, { balance: 1 })).rejects.toBeInstanceOf(NotFoundError);
      await expect(sut.delete(MISSING_ID)).rejects.toBeInstanceOf(NotFoundError);
      await expect(sut.update(other.id, { name: 'TAKEN' })).rejects.toBeInstanceOf(ConflictError);
    });

    it('should find the ids that exist and the ids in use by an entry or a fund transaction, and delete several at once', async () => {
      const inEntry = await sut.create(fund({ name: 'IN AN ENTRY' }));
      const inTransaction = await sut.create(fund({ name: 'IN A TRANSACTION' }));
      const free = await sut.create(fund({ name: 'FREE' }));
      await useInEntry(inEntry.id);
      await useInFundTransaction(inTransaction.id);

      expect((await sut.findExistingIds([inEntry.id, free.id, MISSING_ID])).sort()).toEqual([inEntry.id, free.id].sort());
      expect((await sut.findIdsInUse([inEntry.id, inTransaction.id, free.id])).sort()).toEqual([inEntry.id, inTransaction.id].sort());

      await sut.deleteMany([free.id]);

      expect(await sut.exists(free.id)).toBe(false);
      expect(await sut.exists(inEntry.id)).toBe(true);
    });
  });
});
