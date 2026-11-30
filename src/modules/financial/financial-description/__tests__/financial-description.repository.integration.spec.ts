import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import { prisma } from '@services/database/prisma/prisma.client';
import { closeDatabase, resetDatabase } from '../../../../test/integration/database';
import { FinancialDescriptionRepository } from '../repositories/financial-description.repository';
import { ConflictError, NotFoundError } from '@shared/errors/app-error';

const MISSING_ID = 'ckl8p2x1a0000x8kq3b0c9a1z';

// Runs the real repository against PostgreSQL (see vitest.integration.config.ts): the unique description,
// the column limit, the order with the id tie-breaker, the search and the references that keep it in use.
describe('FinancialDescriptionRepository (PostgreSQL)', () => {
  const sut = new FinancialDescriptionRepository();

  beforeEach(async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await resetDatabase();
  });

  afterAll(async () => {
    await closeDatabase();
  });

  // A ledger with a fund, a category and a bank account, which an entry or a fund transaction needs
  async function ledgerData() {
    const currency = await prisma.financialCurrency.create({ data: { name: 'REAL', symbol: 'R$' } });
    const ledger = await prisma.ledger.create({ data: { name: 'PERSONAL', type: 'FIAT' } });

    return {
      ledger,
      fund        : await prisma.financialFund.create({ data: { name: 'WALLET', ledgerId: ledger.id, financialCurrencyId: currency.id } }),
      category    : await prisma.financialCategory.create({ data: { name: 'HOME', type: 'EXPENSE', ledgerId: ledger.id } }),
      bankAccount : await prisma.financialBankAccount.create({
        data: { name: 'MAIN ACCOUNT', type: 'PERSONAL', ledgerId: ledger.id, financialCurrencyId: currency.id },
      }),
    };
  }

  async function useInEntry(financialDescriptionId: string, data: Awaited<ReturnType<typeof ledgerData>>) {
    await prisma.financialEntry.create({
      data: {
        type                : 'PAYABLE', dueDate             : new Date('2026-03-10T00:00:00.000Z'), amount              : 10,
        ledgerId            : data.ledger.id, financialDescriptionId, financialFundId     : data.fund.id, financialCategoryId : data.category.id,
      },
    });
  }

  async function useInFundTransaction(financialDescriptionId: string, data: Awaited<ReturnType<typeof ledgerData>>) {
    await prisma.financialFundTransaction.create({
      data: {
        transactionDate        : new Date('2026-03-10T00:00:00.000Z'), amountCredit           : 10,
        ledgerId               : data.ledger.id, financialDescriptionId, financialFundId        : data.fund.id,
        financialCategoryId    : data.category.id, financialBankAccountId : data.bankAccount.id,
      },
    });
  }

  it('should store a record with a generated id and find it by id and by description', async () => {
    const created = await sut.create({ description: 'ELECTRICITY BILL' });

    expect(created.id).toMatch(/^c[a-z0-9]{20,}$/);
    expect(await sut.findById(created.id)).toEqual(created);
    expect(await sut.findByDescription('ELECTRICITY BILL')).toEqual(created);
    expect(await sut.findByDescription('MISSING')).toBeNull();
  });

  it('should translate the unique constraint on the description into a ConflictError', async () => {
    await sut.create({ description: 'RENT' });

    await expect(sut.create({ description: 'RENT' })).rejects.toBeInstanceOf(ConflictError);
  });

  it('should refuse a description longer than the column (VarChar(100))', async () => {
    await expect(sut.create({ description: 'X'.repeat(101) })).rejects.toThrow();
    await expect(sut.create({ description: 'X'.repeat(100) })).resolves.toBeDefined();
  });

  describe('findMany', () => {
    it('should list by description by default, and count them all', async () => {
      await prisma.financialDescription.createMany({ data: ['WATER', 'ELECTRICITY', 'INTERNET'].map((description) => ({ description })) });

      const { items, total } = await sut.findMany();

      expect(total).toBe(3);
      expect(items.map((item) => item.description)).toEqual(['ELECTRICITY', 'INTERNET', 'WATER']);
    });

    it('should paginate without repeating or skipping a record', async () => {
      await prisma.financialDescription.createMany({
        data: ['ds-1', 'ds-2', 'ds-3', 'ds-4', 'ds-5'].map((id) => ({ id, description: `ITEM ${id}` })),
      });

      const pages = await Promise.all([0, 2, 4].map((offset) => sut.findMany({}, { limit: 2, offset, orderDirection: 'desc' })));

      expect(pages.map((page) => page.total)).toEqual([5, 5, 5]);
      expect(pages.flatMap((page) => page.items.map((item) => item.id))).toEqual(['ds-5', 'ds-4', 'ds-3', 'ds-2', 'ds-1']);
    });

    it('should find every word of the search in the description, and filter by the exact description', async () => {
      await prisma.financialDescription.createMany({
        data: ['ELECTRICITY BILL', 'WATER BILL', 'BILL OF THE HOUSE ELECTRICITY'].map((description) => ({ description })),
      });

      const search = await sut.findMany({}, {}, 'electricity  bill');
      const exact = await sut.findMany({ description: 'WATER BILL' });

      expect(search.items.map((item) => item.description)).toEqual(['BILL OF THE HOUSE ELECTRICITY', 'ELECTRICITY BILL']);
      expect(exact.items.map((item) => item.description)).toEqual(['WATER BILL']);
    });

    it('should never return more than 100 records, whatever the limit', async () => {
      await prisma.financialDescription.createMany({ data: Array.from({ length: 105 }, (_, index) => ({ description: `ITEM ${index}` })) });

      const { items, total } = await sut.findMany({}, { limit: 1000 });

      expect(items).toHaveLength(100);
      expect(total).toBe(105);
    });
  });

  describe('update and delete', () => {
    it('should change the description and move updatedAt forward, keeping createdAt', async () => {
      const created = await sut.create({ description: 'BEFORE' });
      await new Promise((resolve) => setTimeout(resolve, 10));

      const updated = await sut.update(created.id, { description: 'AFTER' });

      expect(updated).toMatchObject({ id: created.id, description: 'AFTER' });
      expect(updated.createdAt).toEqual(created.createdAt);
      expect(updated.updatedAt.getTime()).toBeGreaterThan(created.updatedAt.getTime());
    });

    it('should translate a missing record (P2025) into a NotFoundError and a description already taken into a ConflictError', async () => {
      await sut.create({ description: 'TAKEN' });
      const other = await sut.create({ description: 'OTHER' });

      await expect(sut.update(MISSING_ID, { description: 'X' })).rejects.toBeInstanceOf(NotFoundError);
      await expect(sut.delete(MISSING_ID)).rejects.toBeInstanceOf(NotFoundError);
      await expect(sut.update(other.id, { description: 'TAKEN' })).rejects.toBeInstanceOf(ConflictError);
    });

    it('should keep a description used by an entry or a fund transaction (foreign key)', async () => {
      const inEntry = await sut.create({ description: 'IN AN ENTRY' });
      const inTransaction = await sut.create({ description: 'IN A TRANSACTION' });
      const free = await sut.create({ description: 'FREE' });
      const data = await ledgerData();
      await useInEntry(inEntry.id, data);
      await useInFundTransaction(inTransaction.id, data);

      expect((await sut.findIdsInUse([inEntry.id, inTransaction.id, free.id])).sort()).toEqual([inEntry.id, inTransaction.id].sort());
      await expect(sut.delete(inEntry.id)).rejects.toMatchObject({ statusCode: 409, message: 'Operation conflicts with related records' });
      await expect(sut.delete(inTransaction.id)).rejects.toBeInstanceOf(ConflictError);
      expect(await sut.findById(inEntry.id)).not.toBeNull();
    });

    it('should find the ids that exist and delete several at once', async () => {
      const first = await sut.create({ description: 'FIRST' });
      const second = await sut.create({ description: 'SECOND' });

      expect((await sut.findExistingIds([first.id, second.id, MISSING_ID])).sort()).toEqual([first.id, second.id].sort());

      await sut.deleteMany([first.id]);

      expect(await sut.findById(first.id)).toBeNull();
      expect(await sut.findById(second.id)).not.toBeNull();
    });
  });
});
