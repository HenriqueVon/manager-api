import { describe, it, expect, vi } from 'vitest';
import { Prisma } from '@prisma/client';
import { prismaCall } from '../prisma-call';
import { ConflictError, NotFoundError } from '@shared/errors/app-error';

function knownRequestError(code: string, meta?: Record<string, unknown>) {
  return new Prisma.PrismaClientKnownRequestError('Prisma error', {
    code,
    clientVersion: 'test',
    meta,
  });
}

describe('prismaCall', () => {
  it('should return the result of the wrapped call', async () => {
    const result = await prismaCall(async () => ({ id: '1' }));

    expect(result).toEqual({ id: '1' });
  });

  it('should translate P2002 (unique constraint) into ConflictError', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const promise = prismaCall(async () => {
      throw knownRequestError('P2002', { modelName: 'Ledger', target: ['name'] });
    });

    await expect(promise).rejects.toBeInstanceOf(ConflictError);

    // Which model and columns conflicted, never the values
    const line = JSON.parse(warn.mock.calls.at(-1)![0] as string);
    expect(line).toMatchObject({ level: 'warn', event: 'unique_constraint_violation', model: 'Ledger', fields: ['name'] });
  });

  it('should translate P2025 (record not found) into NotFoundError', async () => {
    const promise = prismaCall(async () => {
      throw knownRequestError('P2025');
    });

    await expect(promise).rejects.toBeInstanceOf(NotFoundError);
    await expect(promise).rejects.toMatchObject({ statusCode: 404, code: 'NOT_FOUND' });
  });

  it('should translate P2003 (foreign key violation) into ConflictError', async () => {
    const promise = prismaCall(async () => {
      throw knownRequestError('P2003', { modelName: 'FinancialEntry' });
    });

    await expect(promise).rejects.toBeInstanceOf(ConflictError);
    await expect(promise).rejects.toMatchObject({
      statusCode : 409,
      code       : 'CONFLICT',
      message    : 'Operation conflicts with related records',
    });
  });

  it('should rethrow other Prisma known errors unchanged', async () => {
    const error = knownRequestError('P2000');

    await expect(prismaCall(async () => {
      throw error;
    })).rejects.toBe(error);
  });

  it('should rethrow non-Prisma errors unchanged', async () => {
    const error = new Error('boom');

    await expect(prismaCall(async () => {
      throw error;
    })).rejects.toBe(error);
  });
});
