import { Prisma } from '@prisma/client';
import { ConflictError, NotFoundError } from '../../errors/app-error';
import { logger } from '../../logging/logger';

function extractUniqueFields(err: any): string[] | undefined {
  // Prisma Adapter format
  const fields = err?.meta?.driverAdapterError?.cause?.constraint?.fields;
  if (Array.isArray(fields) && fields.length) return fields;
  
  const target = err?.meta?.target;
  if (Array.isArray(target) && target.length) return target;

  if (typeof target === 'string' && target) return [target];

  return undefined;
}


export async function prismaCall<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError) {
      if (err.code === 'P2002') {
        const model = (err.meta as any)?.modelName;
        const fields = extractUniqueFields(err);

        // Which model and columns conflicted, never the values
        logger.warn('unique_constraint_violation', { model, fields });
        throw new ConflictError();
      }

      // Record to update/delete does not exist
      if (err.code === 'P2025') {
        throw new NotFoundError();
      }

      // Foreign key violation:
      if (err.code === 'P2003') {
        throw new ConflictError('Operation conflicts with related records');
      }
    }

    throw err;
  }
}
