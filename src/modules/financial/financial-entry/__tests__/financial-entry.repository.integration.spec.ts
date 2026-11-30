import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import { FinancialEntryType } from '@prisma/client';
import { prisma } from '@services/database/prisma/prisma.client';
import { closeDatabase, resetDatabase } from '../../../../test/integration/database';
import { FinancialEntryRepository } from '../repositories/financial-entry.repository';
import { CreateFinancialEntryDto } from '../dtos';
import { ConflictError } from '@shared/errors/app-error';

const MISSING_ID = 'ckl8p2x1a0000x8kq3b0c9a1z';

const day = (date: string) => new Date(`${date}T00:00:00.000Z`);

// Runs the real repository against PostgreSQL (see vitest.integration.config.ts). What the mocks of the
// unit specs cannot show: the ledger-scoped composite foreign keys, the transactions, the Decimal sums of
// the summaries and the order of the pages.
describe('FinancialEntryRepository (PostgreSQL)', () => {
  const sut = new FinancialEntryRepository();

  // Two ledgers. The first has two funds in reais and one in dollars, and two categories; the second has
  // its own fund and category, which an entry of the first ledger must not use.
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
    const description = await prisma.financialDescription.create({ data: { description: 'ELECTRICITY BILL' } });
    const fund = (name: string, ledgerId: string, financialCurrencyId: string) =>
      prisma.financialFund.create({ data: { name, ledgerId, financialCurrencyId } });
    const category = (name: string, ledgerId: string) =>
      prisma.financialCategory.create({ data: { name, ledgerId, type: 'EXPENSE' } });

    return {
      real,
      dollar,
      ledger,
      otherLedger,
      description,
      fundReal       : await fund('WALLET', ledger.id, real.id),
      fundRealSaving : await fund('SAVINGS', ledger.id, real.id),
      fundDollar     : await fund('ABROAD', ledger.id, dollar.id),
      otherFund      : await fund('COMPANY', otherLedger.id, real.id),
      home           : await category('HOME', ledger.id),
      leisure        : await category('LEISURE', ledger.id),
      otherCategory  : await category('OFFICE', otherLedger.id),
    };
  }

  // An open payable of the first ledger, in reais
  function entry(overrides: Partial<CreateFinancialEntryDto> = {}): CreateFinancialEntryDto {
    return {
      type                   : 'PAYABLE',
      dueDate                : day('2026-03-10'),
      amount                 : 100,
      amountPaid             : 0,
      isMonthly              : false,
      ledgerId               : fixture.ledger.id,
      financialDescriptionId : fixture.description.id,
      financialFundId        : fixture.fundReal.id,
      financialCategoryId    : fixture.home.id,
      ...overrides,
    };
  }

  beforeEach(async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await resetDatabase();
    fixture = await seed();
  });

  afterAll(async () => {
    await closeDatabase();
  });

  describe('ledger-scoped foreign keys', () => {
    it('should store an entry whose fund and category belong to its ledger, with the amounts as Decimal', async () => {
      const created = await sut.create(entry({ amount: 10.1, amountPaid: 0.05 }));

      expect(created.amount.toFixed(2)).toBe('10.10');
      expect(created.amountPaid.toFixed(2)).toBe('0.05');
      expect(created.dueDate).toEqual(day('2026-03-10'));
      expect(await sut.findById(created.id)).toEqual(created);
    });

    it('should refuse a fund of another ledger with a ConflictError', async () => {
      await expect(sut.create(entry({ financialFundId: fixture.otherFund.id }))).rejects.toBeInstanceOf(ConflictError);
    });

    it('should refuse a category of another ledger with a ConflictError', async () => {
      await expect(sut.create(entry({ financialCategoryId: fixture.otherCategory.id }))).rejects.toBeInstanceOf(ConflictError);
    });

    it('should refuse to move an entry to another ledger that does not own its fund and category', async () => {
      const created = await sut.create(entry());

      await expect(sut.update(created.id, { ledgerId: fixture.otherLedger.id })).rejects.toBeInstanceOf(ConflictError);
      expect((await sut.findById(created.id))?.ledgerId).toBe(fixture.ledger.id);
    });

    it('should keep a fund that has entries (Restrict)', async () => {
      await sut.create(entry());

      await expect(prisma.financialFund.delete({ where: { id: fixture.fundReal.id } })).rejects.toThrow();
    });
  });

  describe('createMany', () => {
    it('should store every entry in one transaction', async () => {
      const created = await sut.createMany([entry({ dueDate: day('2026-03-10') }), entry({ dueDate: day('2026-04-10') })]);

      expect(created).toHaveLength(2);
      expect((await sut.findMany()).total).toBe(2);
    });

    it('should store none of the entries when one of them is refused', async () => {
      const promise = sut.createMany([entry(), entry({ financialFundId: fixture.otherFund.id })]);

      await expect(promise).rejects.toBeInstanceOf(ConflictError);
      expect((await sut.findMany()).total).toBe(0);
    });
  });

  describe('findMany', () => {
    it('should order by due date with the id as tie-breaker, so the pages never repeat or skip an entry', async () => {
      const ids = ['en-1', 'en-2', 'en-3', 'en-4', 'en-5'];
      await prisma.financialEntry.createMany({ data: ids.map((id) => ({ id, ...entry() })) });

      const pages = await Promise.all([0, 2, 4].map((offset) => sut.findMany({}, { limit: 2, offset })));

      expect(pages.map((page) => page.total)).toEqual([5, 5, 5]);
      expect(pages.flatMap((page) => page.items.map((item) => item.id))).toEqual(ids);
    });

    it('should filter by the due date range, both ends included', async () => {
      for (const date of ['2026-02-28', '2026-03-01', '2026-03-31', '2026-04-01']) {
        await sut.create(entry({ dueDate: day(date) }));
      }

      const { items } = await sut.findMany({}, {}, { from: day('2026-03-01'), to: day('2026-03-31') });

      expect(items.map((item) => item.dueDate)).toEqual([day('2026-03-01'), day('2026-03-31')]);
    });

    it('should find every word of the search in the description or, ignoring case, in the additional description', async () => {
      const inDescription = await sut.create(entry());
      const inAdditional = await sut.create(entry({ additionalDescription: 'Apartment Rent' }));

      expect((await sut.findMany({}, {}, {}, 'electricity')).items.map((item) => item.id).sort())
        .toEqual([inDescription.id, inAdditional.id].sort());
      expect((await sut.findMany({}, {}, {}, 'bill rent')).items.map((item) => item.id)).toEqual([inAdditional.id]);
      expect((await sut.findMany({}, {}, {}, 'water')).total).toBe(0);
    });
  });

  describe('summaries', () => {
    it('should sum the amounts exactly, per type and currency, folding the funds of the same currency', async () => {
      await sut.create(entry({ amount: 0.1, amountPaid: 0.1, paymentDate: day('2026-03-10') }));
      await sut.create(entry({ amount: 0.2, financialFundId: fixture.fundRealSaving.id }));
      await sut.create(entry({ amount: 5, financialFundId: fixture.fundDollar.id }));
      await sut.create(entry({ type: 'RECEIVABLE', amount: 7.35 }));

      const groups = await sut.summarize({ ledgerId: fixture.ledger.id });
      const totals = groups.map((group) => [group.type, group.financialCurrencyId, group.count, group.amount.toFixed(2), group.amountPaid.toFixed(2)]);

      expect(totals).toHaveLength(3);
      expect(totals).toEqual(expect.arrayContaining([
        ['PAYABLE', fixture.real.id, 2, '0.30', '0.10'],
        ['PAYABLE', fixture.dollar.id, 1, '5.00', '0.00'],
        ['RECEIVABLE', fixture.real.id, 1, '7.35', '0.00'],
      ]));
    });

    it('should split the payables from the receivables and leave out the other ledger, the paid filter and the range', async () => {
      await sut.create(entry({ amount: 10, amountPaid: 10, paymentDate: day('2026-03-10') }));
      await sut.create(entry({ amount: 20 }));
      await sut.create(entry({ amount: 40, dueDate: day('2026-05-01') }));
      await sut.create(entry({ amount: 80, ledgerId: fixture.otherLedger.id, financialFundId: fixture.otherFund.id, financialCategoryId: fixture.otherCategory.id }));

      const open = await sut.summarize({ ledgerId: fixture.ledger.id, paid: false }, { to: day('2026-03-31') });
      const paid = await sut.summarize({ ledgerId: fixture.ledger.id, paid: true });

      expect(open).toHaveLength(1);
      expect(open[0]).toMatchObject({ type: 'PAYABLE', financialCurrencyId: fixture.real.id, count: 1 });
      expect(open[0].amount.toFixed(2)).toBe('20.00');
      expect(paid[0].amountPaid.toFixed(2)).toBe('10.00');
    });

    it('should fold the days into the months of the due date', async () => {
      await sut.create(entry({ amount: 1, dueDate: day('2026-01-01') }));
      await sut.create(entry({ amount: 2, dueDate: day('2026-01-31') }));
      await sut.create(entry({ amount: 4, dueDate: day('2026-02-01') }));

      const months = await sut.summarizeByMonth({ ledgerId: fixture.ledger.id });

      expect(months.map((month) => [month.month, month.count, month.amount.toFixed(2)])).toEqual([
        ['2026-01', 2, '3.00'],
        ['2026-02', 1, '4.00'],
      ]);
    });

    it('should total per category', async () => {
      await sut.create(entry({ amount: 1.5 }));
      await sut.create(entry({ amount: 2.5, financialFundId: fixture.fundRealSaving.id }));
      await sut.create(entry({ amount: 4, financialCategoryId: fixture.leisure.id }));

      const categories = await sut.summarizeByCategory({ ledgerId: fixture.ledger.id });
      const totalOf = (categoryId: string) => categories.find((group) => group.financialCategoryId === categoryId)?.amount.toFixed(2);

      expect(categories).toHaveLength(2);
      expect(totalOf(fixture.home.id)).toBe('4.00');
      expect(totalOf(fixture.leisure.id)).toBe('4.00');
    });

    it('should put each open entry in the band of its due date and total what is still open', async () => {
      const today = day('2026-03-10');
      const dueIn = (days: number) => new Date(today.getTime() + days * 24 * 60 * 60 * 1000);
      const bandOf: Array<[number, string]> = [[-1, 'OVERDUE'], [0, 'DAYS_0_7'], [7, 'DAYS_0_7'], [8, 'DAYS_8_30'], [30, 'DAYS_8_30'], [31, 'DAYS_31_90'], [90, 'DAYS_31_90'], [91, 'OVER_90']];

      for (const [days] of bandOf) {
        await sut.create(entry({ amount: 10, amountPaid: 4, dueDate: dueIn(days) }));
      }
      // Paid: never in a band
      await sut.create(entry({ amount: 10, amountPaid: 10, paymentDate: today, dueDate: dueIn(-1) }));

      const aging = await sut.summarizeAging({ ledgerId: fixture.ledger.id, type: FinancialEntryType.PAYABLE }, today);

      expect(aging.map((group) => [group.band, group.count, group.amountOpen.toFixed(2)])).toEqual([
        ['OVERDUE', 1, '6.00'],
        ['DAYS_0_7', 2, '12.00'],
        ['DAYS_8_30', 2, '12.00'],
        ['DAYS_31_90', 2, '12.00'],
        ['OVER_90', 1, '6.00'],
      ]);
    });
  });

  describe('payMany and deleteMany', () => {
    it('should pay every entry on its due date with its whole amount', async () => {
      const first = await sut.create(entry({ amount: 12.34, dueDate: day('2026-03-10') }));
      const second = await sut.create(entry({ amount: 5, dueDate: day('2026-04-10') }));

      expect(await sut.payMany([first.id, second.id])).toEqual({ missingIds: [], paidIds: [] });

      const paidFirst = await sut.findById(first.id);
      expect(paidFirst?.paymentDate).toEqual(day('2026-03-10'));
      expect(paidFirst?.amountPaid.toFixed(2)).toBe('12.34');
      expect((await sut.findById(second.id))?.paymentDate).toEqual(day('2026-04-10'));
    });

    it('should change nothing and report the ids that do not exist or are already paid', async () => {
      const open = await sut.create(entry());
      const paid = await sut.create(entry({ amountPaid: 100, paymentDate: day('2026-03-01') }));

      expect(await sut.payMany([open.id, MISSING_ID])).toEqual({ missingIds: [MISSING_ID], paidIds: [] });
      expect(await sut.payMany([open.id, paid.id])).toEqual({ missingIds: [], paidIds: [paid.id] });
      expect((await sut.findById(open.id))?.paymentDate).toBeNull();
      expect((await sut.findById(paid.id))?.paymentDate).toEqual(day('2026-03-01'));
    });

    it('should find the ids that exist and delete several at once', async () => {
      const first = await sut.create(entry());
      const second = await sut.create(entry());
      const kept = await sut.create(entry());

      expect((await sut.findExistingIds([first.id, second.id, MISSING_ID])).sort()).toEqual([first.id, second.id].sort());

      await sut.deleteMany([first.id, second.id]);

      expect(await sut.exists(first.id)).toBe(false);
      expect(await sut.exists(kept.id)).toBe(true);
    });
  });
});
