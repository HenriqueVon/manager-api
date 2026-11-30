import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import { prisma } from '@services/database/prisma/prisma.client';
import { closeDatabase, resetDatabase } from '../../../../test/integration/database';
import { FinancialCurrencyRepository } from '../repositories/financial-currency.repository';
import { ConflictError, NotFoundError } from '@shared/errors/app-error';

const MISSING_ID = 'ckl8p2x1a0000x8kq3b0c9a1z';

// Runs the real repository against PostgreSQL (see vitest.integration.config.ts): constraints, column
// limits, ordering and pagination, and the references that keep a currency in use.
describe('FinancialCurrencyRepository (PostgreSQL)', () => {
  const sut = new FinancialCurrencyRepository();

  beforeEach(async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await resetDatabase();
  });

  afterAll(async () => {
    await closeDatabase();
  });

  // A currency with a fund, which keeps it in use
  async function currencyInUse() {
    const currency = await sut.create({ name: 'IN USE', symbol: 'IU' });
    const ledger = await prisma.ledger.create({ data: { name: 'PERSONAL', type: 'FIAT' } });
    await prisma.financialFund.create({ data: { name: 'WALLET', ledgerId: ledger.id, financialCurrencyId: currency.id } });

    return currency;
  }

  describe('create and find', () => {
    it('should store a record with a generated id and timestamps, and find it by id and by name', async () => {
      const created = await sut.create({ name: 'REAL', symbol: 'R$' });

      expect(created.id).toMatch(/^c[a-z0-9]{20,}$/);
      expect(created).toMatchObject({ name: 'REAL', symbol: 'R$' });
      expect(await sut.findById(created.id)).toEqual(created);
      expect(await sut.findByName('REAL')).toEqual(created);
      expect(await sut.findByName('MISSING')).toBeNull();
      expect(await sut.findById(MISSING_ID)).toBeNull();
    });
  });

  describe('constraints', () => {
    it('should translate the unique constraint on the name into a ConflictError', async () => {
      await sut.create({ name: 'REAL', symbol: 'R$' });

      await expect(sut.create({ name: 'REAL', symbol: 'BRL' })).rejects.toBeInstanceOf(ConflictError);
    });

    it('should refuse a name longer than 100 characters and a symbol longer than 10', async () => {
      await expect(sut.create({ name: 'X'.repeat(101), symbol: 'R$' })).rejects.toThrow();
      await expect(sut.create({ name: 'LONG SYMBOL', symbol: 'S'.repeat(11) })).rejects.toThrow();
      await expect(sut.create({ name: 'X'.repeat(100), symbol: 'S'.repeat(10) })).resolves.toBeDefined();
    });

    it('should translate the delete of a currency in use (foreign key, Restrict) into a ConflictError', async () => {
      const currency = await currencyInUse();

      await expect(sut.delete(currency.id)).rejects.toMatchObject({ statusCode: 409, message: 'Operation conflicts with related records' });
      expect(await sut.exists(currency.id)).toBe(true);
    });
  });

  describe('findMany', () => {
    async function seedThree() {
      await sut.create({ name: 'DOLLAR', symbol: 'US$' });
      await sut.create({ name: 'EURO', symbol: 'EUR' });
      await sut.create({ name: 'REAL', symbol: 'R$' });
    }

    it('should order and paginate by the field and direction asked, counting them all', async () => {
      await seedThree();

      const first = await sut.findMany({}, { limit: 2, offset: 0, orderBy: 'name', orderDirection: 'desc' });
      const second = await sut.findMany({}, { limit: 2, offset: 2, orderBy: 'name', orderDirection: 'desc' });

      expect(first.items.map((item) => item.name)).toEqual(['REAL', 'EURO']);
      expect(second.items.map((item) => item.name)).toEqual(['DOLLAR']);
      expect([first.total, second.total]).toEqual([3, 3]);
    });

    it('should filter by the exact name or symbol', async () => {
      await seedThree();

      const byName = await sut.findMany({ name: 'EURO' });
      const bySymbol = await sut.findMany({ symbol: 'R$' });

      expect(byName.items.map((item) => item.name)).toEqual(['EURO']);
      expect(bySymbol.items.map((item) => item.name)).toEqual(['REAL']);
      expect(bySymbol.total).toBe(1);
    });

    it('should never return more than 100 records, whatever the limit', async () => {
      await prisma.financialCurrency.createMany({
        data: Array.from({ length: 105 }, (_, index) => ({ name: `CURRENCY ${index}`, symbol: 'C' })),
      });

      const { items, total } = await sut.findMany({}, { limit: 1000, orderBy: 'name' });

      expect(items).toHaveLength(100);
      expect(total).toBe(105);
    });
  });

  describe('update and delete', () => {
    it('should change the given fields and move updatedAt forward, keeping createdAt', async () => {
      const created = await sut.create({ name: 'BEFORE', symbol: 'B' });
      await new Promise((resolve) => setTimeout(resolve, 10));

      const updated = await sut.update(created.id, { symbol: 'AFTER' });

      expect(updated).toMatchObject({ id: created.id, name: 'BEFORE', symbol: 'AFTER' });
      expect(updated.createdAt).toEqual(created.createdAt);
      expect(updated.updatedAt.getTime()).toBeGreaterThan(created.updatedAt.getTime());
    });

    it('should translate a missing record (P2025) into a NotFoundError and a name already taken into a ConflictError', async () => {
      await sut.create({ name: 'TAKEN', symbol: 'T' });
      const other = await sut.create({ name: 'OTHER', symbol: 'O' });

      await expect(sut.update(MISSING_ID, { symbol: 'X' })).rejects.toBeInstanceOf(NotFoundError);
      await expect(sut.delete(MISSING_ID)).rejects.toBeInstanceOf(NotFoundError);
      await expect(sut.update(other.id, { name: 'TAKEN' })).rejects.toBeInstanceOf(ConflictError);
    });

    it('should find the ids that exist and the ids in use, and delete several at once', async () => {
      const inUse = await currencyInUse();
      const free = await sut.create({ name: 'FREE', symbol: 'F' });

      expect((await sut.findExistingIds([inUse.id, free.id, MISSING_ID])).sort()).toEqual([inUse.id, free.id].sort());
      expect(await sut.findIdsInUse([inUse.id, free.id])).toEqual([inUse.id]);

      await sut.deleteMany([free.id]);

      expect(await sut.exists(free.id)).toBe(false);
      expect(await sut.exists(inUse.id)).toBe(true);
    });

    it('should count a currency used by a bank account as in use too', async () => {
      const currency = await sut.create({ name: 'WITH ACCOUNT', symbol: 'WA' });
      const ledger = await prisma.ledger.create({ data: { name: 'PERSONAL', type: 'FIAT' } });
      await prisma.financialBankAccount.create({
        data: { name: 'MAIN ACCOUNT', type: 'PERSONAL', ledgerId: ledger.id, financialCurrencyId: currency.id },
      });

      expect(await sut.findIdsInUse([currency.id])).toEqual([currency.id]);
    });
  });
});
