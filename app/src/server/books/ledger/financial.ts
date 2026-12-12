import { BooksValidationError, fiscalRange } from '../../../shared/books.js';
import type { FinancialFigures, FinancialMonth, FinancialOpenGroup, FinancialSheetLine, FinancialStatementRow, LedgerFinancialReport } from '../../../shared/books-financial-report.js';
import { ITEM_KIND_LABELS, type ItemOwner } from '../../../shared/books-ledger.js';
import { REPORT_OWNER_LABELS } from '../../../shared/books-ledger-reports.js';
import { reportCompare, reportDepartments, reportDetails, reportUpcoming } from './financial-details.js';
import { addDays, balanceSheet, budgetStatus, categoryTotals, openAt, prepaidAt, surplus, yearCheck, yearMoney, type BalanceSheet } from './read.js';
import type { LedgerStore } from './store.js';

// 財務レポート (2026-12-12): a fiscal year's figures from its first day to a day of it, picked from ledger/read.ts — no
// figure is counted here (数え方の定義): 収支計算書 is categoryTotals (by 発生日) put together by 科目 name as
// budgetStatus does, a month's column is categoryTotals of that month's days, the totals are surplus (of the same
// days), 貸借対照表 is balanceSheet at the end of the day before the year and of the day, the money is yearMoney, what
// is owed is openAt and prepaidAt, the check is yearCheck up to the day, the month ends of the trend chart are
// balanceSheet of each month's last day. Made each time it is asked for; nothing kept.

const pad = (n: number) => String(n).padStart(2, '0');

/** The months of the fiscal year from its first day up to `through` (the last one ends on `through`). */
export function reportMonths(yearFrom: string, through: string): FinancialMonth[] {
  const out: FinancialMonth[] = [];
  for (let from = yearFrom; from <= through; ) {
    const y = Number(from.slice(0, 4));
    const m = Number(from.slice(5, 7));
    const last = `${y}-${pad(m)}-${pad(new Date(Date.UTC(y, m, 0)).getUTCDate())}`;
    out.push({ month: from.slice(0, 7), label: `${m}月`, from, through: last < through ? last : through });
    from = addDays(last, 1);
  }
  return out;
}

const OPEN_KIND_ORDER = ['receivable', 'payable', 'prepaid', 'deferred'] as const;
const OPEN_KIND_LABELS = { ...ITEM_KIND_LABELS, prepaid: '前払', deferred: '前受' } as const;

/** Where an amount owed is kept, in words: a feature's list, or a transaction whose money moved on another day. */
function sourceLabel(kind: FinancialOpenGroup['kind'], source: ItemOwner | 'tx'): string {
  if (source !== 'tx') return REPORT_OWNER_LABELS[source];
  if (kind === 'prepaid') return '取引（発生日より前に支払ったもの）';
  if (kind === 'deferred') return '取引（発生日より前に受け取ったもの）';
  return kind === 'receivable' ? '取引（発生日のあとに入金するもの）' : '取引（発生日のあとに支払うもの）';
}

/** 貸借対照表 at the year's start and on the day, as lines (the accounts of a line under it). */
function sheetLines(start: BalanceSheet, end: BalanceSheet): FinancialSheetLine[] {
  const lines: FinancialSheetLine[] = [];
  const add = (key: string, section: FinancialSheetLine['section'], title: string, level: FinancialSheetLine['level'], startYen: number, endYen: number) =>
    lines.push({ key, section, title, level, startYen, endYen, changeYen: endYen - startYen });
  // Both days list the same accounts (an account in use, or with a balance or a transaction on any day), by id.
  const accounts = new Map<string, { title: string; start: number; end: number }>();
  for (const r of end.byAccount) accounts.set(r.accountId, { title: r.title, start: 0, end: r.balanceYen });
  for (const r of start.byAccount) accounts.set(r.accountId, { title: r.title, start: r.balanceYen, end: accounts.get(r.accountId)?.end ?? 0 });
  const both = (s: { accountId: string; title: string; balanceYen: number }[], e: { accountId: string; title: string; balanceYen: number }[]) => {
    const out = new Map<string, { title: string; start: number; end: number }>();
    for (const r of e) out.set(r.accountId, { title: r.title, start: 0, end: r.balanceYen });
    for (const r of s) out.set(r.accountId, { title: r.title, start: r.balanceYen, end: out.get(r.accountId)?.end ?? 0 });
    return out;
  };
  const held = both(start.byHeld, end.byHeld);
  const advance = both(start.byAdvance, end.byAdvance);

  add('money', 'assets', '口座の残高', 1, start.moneyYen, end.moneyYen);
  for (const [id, a] of accounts) add(`money:${id}`, 'assets', a.title, 2, a.start, a.end);
  add('receivable', 'assets', '未収', 1, start.receivableYen, end.receivableYen);
  add('prepaid', 'assets', '前払', 1, start.prepaidYen, end.prepaidYen);
  if (advance.size > 0) {
    add('advance', 'assets', '仮払（仮払金）', 1, start.advanceYen, end.advanceYen);
    for (const [id, a] of advance) add(`advance:${id}`, 'assets', a.title, 2, a.start, a.end);
  }
  add('assets', 'assets', '資産の合計', 0, start.assetsYen, end.assetsYen);
  add('payable', 'liabilities', '未払', 1, start.payableYen, end.payableYen);
  add('deferred', 'liabilities', '前受', 1, start.deferredYen, end.deferredYen);
  if (held.size > 0) {
    add('held', 'liabilities', '預り（預り金・仮受金）', 1, start.heldYen, end.heldYen);
    for (const [id, h] of held) add(`held:${id}`, 'liabilities', h.title, 2, h.start, h.end);
  }
  add('liabilities', 'liabilities', '負債の合計', 0, start.liabilitiesYen, end.liabilitiesYen);
  add('net', 'net', '正味財産（資産 − 負債）', 0, start.netYen, end.netYen);
  return lines;
}

/** What is owed on the day, by kind and where it is kept; the amounts add up to 貸借対照表's of the same day. */
function openGroups(ledger: LedgerStore, day: string): FinancialOpenGroup[] {
  const groups = new Map<string, FinancialOpenGroup>();
  const add = (kind: FinancialOpenGroup['kind'], source: ItemOwner | 'tx', yen: number) => {
    const key = `${kind}:${source}`;
    const g = groups.get(key) ?? { kind, kindLabel: OPEN_KIND_LABELS[kind], source, sourceLabel: sourceLabel(kind, source), count: 0, amountYen: 0 };
    g.count += 1;
    g.amountYen += yen;
    groups.set(key, g);
  };
  for (const r of openAt(ledger, day)) add(r.kind, r.via === 'item' && r.owner ? r.owner : 'tx', r.openYen);
  for (const p of prepaidAt(ledger, day)) add(p.kind, 'tx', p.amountYen);
  return [...groups.values()].sort((x, y) => OPEN_KIND_ORDER.indexOf(x.kind) - OPEN_KIND_ORDER.indexOf(y.kind) || x.sourceLabel.localeCompare(y.sourceLabel, 'ja'));
}

/** 財務レポート of a fiscal year up to the end of `through`, a day of the year. */
export function financialReport(ledger: LedgerStore, fiscalYear: number, through: string): Omit<LedgerFinancialReport, 'today' | 'madeAt'> {
  const { from: yearFrom, to: yearTo } = fiscalRange(fiscalYear, ledger.startMonth());
  if (through < yearFrom || through > yearTo) throw new BooksValidationError('date', `${fiscalYear}年度（${yearFrom}〜${yearTo}）の日を指定してください。`);
  const months = reportMonths(yearFrom, through);
  const zeros = () => months.map(() => 0);

  // 収支計算書: each 科目 name of income or spending (補助科目 together), as the budget is set.
  const rows = new Map<string, FinancialStatementRow>();
  const rowOf = (kind: 'income' | 'expense', name: string, group: string) => {
    const key = `${kind}:${name}`;
    let row = rows.get(key);
    if (!row) {
      row = { name, kind, group, budgetYen: null, actualYen: 0, remainingYen: null, byMonth: zeros() };
      rows.set(key, row);
    }
    return row;
  };
  for (const c of categoryTotals(ledger, fiscalYear, { through })) rowOf(c.kind, c.name, c.group).actualYen += c.actualYen;
  months.forEach((m, i) => {
    for (const c of categoryTotals(ledger, fiscalYear, { from: m.from, through: m.through })) {
      const row = rowOf(c.kind, c.name, c.group);
      row.byMonth[i] = (row.byMonth[i] ?? 0) + c.actualYen;
    }
  });
  for (const b of budgetStatus(ledger, fiscalYear, { through })) {
    if (b.budgetYen === null) continue;
    rowOf(b.kind, b.accountName, b.group).budgetYen = b.budgetYen;
  }
  const statement = [...rows.values()].filter((r) => r.budgetYen !== null || r.actualYen !== 0 || r.byMonth.some((n) => n !== 0));
  for (const r of statement) r.remainingYen = r.budgetYen === null ? null : r.budgetYen - r.actualYen;
  const order = (r: FinancialStatementRow) => (r.kind === 'income' ? 0 : 1);
  statement.sort((x, y) => order(x) - order(y) || x.group.localeCompare(y.group, 'ja') || x.name.localeCompare(y.name, 'ja'));

  // The totals: surplus of the same days (the whole period, and each month).
  const whole = surplus(ledger, fiscalYear, { through });
  const byMonth = months.map((m) => surplus(ledger, fiscalYear, { from: m.from, through: m.through }));
  const budgetOf = (kind: 'income' | 'expense') => {
    const set = statement.filter((r) => r.kind === kind && r.budgetYen !== null);
    return set.length === 0 ? null : set.reduce((s, r) => s + r.budgetYen!, 0);
  };
  const incomeBudget = budgetOf('income');
  const expenseBudget = budgetOf('expense');
  const figures = (budgetYen: number | null, actualYen: number, months: number[]): FinancialFigures => ({ budgetYen, actualYen, remainingYen: budgetYen === null ? null : budgetYen - actualYen, byMonth: months });
  const income = figures(incomeBudget, whole.incomeYen, byMonth.map((s) => s.incomeYen));
  const expense = figures(expenseBudget, whole.expenseYen, byMonth.map((s) => s.expenseYen));
  const surplusBudget = incomeBudget !== null && expenseBudget !== null ? incomeBudget - expenseBudget : null;
  const surplusFigures = figures(surplusBudget, whole.surplusYen, byMonth.map((s) => s.surplusYen));

  const startDate = addDays(yearFrom, -1);
  const check = yearCheck(ledger, fiscalYear, through);
  return {
    fiscalYear,
    yearFrom,
    yearTo,
    date: through,
    closedThrough: ledger.closedThrough(),
    months,
    statement,
    income,
    expense,
    surplus: surplusFigures,
    budgetSet: ledger.books.budget(fiscalYear).length > 0,
    sheet: sheetLines(balanceSheet(ledger, startDate), balanceSheet(ledger, through)),
    startDate,
    money: yearMoney(ledger, fiscalYear, through),
    monthEnds: months.map((m) => {
      const s = balanceSheet(ledger, m.through);
      return { month: m.month, date: m.through, moneyYen: s.moneyYen, netYen: s.netYen };
    }),
    open: openGroups(ledger, through),
    check: { netStartYen: check.netStartYen, netEndYen: check.netEndYen, surplusYen: check.surplusYen, openingsAddedYen: check.openingsAddedYen, differenceYen: check.differenceYen, unexplainedYen: check.unexplainedYen },
    compare: reportCompare(ledger, yearFrom, through),
    departments: reportDepartments(ledger, fiscalYear, yearFrom, through),
    upcoming: reportUpcoming(ledger, through),
    ...reportDetails(ledger, fiscalYear, yearFrom, through, statement),
  };
}
