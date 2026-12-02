import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import { prisma } from '@services/database/prisma/prisma.client';
import { closeDatabase, resetDatabase } from '../../../../test/integration/database';
import { FinancialBankAccountRepository } from '../repositories/financial-bank-account.repository';
import { CreateFinancialBankAccountDto } from '../dtos';
import { ConflictError, NotFoundError } from '@shared/errors/app-error';

const MISSING_ID = 'ckl8p2x1a0000x8kq3b0c9a1z';

// Runs the real repository against PostgreSQL (see vitest.integration.config.ts): the unique name, the
// foreign keys to the ledger and the currency, the Decimal balance and the references that keep an account in use.
describe('FinancialBankAccountRepository (PostgreSQL)', () => {
  const sut = new FinancialBankAccountRepository();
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

    return { real, dollar, ledger, otherLedger };
  }

  function account(overrides: Partial<CreateFinancialBankAccountDto> = {}): CreateFinancialBankAccountDto {
    return {
      name                : 'MAIN ACCOUNT',
      type                : 'PERSONAL',
      ledgerId            : fixture.ledger.id,
      financialCurrencyId : fixture.real.id,
      ...overrides,
    };
  }

  // A bank account with one fund transaction, which keeps it in use
  async function accountInUse(name: string) {
    const created = await sut.create(account({ name }));
    const fund = await prisma.financialFund.create({
      data: { name: `FUND OF ${name}`, ledgerId: fixture.ledger.id, financialCurrencyId: fixture.real.id },
    });
    const category = await prisma.financialCategory.create({ data: { name: `CATEGORY OF ${name}`, type: 'EXPENSE', ledgerId: fixture.ledger.id } });
    const description = await prisma.financialDescription.create({ data: { description: `DESCRIPTION OF ${name}` } });
    await prisma.financialFundTransaction.create({
      data: {
        transactionDate        : new Date('2026-03-10T00:00:00.000Z'), amountCredit           : 10,
        ledgerId               : fixture.ledger.id, financialDescriptionId : description.id, financialFundId        : fund.id,
        financialCategoryId    : category.id, financialBankAccountId : created.id,
      },
    });

    return created;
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
    it('should store a record with a generated id and the balance as Decimal starting at 0, and read back a column without balance as null', async () => {
      const withBalance = await sut.create(account());
      const withoutBalance = await prisma.financialBankAccount.create({
        data: { name: 'EMPTY ACCOUNT', type: 'PERSONAL', ledgerId: fixture.ledger.id, financialCurrencyId: fixture.real.id },
      });

      expect(withBalance.id).toMatch(/^c[a-z0-9]{20,}$/);
      expect(withBalance.balance?.toFixed(2)).toBe('0.00');
      expect((await sut.findById(withoutBalance.id))?.balance).toBeNull();
      expect(await sut.findById(withBalance.id)).toEqual(withBalance);
      expect(await sut.findByName('MAIN ACCOUNT')).toEqual(withBalance);
      expect(await sut.findByName('MISSING')).toBeNull();
      expect(await sut.exists(withBalance.id)).toBe(true);
      expect(await sut.exists(MISSING_ID)).toBe(false);
    });
  });

  describe('constraints', () => {
    it('should translate the unique constraint on the name into a ConflictError', async () => {
      await sut.create(account());

      await expect(sut.create(account({ type: 'BUSINESS' }))).rejects.toBeInstanceOf(ConflictError);
    });

    it('should refuse a name longer than the column (VarChar(100))', async () => {
      await expect(sut.create(account({ name: 'X'.repeat(101) }))).rejects.toThrow();
      await expect(sut.create(account({ name: 'X'.repeat(100) }))).resolves.toBeDefined();
    });

    it('should refuse a ledger or a currency that does not exist (foreign key) with a ConflictError', async () => {
      await expect(sut.create(account({ ledgerId: MISSING_ID }))).rejects.toBeInstanceOf(ConflictError);
      await expect(sut.create(account({ financialCurrencyId: MISSING_ID }))).rejects.toBeInstanceOf(ConflictError);
    });

    it('should keep the ledger and the currency of an account (Restrict)', async () => {
      await sut.create(account());

      await expect(prisma.ledger.delete({ where: { id: fixture.ledger.id } })).rejects.toThrow();
      await expect(prisma.financialCurrency.delete({ where: { id: fixture.real.id } })).rejects.toThrow();
    });

    it('should translate the delete of an account with fund transactions (foreign key, Restrict) into a ConflictError', async () => {
      const inUse = await accountInUse('IN USE');

      await expect(sut.delete(inUse.id)).rejects.toMatchObject({ statusCode: 409, message: 'Operation conflicts with related records' });
      expect(await sut.exists(inUse.id)).toBe(true);
    });
  });

  describe('findMany', () => {
    async function seedThree() {
      const personal = await sut.create(account({ name: 'A PERSONAL REAL' }));
      await prisma.financialBankAccount.update({ where: { id: personal.id }, data: { balance: 5 } });
      await sut.create(account({ name: 'B BUSINESS REAL', type: 'BUSINESS', ledgerId: fixture.otherLedger.id }));
      await sut.create(account({ name: 'C PERSONAL DOLLAR', financialCurrencyId: fixture.dollar.id }));
    }

    it('should order and paginate by the field and direction asked, counting them all', async () => {
      await seedThree();

      const first = await sut.findMany({}, { limit: 2, offset: 0, orderBy: 'name', orderDirection: 'desc' });
      const second = await sut.findMany({}, { limit: 2, offset: 2, orderBy: 'name', orderDirection: 'desc' });

      expect(first.items.map((item) => item.name)).toEqual(['C PERSONAL DOLLAR', 'B BUSINESS REAL']);
      expect(second.items.map((item) => item.name)).toEqual(['A PERSONAL REAL']);
      expect([first.total, second.total]).toEqual([3, 3]);
    });

    it('should filter by type, ledger, currency and balance', async () => {
      await seedThree();
      const names = async (filters: Parameters<typeof sut.findMany>[0]) =>
        (await sut.findMany(filters, { orderBy: 'name' })).items.map((item) => item.name);

      expect(await names({ type: 'BUSINESS' })).toEqual(['B BUSINESS REAL']);
      expect(await names({ ledgerId: fixture.ledger.id })).toEqual(['A PERSONAL REAL', 'C PERSONAL DOLLAR']);
      expect(await names({ financialCurrencyId: fixture.dollar.id })).toEqual(['C PERSONAL DOLLAR']);
      expect(await names({ balance: 5 as never })).toEqual(['A PERSONAL REAL']);
    });
  });

  describe('update and delete', () => {
    it('should change the given fields and move updatedAt forward, keeping createdAt', async () => {
      const created = await sut.create(account());
      await new Promise((resolve) => setTimeout(resolve, 10));

      const updated = await sut.update(created.id, { type: 'BUSINESS' });

      expect(updated).toMatchObject({ id: created.id, name: 'MAIN ACCOUNT', type: 'BUSINESS' });
      expect(updated.createdAt).toEqual(created.createdAt);
      expect(updated.updatedAt.getTime()).toBeGreaterThan(created.updatedAt.getTime());
    });

    it('should translate a missing record (P2025) into a NotFoundError and a name already taken into a ConflictError', async () => {
      await sut.create(account({ name: 'TAKEN' }));
      const other = await sut.create(account({ name: 'OTHER' }));

      await expect(sut.update(MISSING_ID, { name: 'MISSING' })).rejects.toBeInstanceOf(NotFoundError);
      await expect(sut.delete(MISSING_ID)).rejects.toBeInstanceOf(NotFoundError);
      await expect(sut.update(other.id, { name: 'TAKEN' })).rejects.toBeInstanceOf(ConflictError);
    });

    it('should find the ids that exist and the ids in use, and delete several at once', async () => {
      const inUse = await accountInUse('IN USE');
      const free = await sut.create(account({ name: 'FREE' }));

      expect((await sut.findExistingIds([inUse.id, free.id, MISSING_ID])).sort()).toEqual([inUse.id, free.id].sort());
      expect(await sut.findIdsInUse([inUse.id, free.id])).toEqual([inUse.id]);

      await sut.deleteMany([free.id]);

      expect(await sut.exists(free.id)).toBe(false);
      expect(await sut.exists(inUse.id)).toBe(true);
    });
  });
});
