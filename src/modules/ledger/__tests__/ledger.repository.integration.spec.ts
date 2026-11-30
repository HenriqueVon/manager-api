import { describe, it, expect, beforeEach, afterAll, vi, type MockInstance } from 'vitest';
import { prisma } from '@services/database/prisma/prisma.client';
import { closeDatabase, resetDatabase } from '../../../test/integration/database';
import { LedgerRepository } from '../repositories/ledger.repository';
import { ConflictError, NotFoundError } from '@shared/errors/app-error';
import { requestContext } from '@shared/logging/request-context';

const MISSING_ID = 'ckl8p2x1a0000x8kq3b0c9a1z';

// Runs the real repository against PostgreSQL (see vitest.integration.config.ts). What the mocks of the
// unit specs cannot show: constraints, column limits, ordering and pagination, and the Prisma errors
// that prismaCall translates.
describe('LedgerRepository (PostgreSQL)', () => {
  const sut = new LedgerRepository();
  let warn: MockInstance<typeof console.warn>;

  beforeEach(async () => {
    warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await resetDatabase();
  });

  afterAll(async () => {
    await closeDatabase();
  });

  // A ledger with one bank account, which keeps it in use
  async function ledgerInUse() {
    const ledger = await sut.create({ name: 'IN USE', type: 'FIAT' });
    const currency = await prisma.financialCurrency.create({ data: { name: 'REAL', symbol: 'R$' } });
    await prisma.financialBankAccount.create({
      data: { name: 'MAIN ACCOUNT', type: 'PERSONAL', ledgerId: ledger.id, financialCurrencyId: currency.id },
    });

    return ledger;
  }

  describe('create and find', () => {
    it('should store a record with a generated id and timestamps', async () => {
      const created = await sut.create({ name: 'PERSONAL', type: 'FIAT' });

      expect(created.id).toMatch(/^c[a-z0-9]{20,}$/);
      expect(created).toMatchObject({ name: 'PERSONAL', type: 'FIAT' });
      expect(created.createdAt).toBeInstanceOf(Date);
      expect(created.updatedAt).toBeInstanceOf(Date);
      expect(await sut.findById(created.id)).toEqual(created);
    });

    it('should find a record by its unique name, and return null when there is none', async () => {
      const created = await sut.create({ name: 'FINDABLE', type: 'CRYPTO' });

      expect(await sut.findByName('FINDABLE')).toEqual(created);
      expect(await sut.findByName('MISSING')).toBeNull();
      expect(await sut.findById(MISSING_ID)).toBeNull();
    });
  });

  describe('constraints', () => {
    it('should translate the unique constraint on the name into a ConflictError', async () => {
      await sut.create({ name: 'UNIQUE', type: 'FIAT' });

      await expect(sut.create({ name: 'UNIQUE', type: 'MIXED' })).rejects.toBeInstanceOf(ConflictError);
    });

    it('should log the model and the fields of a unique violation, with the id of the request, never the values', async () => {
      await sut.create({ name: 'SECRET VALUE', type: 'FIAT' });

      // The error comes from the real database through the pg adapter: this is the shape prismaCall must read.
      // Another version of the adapter may report the constraint differently, and then this test fails.
      await expect(
        requestContext.run({ requestId: 'req-from-test' }, () => sut.create({ name: 'SECRET VALUE', type: 'FIAT' }))
      ).rejects.toBeInstanceOf(ConflictError);

      const lines = warn.mock.calls.map(([line]) => JSON.parse(line as string));
      expect(lines).toEqual([
        expect.objectContaining({ event: 'unique_constraint_violation', requestId: 'req-from-test', model: 'Ledger', fields: ['name'] }),
      ]);
      expect(JSON.stringify(lines)).not.toContain('SECRET VALUE');
    });

    it('should refuse a name longer than the column (VarChar(100)), which the Zod schema also limits', async () => {
      await expect(sut.create({ name: 'X'.repeat(101), type: 'FIAT' })).rejects.toThrow();
      await expect(sut.create({ name: 'X'.repeat(100), type: 'FIAT' })).resolves.toMatchObject({ name: 'X'.repeat(100) });
    });

    it('should translate the delete of a ledger in use (foreign key, Restrict) into a ConflictError', async () => {
      const ledger = await ledgerInUse();

      await expect(sut.delete(ledger.id)).rejects.toMatchObject({
        statusCode : 409,
        message    : 'Operation conflicts with related records',
      });
      expect(await sut.findById(ledger.id)).not.toBeNull();
    });
  });

  describe('findMany', () => {
    // Same name prefix and timestamps: only the id tie-breaker keeps the order, and so the pages, stable
    async function seedFive() {
      await prisma.ledger.createMany({
        data: ['lg-1', 'lg-2', 'lg-3', 'lg-4', 'lg-5'].map((id) => ({ id, name: `LEDGER ${id.toUpperCase()}`, type: 'FIAT' as const })),
      });
    }

    it('should list by name by default, and count them all', async () => {
      await seedFive();

      const { items, total } = await sut.findMany();

      expect(total).toBe(5);
      expect(items.map((item) => item.id)).toEqual(['lg-1', 'lg-2', 'lg-3', 'lg-4', 'lg-5']);
    });

    it('should paginate without repeating or skipping a record', async () => {
      await seedFive();

      const pages = await Promise.all([0, 2, 4].map((offset) => sut.findMany({}, { limit: 2, offset, orderBy: 'type' })));

      expect(pages.map((page) => page.total)).toEqual([5, 5, 5]);
      expect(pages.flatMap((page) => page.items.map((item) => item.id))).toEqual(['lg-1', 'lg-2', 'lg-3', 'lg-4', 'lg-5']);
    });

    it('should filter by type and find every word of the search in the name', async () => {
      await sut.create({ name: 'HOUSE EXPENSES', type: 'FIAT' });
      await sut.create({ name: 'HOUSE CRYPTO', type: 'CRYPTO' });
      await sut.create({ name: 'TRAVEL', type: 'FIAT' });

      const fiat = await sut.findMany({ type: 'FIAT' });
      const search = await sut.findMany({}, {}, 'house  expenses');

      expect(fiat.items.map((item) => item.name)).toEqual(['HOUSE EXPENSES', 'TRAVEL']);
      expect(search.items.map((item) => item.name)).toEqual(['HOUSE EXPENSES']);
    });

    it('should never return more than 100 records, whatever the limit', async () => {
      await prisma.ledger.createMany({
        data: Array.from({ length: 105 }, (_, index) => ({ id: `bulk-${index}`, name: `BULK ${index}`, type: 'FIAT' as const })),
      });

      const { items, total } = await sut.findMany({}, { limit: 1000 });

      expect(items).toHaveLength(100);
      expect(total).toBe(105);
    });
  });

  describe('update and delete', () => {
    it('should change the given fields and move updatedAt forward, keeping createdAt', async () => {
      const created = await sut.create({ name: 'BEFORE', type: 'FIAT' });
      await new Promise((resolve) => setTimeout(resolve, 10));

      const updated = await sut.update(created.id, { type: 'MIXED' });

      expect(updated).toMatchObject({ id: created.id, name: 'BEFORE', type: 'MIXED' });
      expect(updated.createdAt).toEqual(created.createdAt);
      expect(updated.updatedAt.getTime()).toBeGreaterThan(created.updatedAt.getTime());
    });

    it('should translate a record that does not exist (P2025) into a NotFoundError', async () => {
      await expect(sut.update(MISSING_ID, { name: 'NOBODY' })).rejects.toBeInstanceOf(NotFoundError);
      await expect(sut.delete(MISSING_ID)).rejects.toBeInstanceOf(NotFoundError);
    });

    it('should translate a name that belongs to another record into a ConflictError', async () => {
      await sut.create({ name: 'TAKEN', type: 'FIAT' });
      const other = await sut.create({ name: 'OTHER', type: 'FIAT' });

      await expect(sut.update(other.id, { name: 'TAKEN' })).rejects.toBeInstanceOf(ConflictError);
    });

    it('should find the ids that exist and the ids in use, and delete several at once', async () => {
      const inUse = await ledgerInUse();
      const free = await sut.create({ name: 'FREE', type: 'FIAT' });

      expect((await sut.findExistingIds([inUse.id, free.id, MISSING_ID])).sort()).toEqual([inUse.id, free.id].sort());
      expect(await sut.findIdsInUse([inUse.id, free.id])).toEqual([inUse.id]);

      await sut.deleteMany([free.id]);

      expect(await sut.findById(free.id)).toBeNull();
      expect(await sut.findById(inUse.id)).not.toBeNull();
    });
  });
});
