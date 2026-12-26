import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { ACCOUNT_KIND_LABELS, accountTitle, BOOKS_LIMITS, fiscalRange, normalSide } from '../../../shared/books.js';
import { DOUBLE_ENTRY_FEATURE, type DoubleEntryPeriod, type GeneralLedgerAccount, type JournalAccount, type JournalLine, type LedgerGeneral, type LedgerJournal } from '../../../shared/books-double-entry.js';
import { ITEM_KIND_LABELS, TX_SOURCE_LABELS } from '../../../shared/books-ledger.js';
import { REPORT_OWNER_LABELS } from '../../../shared/books-ledger-reports.js';
import type { BooksRouteContext } from '../context.js';
import { bookMode, checkPeriod, doubleEntries, generalLedger, LedgerRefused, LedgerStore, onOwnSide, sideInfo, type DoubleEntry, type SideInfo } from '../ledger/index.js';
import { bridgeSource } from '../yayoi-ledger/bridge-source.js';

// 仕訳帳・総勘定元帳 of the single-entry book (版 '2', 2026-12-12): /api/books/ledger/journal and …/general-ledger. The
// checks, in this order: the part's switch (404 while 'double-entry' is off), the permission (403: 会計を見る), the
// book's version (409 before the switch to the single-entry book). Reads only: the journals are made from the book each
// time (ledger/double-entry.ts) and nothing is kept. The period is days of one fiscal year (the whole year when none
// is asked for), because a 科目 of income or spending starts from 0 with each year. These routes only add the names
// the screens show; the ledgers' figures are checked against ledger/read.ts where they are made.

const FEATURE = DOUBLE_ENTRY_FEATURE;
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const fiscalYear = z.coerce.number().int().min(BOOKS_LIMITS.fiscalYearMin).max(BOOKS_LIMITS.fiscalYearMax);
const periodQuery = z.strictObject({ fiscalYear: fiscalYear.optional(), from: day.optional(), to: day.optional() });

const PIECE_LABELS = { both: '', whole: '', accrual: '発生', payment: '決済' } as const;

export function registerDoubleEntryRoutes(app: FastifyInstance, ctx: BooksRouteContext): void {
  const { deps } = ctx;

  /** The part is on, the person may see the books, and the books are after the switch: the book and the period. */
  const open = (request: FastifyRequest): { ledger: LedgerStore; period: DoubleEntryPeriod } => {
    ctx.requireFeature(FEATURE);
    ctx.viewer(request);
    const ledger = ctx.checked(() => {
      if (bookMode(ctx.store) !== 'ledger') throw new LedgerRefused('ledger_inactive');
      return LedgerStore.of(ctx.store);
    });
    const q = deps.parse(periodQuery, request.query);
    const year = q.fiscalYear ?? ctx.thisYear();
    const { from: yearFrom, to: yearTo } = fiscalRange(year, ledger.startMonth());
    const period = { fiscalYear: year, yearFrom, yearTo, from: q.from ?? yearFrom, to: q.to ?? yearTo };
    ctx.checked(() => checkPeriod(ledger, period));
    return { ledger, period };
  };

  /** The accounts as the screens name them (the ledgers' own names are the workbooks'). */
  const screenNames = () => {
    const titles = new Map(ctx.store.accounts().map((a) => [a.id, accountTitle(a)]));
    return ({ key, name, sub, title }: SideInfo): JournalAccount => ({ key, name, sub, title: titles.get(key) ?? title });
  };

  /** What a row says besides its accounts and amount: the transaction's, or the item's. */
  const wordsOf = (e: DoubleEntry) => {
    const of = e.tx ?? e.item!;
    return {
      number: e.tx?.number ?? '',
      pieceLabel: e.piece === 'open' ? ITEM_KIND_LABELS[e.item!.kind] : PIECE_LABELS[e.piece],
      counterparty: of.counterparty,
      memo: of.memo,
      department: of.department,
    };
  };

  app.get('/api/books/ledger/journal', async (request): Promise<LedgerJournal> => {
    const { ledger, period } = open(request);
    return ctx.checked(() => {
      const named = screenNames();
      const rows: JournalLine[] = doubleEntries(ledger, bridgeSource(ctx.store))
        .filter((e) => period.from <= e.date && e.date <= period.to)
        .map((e) => ({
          key: e.key,
          date: e.date,
          piece: e.piece,
          ...wordsOf(e),
          debit: named(sideInfo(e.debit)),
          credit: named(sideInfo(e.credit)),
          amountYen: e.amountYen,
          sourceLabel: e.tx ? TX_SOURCE_LABELS[e.tx.source] : REPORT_OWNER_LABELS[e.item!.owner],
          txId: e.tx?.id ?? null,
        }));
      return { ...period, rows, totalYen: rows.reduce((s, r) => s + r.amountYen, 0) };
    });
  });

  app.get('/api/books/ledger/general-ledger', async (request): Promise<LedgerGeneral> => {
    const { ledger, period } = open(request);
    return ctx.checked(() => {
      const named = screenNames();
      const g = generalLedger(ledger, doubleEntries(ledger, bridgeSource(ctx.store)), period);
      const accounts: GeneralLedgerAccount[] = g.accounts.map((a) => ({
        ...named(a.info),
        kind: a.info.kind,
        kindLabel: ACCOUNT_KIND_LABELS[a.info.kind],
        role: a.info.role,
        side: normalSide(a.info.kind),
        openingYen: onOwnSide(a.info.kind, a.opening),
        debitYen: a.debitYen,
        creditYen: a.creditYen,
        closingYen: onOwnSide(a.info.kind, a.closing),
        rows: a.rows.map((r) => ({
          key: r.entry.key,
          date: r.entry.date,
          ...wordsOf(r.entry),
          counter: named(sideInfo(r.side === 'debit' ? r.entry.credit : r.entry.debit)).title,
          debitYen: r.side === 'debit' ? r.entry.amountYen : 0,
          creditYen: r.side === 'credit' ? r.entry.amountYen : 0,
          balanceYen: onOwnSide(a.info.kind, r.balance),
        })),
      }));
      return { ...period, accounts, debitYen: g.debitYen, creditYen: g.creditYen, net: g.net, differences: g.differences };
    });
  });
}
