import { injectable } from 'tsyringe';
import { prisma } from '@services/database/prisma/prisma.client';
import { FinancialFundTransaction, Prisma } from '@prisma/client';
import { IFinancialFundTransactionRepository } from './ifinancial-fund-transaction.repository';
import { CreateFinancialFundTransactionDto, UpdateFinancialFundTransactionDto } from '../dtos';
import { prismaCall } from '@shared/database/prisma/prisma-call';
import { NotFoundError } from '@shared/errors/app-error';
import { DateRangeDto } from '@shared/dtos/date-range.dto';
import { ListParamsDto } from '@shared/dtos/list-params.dto';
import { PaginatedResponseDto } from '@shared/dtos/paginated-response.dto';

// The rows whose balance a fund transaction changes
interface BalanceOwners {
  fundIds: string[];
  categoryIds: string[];
  bankAccountIds: string[];
}

const BALANCE_OWNER_COLUMNS = { financialFundId: true, financialCategoryId: true, financialBankAccountId: true } as const;

@injectable()
export class FinancialFundTransactionRepository implements IFinancialFundTransactionRepository {
  async create(data: CreateFinancialFundTransactionDto): Promise<FinancialFundTransaction> {
    return prismaCall(() => prisma.$transaction(async (tx) => {
      const owners: BalanceOwners = {
        fundIds        : [data.financialFundId],
        categoryIds    : [data.financialCategoryId],
        bankAccountIds : [data.financialBankAccountId],
      };

      // A row that does not exist locks nothing; the insert then fails on the foreign key, as it did before.
      await this.lockBalanceOwners(tx, owners);

      const transaction = await tx.financialFundTransaction.create({ data });

      await this.recalculateBalances(tx, owners);

      return transaction;
    }));
  }

  async findById(id: string): Promise<FinancialFundTransaction | null> {
    return prisma.financialFundTransaction.findUnique({
      where: { id },
    });
  }
  async findMany(
    filters: Partial<FinancialFundTransaction> = {},
    params: ListParamsDto = {},
    transactionDateRange: DateRangeDto = {}
  ): Promise<PaginatedResponseDto<FinancialFundTransaction>> {
    const limit = Math.min(params.limit ?? 20, 100);
    const offset = params.offset ?? 0;

    const { transactionDate, amountCredit, amountDebit, additionalDescription, ledgerId, financialDescriptionId, financialFundId, financialCategoryId, financialBankAccountId } = filters;

    // An exact transactionDate wins over the range; a range with no ends matches every date
    const where: Prisma.FinancialFundTransactionWhereInput = {
      transactionDate: transactionDate ?? { gte: transactionDateRange.from, lte: transactionDateRange.to },
      amountCredit, amountDebit, additionalDescription, ledgerId, financialDescriptionId, financialFundId, financialCategoryId, financialBankAccountId,
    };

    // Without an order the database may repeat or skip rows between pages, and many transactions share a date.
    // The id breaks ties, so the order is always total.
    const sortBy = params.orderBy ?? 'transactionDate';
    const orderBy: Array<Record<string, 'asc' | 'desc'>> = [
      { [sortBy]: params.orderDirection ?? 'asc' },
    ];

    if (sortBy !== 'id') {
      orderBy.push({ id: 'asc' });
    }

    const [items, total] = await Promise.all([
      prisma.financialFundTransaction.findMany({
        where,
        skip : offset,
        take : limit,
        orderBy,
      }),
      prisma.financialFundTransaction.count({ where }),
    ]);

    return {
      items,
      total,
    };    
  }

  async update(id: string, data: UpdateFinancialFundTransactionDto): Promise<FinancialFundTransaction> {
    return prismaCall(() =>
      prisma.financialFundTransaction.update({
        where: { id },
        data,
      })
    );
  }

  async delete(id: string): Promise<void> {
    const deleted = await this.deleteWithBalances([id]);

    if (deleted === 0) {
      throw new NotFoundError();
    }
  }

  async findExistingIds(ids: string[]): Promise<string[]> {
    const records = await prisma.financialFundTransaction.findMany({
      where  : { id: { in: ids } },
      select : { id: true },
    });

    return records.map((record) => record.id);
  }

  async deleteMany(ids: string[]): Promise<void> {
    await this.deleteWithBalances(ids);
  }

  async exists(id: string): Promise<boolean> {
    const count = await prisma.financialFundTransaction.count({ where: { id } });
    return count > 0;
  }

  // Deletes the transactions and recalculates the balances they were part of, in one database transaction.
  // Returns how many were deleted: ids that do not exist are skipped.
  private async deleteWithBalances(ids: string[]): Promise<number> {
    return prismaCall(() => prisma.$transaction(async (tx) => {
      const found = await tx.financialFundTransaction.findMany({ where: { id: { in: ids } }, select: BALANCE_OWNER_COLUMNS });
      const owners = this.balanceOwnersOf(found);

      await this.lockBalanceOwners(tx, owners);
      const { count } = await tx.financialFundTransaction.deleteMany({ where: { id: { in: ids } } });
      await this.recalculateBalances(tx, owners);

      return count;
    }));
  }

  private balanceOwnersOf(transactions: Array<{ financialFundId: string; financialCategoryId: string; financialBankAccountId: string }>): BalanceOwners {
    const distinct = (values: string[]) => [...new Set(values)].sort();

    return {
      fundIds        : distinct(transactions.map((transaction) => transaction.financialFundId)),
      categoryIds    : distinct(transactions.map((transaction) => transaction.financialCategoryId)),
      bankAccountIds : distinct(transactions.map((transaction) => transaction.financialBankAccountId)),
    };
  }

  // Locks the rows whose balance is about to change, always in the same order (fund, category, bank account,
  // each one by id), so two concurrent requests never wait on each other in a cycle.
  private async lockBalanceOwners(tx: Prisma.TransactionClient, owners: BalanceOwners): Promise<void> {
    await tx.$queryRaw`SELECT id FROM financial_funds WHERE id = ANY(${owners.fundIds}::text[]) ORDER BY id FOR NO KEY UPDATE`;
    await tx.$queryRaw`SELECT id FROM financial_categories WHERE id = ANY(${owners.categoryIds}::text[]) ORDER BY id FOR NO KEY UPDATE`;
    await tx.$queryRaw`SELECT id FROM financial_bank_accounts WHERE id = ANY(${owners.bankAccountIds}::text[]) ORDER BY id FOR NO KEY UPDATE`;
  }

  // Each balance is the total of the credits minus the debits of the transactions that point at the row, as the
  // database sees them inside this transaction. The sum runs in the database, in numeric, never in JavaScript.
  private async recalculateBalances(tx: Prisma.TransactionClient, owners: BalanceOwners): Promise<void> {
    await tx.$executeRaw`
      UPDATE financial_funds AS owner
      SET balance = COALESCE((SELECT SUM(amount_credit - amount_debit) FROM financial_fund_transactions WHERE financial_fund_id = owner.id), 0), updated_at = now()
      WHERE owner.id = ANY(${owners.fundIds}::text[])`;
    await tx.$executeRaw`
      UPDATE financial_categories AS owner
      SET balance = COALESCE((SELECT SUM(amount_credit - amount_debit) FROM financial_fund_transactions WHERE financial_category_id = owner.id), 0), updated_at = now()
      WHERE owner.id = ANY(${owners.categoryIds}::text[])`;
    await tx.$executeRaw`
      UPDATE financial_bank_accounts AS owner
      SET balance = COALESCE((SELECT SUM(amount_credit - amount_debit) FROM financial_fund_transactions WHERE financial_bank_account_id = owner.id), 0), updated_at = now()
      WHERE owner.id = ANY(${owners.bankAccountIds}::text[])`;
  }
}
