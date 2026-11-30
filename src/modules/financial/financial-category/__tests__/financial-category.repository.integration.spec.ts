import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import { prisma } from '@services/database/prisma/prisma.client';
import { closeDatabase, resetDatabase } from '../../../../test/integration/database';
import { FinancialCategoryRepository } from '../repositories/financial-category.repository';
import { CreateFinancialCategoryDto } from '../dtos';
import { ConflictError, NotFoundError } from '@shared/errors/app-error';

const MISSING_ID = 'ckl8p2x1a0000x8kq3b0c9a1z';

// Runs the real repository against PostgreSQL (see vitest.integration.config.ts): the hierarchy with its
// ledger-scoped composite foreign key, the unique name under a parent, the CHECK that only a migration
// declares, the search and the references that keep a category in use.
describe('FinancialCategoryRepository (PostgreSQL)', () => {
  const sut = new FinancialCategoryRepository();
  let fixture: Awaited<ReturnType<typeof seed>>;

  async function seed() {
    const currency = await prisma.financialCurrency.create({ data: { name: 'REAL', symbol: 'R$' } });
    const [ledger, otherLedger] = await Promise.all([
      prisma.ledger.create({ data: { name: 'PERSONAL', type: 'FIAT' } }),
      prisma.ledger.create({ data: { name: 'BUSINESS', type: 'FIAT' } }),
    ]);
    const description = await prisma.financialDescription.create({ data: { description: 'ELECTRICITY BILL' } });
    const fund = await prisma.financialFund.create({ data: { name: 'WALLET', ledgerId: ledger.id, financialCurrencyId: currency.id } });
    const bankAccount = await prisma.financialBankAccount.create({
      data: { name: 'MAIN ACCOUNT', type: 'PERSONAL', ledgerId: ledger.id, financialCurrencyId: currency.id },
    });

    return { ledger, otherLedger, description, fund, bankAccount };
  }

  function category(overrides: Partial<CreateFinancialCategoryDto> = {}): CreateFinancialCategoryDto {
    return { name: 'HOME', type: 'EXPENSE', balance: 0, ledgerId: fixture.ledger.id, ...overrides };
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
    it('should store a root category with a generated id and the balance as Decimal', async () => {
      const created = await sut.create(category({ balance: 10.1 }));

      expect(created.id).toMatch(/^c[a-z0-9]{20,}$/);
      expect(created).toMatchObject({ name: 'HOME', type: 'EXPENSE', parentCategoryId: null });
      expect(created.balance.toFixed(2)).toBe('10.10');
      expect(await sut.findById(created.id)).toEqual(created);
      expect(await sut.findById(MISSING_ID)).toBeNull();
    });
  });

  describe('hierarchy and constraints', () => {
    it('should store a child whose parent belongs to the same ledger', async () => {
      const parent = await sut.create(category());

      const child = await sut.create(category({ name: 'ELECTRICITY', parentCategoryId: parent.id }));

      expect(child.parentCategoryId).toBe(parent.id);
    });

    it('should refuse a parent of another ledger, or a parent that does not exist, with a ConflictError', async () => {
      const otherParent = await sut.create(category({ name: 'OFFICE', ledgerId: fixture.otherLedger.id }));

      await expect(sut.create(category({ name: 'CHILD', parentCategoryId: otherParent.id }))).rejects.toBeInstanceOf(ConflictError);
      await expect(sut.create(category({ name: 'CHILD', parentCategoryId: MISSING_ID }))).rejects.toBeInstanceOf(ConflictError);
    });

    it('should refuse to move a category under a parent of another ledger', async () => {
      const otherParent = await sut.create(category({ name: 'OFFICE', ledgerId: fixture.otherLedger.id }));
      const child = await sut.create(category({ name: 'CHILD' }));

      await expect(sut.update(child.id, { parentCategoryId: otherParent.id })).rejects.toBeInstanceOf(ConflictError);
      expect((await sut.findById(child.id))?.parentCategoryId).toBeNull();
    });

    it('should refuse the same name under the same parent, and accept it under another parent or in another ledger', async () => {
      const home = await sut.create(category());
      const leisure = await sut.create(category({ name: 'LEISURE' }));
      await sut.create(category({ name: 'BILLS', parentCategoryId: home.id }));

      await expect(sut.create(category({ name: 'BILLS', parentCategoryId: home.id }))).rejects.toBeInstanceOf(ConflictError);
      await expect(sut.create(category({ name: 'BILLS', parentCategoryId: leisure.id }))).resolves.toBeDefined();
      await expect(sut.create(category({ name: 'HOME', ledgerId: fixture.otherLedger.id }))).resolves.toBeDefined();
    });

    // Known gap (ARCHITECTURE.md section 15): in PostgreSQL two NULLs are never equal, so the unique index does
    // not block a duplicate name among root categories. If the gap is closed, this test must change with it.
    it('should NOT block a duplicate name among root categories (known gap of the unique index)', async () => {
      await sut.create(category());

      await expect(sut.create(category())).resolves.toMatchObject({ name: 'HOME', parentCategoryId: null });
    });

    it('should refuse a category that is its own parent (CHECK declared only in a migration)', async () => {
      const created = await sut.create(category());

      await expect(sut.update(created.id, { parentCategoryId: created.id })).rejects.toThrow();
      expect((await sut.findById(created.id))?.parentCategoryId).toBeNull();
    });

    it('should refuse a name longer than the column (VarChar(100))', async () => {
      await expect(sut.create(category({ name: 'X'.repeat(101) }))).rejects.toThrow();
      await expect(sut.create(category({ name: 'X'.repeat(100) }))).resolves.toBeDefined();
    });

    it('should translate the delete of a parent that has children (Restrict) into a ConflictError', async () => {
      const parent = await sut.create(category());
      await sut.create(category({ name: 'CHILD', parentCategoryId: parent.id }));

      await expect(sut.delete(parent.id)).rejects.toMatchObject({ statusCode: 409, message: 'Operation conflicts with related records' });
      expect(await sut.findById(parent.id)).not.toBeNull();
    });
  });

  describe('findMany', () => {
    // Same type and timestamps: only the id tie-breaker keeps the order, and so the pages, stable
    async function seedFive() {
      await prisma.financialCategory.createMany({
        data: ['ct-1', 'ct-2', 'ct-3', 'ct-4', 'ct-5'].map((id) => ({
          id, name: `CATEGORY ${id.toUpperCase()}`, type: 'EXPENSE' as const, ledgerId: fixture.ledger.id,
        })),
      });
    }

    it('should list by name by default, and count them all', async () => {
      await seedFive();

      const { items, total } = await sut.findMany();

      expect(total).toBe(5);
      expect(items.map((item) => item.id)).toEqual(['ct-1', 'ct-2', 'ct-3', 'ct-4', 'ct-5']);
    });

    it('should paginate without repeating or skipping a record', async () => {
      await seedFive();

      const pages = await Promise.all([0, 2, 4].map((offset) => sut.findMany({}, { limit: 2, offset, orderBy: 'type' })));

      expect(pages.map((page) => page.total)).toEqual([5, 5, 5]);
      expect(pages.flatMap((page) => page.items.map((item) => item.id))).toEqual(['ct-1', 'ct-2', 'ct-3', 'ct-4', 'ct-5']);
    });

    it('should filter by type, ledger and parent, and find every word of the search in the name', async () => {
      const home = await sut.create(category());
      await sut.create(category({ name: 'HOME ELECTRICITY', parentCategoryId: home.id }));
      await sut.create(category({ name: 'SALARY', type: 'INCOME' }));
      await sut.create(category({ name: 'HOME OFFICE', ledgerId: fixture.otherLedger.id }));
      const names = async (...args: Parameters<typeof sut.findMany>) => (await sut.findMany(...args)).items.map((item) => item.name);

      expect(await names({ type: 'INCOME' })).toEqual(['SALARY']);
      expect(await names({ ledgerId: fixture.otherLedger.id })).toEqual(['HOME OFFICE']);
      expect(await names({ parentCategoryId: home.id })).toEqual(['HOME ELECTRICITY']);
      expect(await names({ ledgerId: fixture.ledger.id }, {}, 'home  electricity')).toEqual(['HOME ELECTRICITY']);
    });
  });

  describe('update and delete', () => {
    it('should change the given fields and move updatedAt forward, keeping createdAt', async () => {
      const created = await sut.create(category());
      await new Promise((resolve) => setTimeout(resolve, 10));

      const updated = await sut.update(created.id, { type: 'INCOME', balance: 20.5 });

      expect(updated).toMatchObject({ id: created.id, name: 'HOME', type: 'INCOME' });
      expect(updated.balance.toFixed(2)).toBe('20.50');
      expect(updated.createdAt).toEqual(created.createdAt);
      expect(updated.updatedAt.getTime()).toBeGreaterThan(created.updatedAt.getTime());
    });

    it('should translate a missing record (P2025) into a NotFoundError', async () => {
      await expect(sut.update(MISSING_ID, { balance: 1 })).rejects.toBeInstanceOf(NotFoundError);
      await expect(sut.delete(MISSING_ID)).rejects.toBeInstanceOf(NotFoundError);
    });

    it('should find the ids in use by a child, an entry or a fund transaction, and delete several at once', async () => {
      const withChild = await sut.create(category({ name: 'WITH A CHILD' }));
      await sut.create(category({ name: 'CHILD', parentCategoryId: withChild.id }));
      const inEntry = await sut.create(category({ name: 'IN AN ENTRY' }));
      const inTransaction = await sut.create(category({ name: 'IN A TRANSACTION' }));
      const free = await sut.create(category({ name: 'FREE' }));
      await prisma.financialEntry.create({
        data: {
          type                   : 'PAYABLE', dueDate                : new Date('2026-03-10T00:00:00.000Z'), amount                 : 10, ledgerId               : fixture.ledger.id,
          financialDescriptionId : fixture.description.id, financialFundId        : fixture.fund.id, financialCategoryId    : inEntry.id,
        },
      });
      await prisma.financialFundTransaction.create({
        data: {
          transactionDate        : new Date('2026-03-10T00:00:00.000Z'), amountCredit           : 10, ledgerId               : fixture.ledger.id,
          financialDescriptionId : fixture.description.id, financialFundId        : fixture.fund.id,
          financialCategoryId    : inTransaction.id, financialBankAccountId : fixture.bankAccount.id,
        },
      });

      expect((await sut.findExistingIds([free.id, MISSING_ID])).sort()).toEqual([free.id]);
      expect((await sut.findIdsInUse([withChild.id, inEntry.id, inTransaction.id, free.id])).sort())
        .toEqual([withChild.id, inEntry.id, inTransaction.id].sort());

      await sut.deleteMany([free.id]);

      expect(await sut.findById(free.id)).toBeNull();
      expect(await sut.findById(inEntry.id)).not.toBeNull();
    });
  });
});
