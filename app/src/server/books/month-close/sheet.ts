import { accountTitle, fiscalRange } from '../../../shared/books.js';
import { monthLabel, monthRange, type MonthCloseCashCount, type MonthCloseSheet } from '../../../shared/books-month-close.js';
import { CashStore } from '../cash/store.js';
import { addDays, budgetStatus, categoryTotals, periodMoney, surplus, type LedgerStore, type RevisionRow } from '../ledger/index.js';
import type { BooksStore } from '../store.js';

// The sheet of a month for the 役員会 (月の締め, 担当 D, 2026-12-12): 口座の残高・その月の収支・予算の残り・実査の結果 on one
// page. Every figure is counted by ledger/read.ts (数え方の定義); this file only picks them. It is made when it is asked
// for, not kept: a closed month's days cannot change (締めの日), so its figures stay the same, except the year's budget
// (a line changed later shows its new amount) and the counts of cash kept later (see cashCounts). Before its close the
// sheet is `provisional`: the same figures as they are now, and the screen and the paper say so.

export interface SheetDeps {
  store: BooksStore;
  ledger: LedgerStore;
  today: string;
  now: string;
  featureOn(key: string): boolean;
  nameOf(userId: string): string;
}

/**
 * The record of the 締めの日 that closed a month (the newest change that moved it from before the month's last day to
 * it or after), or null.
 */
export function closingRevision(ledger: LedgerStore, to: string): RevisionRow | null {
  const through = (v: Record<string, unknown> | null) => (v && typeof v.closedThrough === 'string' ? v.closedThrough : null);
  for (const r of ledger.revisions('closed', 'ledger')) {
    const after = through(r.after);
    const before = through(r.before);
    if (after !== null && after >= to && (before === null || before < to)) return r;
  }
  return null;
}

/**
 * The count of each cash account for a month (AI の案): the last one counted in the month; without one, the first one
 * counted after it (before the close, a count early in the next month stands for the month's end). Null figures: none.
 */
function cashCounts(d: SheetDeps, from: string, to: string): MonthCloseCashCount[] | null {
  if (!d.featureOn('cash')) return null;
  const cash = new CashStore(d.store);
  const accounts = new Map(d.store.accounts().map((a) => [a.id, a]));
  const ids = cash.cashAccountIds().filter((id) => accounts.get(id)?.active === 1);
  if (ids.length === 0) return null;
  const inMonth = cash.countsBetween(from, to);
  const after = to < d.today ? cash.countsBetween(addDays(to, 1), d.today).reverse() : [];
  return ids.map((id) => {
    const title = accountTitle(accounts.get(id)!);
    const c = inMonth.find((x) => x.accountId === id) ?? after.find((x) => x.accountId === id);
    if (!c) return { accountId: id, title, countedOn: null, countedYen: null, bookYen: null, differenceYen: null, reason: '', countedByName: '', witnessName: '', afterMonth: false };
    return {
      accountId: id,
      title,
      countedOn: c.countedOn,
      countedYen: c.countedYen,
      bookYen: c.bookYen,
      differenceYen: c.countedYen - c.bookYen,
      reason: c.reason,
      countedByName: d.nameOf(c.countedBy),
      witnessName: c.witnessId ? d.nameOf(c.witnessId) : '',
      afterMonth: c.countedOn > to,
    };
  });
}

export function monthSheet(d: SheetDeps, month: string): MonthCloseSheet {
  const { ledger } = d;
  const { from, to } = monthRange(month);
  const closedThrough = ledger.closedThrough();
  const provisional = closedThrough === null || to > closedThrough;
  const fiscalYear = ledger.yearOf(to);
  const fiscal = fiscalRange(fiscalYear, ledger.startMonth());
  // A close taken back since is not this month's.
  const closing = provisional ? null : closingRevision(ledger, to);
  const range = { from, through: to };
  const totals = surplus(ledger, fiscalYear, range);
  return {
    month,
    label: monthLabel(month),
    from,
    to,
    fiscalYear,
    fiscalFrom: fiscal.from,
    fiscalTo: fiscal.to,
    closedThrough,
    provisional,
    ended: d.today > to,
    closedAt: closing?.at ?? null,
    closedByName: closing ? d.nameOf(closing.actorId) : null,
    reason: closing?.reason ?? '',
    money: periodMoney(ledger, from, to),
    categories: categoryTotals(ledger, fiscalYear, range).map((c) => ({ title: c.title, kind: c.kind, actualYen: c.actualYen })),
    incomeYen: totals.incomeYen,
    expenseYen: totals.expenseYen,
    budget: budgetStatus(ledger, fiscalYear, { through: to })
      .filter((r) => r.budgetYen !== null)
      .map((r) => ({ accountName: r.accountName, kind: r.kind, budgetYen: r.budgetYen!, actualYen: r.actualYen, remainingYen: r.remainingYen! })),
    cash: cashCounts(d, from, to),
    madeAt: d.now,
  };
}
