import { injectable } from 'tsyringe';
import { prisma } from '@services/database/prisma/prisma.client';
import { FinancialFundTransaction, Prisma } from '@prisma/client';
import { IFinancialFundTransactionRepository } from './ifinancial-fund-transaction.repository';
import { CreateFinancialFundTransactionDto, UpdateFinancialFundTransactionDto } from '../dtos';
import { prismaCall } from '@shared/database/prisma/prisma-call';
import { DateRangeDto } from '@shared/dtos/date-range.dto';
import { ListParamsDto } from '@shared/dtos/list-params.dto';
import { PaginatedResponseDto } from '@shared/dtos/paginated-response.dto';

@injectable()
export class FinancialFundTransactionRepository implements IFinancialFundTransactionRepository {
  async create(data: CreateFinancialFundTransactionDto): Promise<FinancialFundTransaction> {
    return prismaCall(() => prisma.$transaction(async (tx) => {
      // Lock the three balances in one fixed order (fund, category, bank account), so two concurrent inserts
      // never wait on each other in a cycle. A row that does not exist locks nothing; the insert below then
      // fails on the foreign key, as it did before.
      await tx.$queryRaw`SELECT id FROM financial_funds WHERE id = ${data.financialFundId} FOR NO KEY UPDATE`;
      await tx.$queryRaw`SELECT id FROM financial_categories WHERE id = ${data.financialCategoryId} FOR NO KEY UPDATE`;
      await tx.$queryRaw`SELECT id FROM financial_bank_accounts WHERE id = ${data.financialBankAccountId} FOR NO KEY UPDATE`;

      const transaction = await tx.financialFundTransaction.create({ data });

      // Each balance is the total of the credits minus the debits of the transactions that point at the row,
      // the new one included. The sum runs in the database, in numeric, never in JavaScript.
      await tx.$executeRaw`
        UPDATE financial_funds
        SET balance = (
          SELECT COALESCE(SUM(amount_credit - amount_debit), 0) FROM financial_fund_transactions WHERE financial_fund_id = ${data.financialFundId}
        ), updated_at = now()
        WHERE id = ${data.financialFundId}`;
      await tx.$executeRaw`
        UPDATE financial_categories
        SET balance = (
          SELECT COALESCE(SUM(amount_credit - amount_debit), 0) FROM financial_fund_transactions WHERE financial_category_id = ${data.financialCategoryId}
        ), updated_at = now()
        WHERE id = ${data.financialCategoryId}`;
      await tx.$executeRaw`
        UPDATE financial_bank_accounts
        SET balance = (
          SELECT COALESCE(SUM(amount_credit - amount_debit), 0) FROM financial_fund_transactions WHERE financial_bank_account_id = ${data.financialBankAccountId}
        ), updated_at = now()
        WHERE id = ${data.financialBankAccountId}`;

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
    await prismaCall(() => prisma.financialFundTransaction.delete({ where: { id } }));
  }

  async findExistingIds(ids: string[]): Promise<string[]> {
    const records = await prisma.financialFundTransaction.findMany({
      where  : { id: { in: ids } },
      select : { id: true },
    });

    return records.map((record) => record.id);
  }

  async deleteMany(ids: string[]): Promise<void> {
    await prismaCall(() => prisma.financialFundTransaction.deleteMany({ where: { id: { in: ids } } }));
  }

  async exists(id: string): Promise<boolean> {
    const count = await prisma.financialFundTransaction.count({ where: { id } });
    return count > 0;
  }
}
