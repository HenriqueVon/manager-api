import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import { prisma } from '@services/database/prisma/prisma.client';
import { closeDatabase, resetDatabase } from '../../../../test/integration/database';
import { FinancialPaymentMethodRepository } from '../repositories/financial-payment-method.repository';
import { ConflictError, NotFoundError } from '@shared/errors/app-error';

const MISSING_ID = 'ckl8p2x1a0000x8kq3b0c9a1z';

// Runs the real repository against PostgreSQL (see vitest.integration.config.ts): the unique name, the
// column limit, ordering and pagination, and the Prisma errors that prismaCall translates.
describe('FinancialPaymentMethodRepository (PostgreSQL)', () => {
  const sut = new FinancialPaymentMethodRepository();

  beforeEach(async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await resetDatabase();
  });

  afterAll(async () => {
    await closeDatabase();
  });

  it('should store a record with a generated id and find it by id and by name', async () => {
    const created = await sut.create({ name: 'CREDIT CARD' });

    expect(created.id).toMatch(/^c[a-z0-9]{20,}$/);
    expect(await sut.findById(created.id)).toEqual(created);
    expect(await sut.findByName('CREDIT CARD')).toEqual(created);
    expect(await sut.findByName('MISSING')).toBeNull();
    expect(await sut.exists(created.id)).toBe(true);
    expect(await sut.exists(MISSING_ID)).toBe(false);
  });

  it('should translate the unique constraint on the name into a ConflictError', async () => {
    await sut.create({ name: 'PIX' });

    await expect(sut.create({ name: 'PIX' })).rejects.toBeInstanceOf(ConflictError);
  });

  it('should refuse a name longer than the column (VarChar(100))', async () => {
    await expect(sut.create({ name: 'X'.repeat(101) })).rejects.toThrow();
    await expect(sut.create({ name: 'X'.repeat(100) })).resolves.toBeDefined();
  });

  it('should order and paginate by the field and direction asked, counting them all', async () => {
    await prisma.financialPaymentMethod.createMany({ data: ['CASH', 'DEBIT CARD', 'PIX'].map((name) => ({ name })) });

    const first = await sut.findMany({}, { limit: 2, offset: 0, orderBy: 'name', orderDirection: 'desc' });
    const second = await sut.findMany({}, { limit: 2, offset: 2, orderBy: 'name', orderDirection: 'desc' });
    const filtered = await sut.findMany({ name: 'CASH' });

    expect(first.items.map((item) => item.name)).toEqual(['PIX', 'DEBIT CARD']);
    expect(second.items.map((item) => item.name)).toEqual(['CASH']);
    expect([first.total, second.total]).toEqual([3, 3]);
    expect(filtered.items.map((item) => item.name)).toEqual(['CASH']);
  });

  it('should never return more than 100 records, whatever the limit', async () => {
    await prisma.financialPaymentMethod.createMany({ data: Array.from({ length: 105 }, (_, index) => ({ name: `METHOD ${index}` })) });

    const { items, total } = await sut.findMany({}, { limit: 1000, orderBy: 'name' });

    expect(items).toHaveLength(100);
    expect(total).toBe(105);
  });

  it('should change the given fields and move updatedAt forward, keeping createdAt', async () => {
    const created = await sut.create({ name: 'BEFORE' });
    await new Promise((resolve) => setTimeout(resolve, 10));

    const updated = await sut.update(created.id, { name: 'AFTER' });

    expect(updated).toMatchObject({ id: created.id, name: 'AFTER' });
    expect(updated.createdAt).toEqual(created.createdAt);
    expect(updated.updatedAt.getTime()).toBeGreaterThan(created.updatedAt.getTime());
  });

  it('should translate a missing record (P2025) into a NotFoundError and a name already taken into a ConflictError', async () => {
    await sut.create({ name: 'TAKEN' });
    const other = await sut.create({ name: 'OTHER' });

    await expect(sut.update(MISSING_ID, { name: 'X' })).rejects.toBeInstanceOf(NotFoundError);
    await expect(sut.delete(MISSING_ID)).rejects.toBeInstanceOf(NotFoundError);
    await expect(sut.update(other.id, { name: 'TAKEN' })).rejects.toBeInstanceOf(ConflictError);
  });

  it('should find the ids that exist and delete several at once', async () => {
    const first = await sut.create({ name: 'FIRST' });
    const second = await sut.create({ name: 'SECOND' });

    expect((await sut.findExistingIds([first.id, second.id, MISSING_ID])).sort()).toEqual([first.id, second.id].sort());

    await sut.deleteMany([first.id]);

    expect(await sut.exists(first.id)).toBe(false);
    expect(await sut.exists(second.id)).toBe(true);
  });
});
