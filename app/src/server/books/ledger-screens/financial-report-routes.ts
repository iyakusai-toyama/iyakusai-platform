import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { BOOKS_LIMITS, fiscalRange } from '../../../shared/books.js';
import { FINANCIAL_REPORT_FEATURE, type LedgerFinancialReport } from '../../../shared/books-financial-report.js';
import type { BooksRouteContext } from '../context.js';
import { bookMode, financialReport, LedgerRefused, LedgerStore } from '../ledger/index.js';

// 財務レポート of the single-entry book (版 '2', 2026-12-12): GET /api/books/ledger/financial-report. The checks, in
// this order, as 仕訳帳・総勘定元帳's: the part's switch (404 while 'financial-report' is off), the permission (403:
// 会計を見る), the book's version (409 before the switch to the single-entry book). A read only: the report is made
// from the book each time (ledger/financial.ts picks read.ts's figures) and nothing is kept. The day is a day of the
// fiscal year (422 otherwise); without one, today kept inside the year (the last day, for a year that is over).

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const fiscalYear = z.coerce.number().int().min(BOOKS_LIMITS.fiscalYearMin).max(BOOKS_LIMITS.fiscalYearMax);
const query = z.strictObject({ fiscalYear: fiscalYear.optional(), date: day.optional() });

export function registerFinancialReportRoutes(app: FastifyInstance, ctx: BooksRouteContext): void {
  const { deps } = ctx;

  app.get('/api/books/ledger/financial-report', async (request): Promise<LedgerFinancialReport> => {
    ctx.requireFeature(FINANCIAL_REPORT_FEATURE);
    ctx.viewer(request);
    const ledger = ctx.checked(() => {
      if (bookMode(ctx.store) !== 'ledger') throw new LedgerRefused('ledger_inactive');
      return LedgerStore.of(ctx.store);
    });
    const q = deps.parse(query, request.query);
    const year = q.fiscalYear ?? ctx.thisYear();
    const { from, to } = fiscalRange(year, ledger.startMonth());
    const today = ctx.today();
    const date = q.date ?? (today < from ? from : today > to ? to : today);
    return ctx.checked(() => ({ ...financialReport(ledger, year, date), today, madeAt: deps.clock() }));
  });
}
