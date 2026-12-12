import { accountTitle } from '../../../shared/books.js';
import {
  LARGE_EXPENSE_YEN,
  type FinancialDepartment,
  type FinancialDetailGroup,
  type FinancialDetailLine,
  type FinancialMonthFigures,
  type FinancialStatementRow,
  type FinancialUpcoming,
} from '../../../shared/books-financial-report.js';
import { ITEM_KIND_LABELS, TX_KIND_LABELS, TX_SOURCE_LABELS, type Item, type Tx } from '../../../shared/books-ledger.js';
import { REPORT_OWNER_LABELS } from '../../../shared/books-ledger-reports.js';
import { addDays, balanceSheet, categoryLines, departmentTotals, openAt, surplus } from './read.js';
import type { LedgerStore } from './store.js';

// The parts of 財務レポート added on 2026-12-12 (委員長「もっと充実したレポートに」): 収入明細・支出明細 and the spending
// above 5 万円 with its receipts (for the year's statements and the audit), the 部局, what is still to come in or go
// out by the day it is due, and this month against the month before (for the 役員会's monthly report). Every figure is
// read.ts's (categoryLines・departmentTotals・openAt・surplus・balanceSheet); this file names and orders them.

/** The receipts of transactions and of 立替精算 (the claim an item or its payment belongs to). */
function receiptCounter(ledger: LedgerStore, txs: Tx[], items: Item[]) {
  const store = ledger.books;
  const txReceipts = store.receiptsOf('tx', txs.map((t) => t.id));
  const claimIds = [...new Set(items.filter((i) => i.owner === 'claim').map((i) => i.ownerRef))];
  const claimReceipts = store.receiptsOf('claim', claimIds);
  const ofClaim = (item: Item | null) => (item && item.owner === 'claim' ? (claimReceipts.get(item.ownerRef)?.length ?? 0) : null);
  return {
    tx: (t: Tx): number | null => {
      if (t.kind === 'reclass') return null;
      const own = txReceipts.get(t.id)?.length ?? 0;
      const claim = ofClaim(t.itemId ? ledger.item(t.itemId) : null);
      return own + (claim ?? 0);
    },
    item: (i: Item): number | null => ofClaim(i),
  };
}

/**
 * 収入明細・支出明細: categoryLines of the period, as lines a person reads, in a group for each 科目 name of 収支計算書
 * (its order); and the spending lines above LARGE_EXPENSE_YEN.
 */
export function reportDetails(ledger: LedgerStore, fiscalYear: number, from: string, through: string, statement: FinancialStatementRow[]): { details: FinancialDetailGroup[]; large: FinancialDetailLine[] } {
  const lines = categoryLines(ledger, fiscalYear, { from, through });
  const txs = new Map<string, Tx>();
  const items = new Map<string, Item>();
  for (const l of lines) {
    if (l.via === 'tx' && !txs.has(l.id)) {
      const t = ledger.tx(l.id);
      if (t) txs.set(l.id, t);
    }
    if (l.via === 'item' && !items.has(l.id)) {
      const i = ledger.item(l.id);
      if (i) items.set(l.id, i);
    }
  }
  const paidItems = [...txs.values()].flatMap((t) => (t.itemId ? [ledger.item(t.itemId)] : [])).filter((i): i is Item => i !== null);
  const receipts = receiptCounter(ledger, [...txs.values()], [...items.values(), ...paidItems]);
  const nameOf = (id: string) => ledger.account(id)?.name ?? '（不明な科目）';
  const titleOf = (id: string) => {
    const a = ledger.account(id);
    return a ? accountTitle(a) : '（不明な科目）';
  };

  const groups = new Map<string, FinancialDetailGroup>();
  for (const l of lines) {
    const t = l.via === 'tx' ? txs.get(l.id) : undefined;
    const i = l.via === 'item' ? items.get(l.id) : undefined;
    if (!t && !i) continue;
    const line: FinancialDetailLine = {
      key: `${l.via}:${l.id}:${l.categoryId}`,
      via: l.via,
      number: t?.number ?? '',
      kindLabel: t ? TX_KIND_LABELS[t.kind] : ITEM_KIND_LABELS[i!.kind],
      accrualDate: l.accrualDate,
      date: t && (t.kind === 'income' || t.kind === 'expense') ? t.date : null,
      title: titleOf(l.categoryId),
      counterparty: (t ?? i)!.counterparty,
      memo: (t ?? i)!.memo,
      department: l.department,
      amountYen: l.amountYen,
      receipts: t ? receipts.tx(t) : receipts.item(i!),
      sourceLabel: t ? TX_SOURCE_LABELS[t.source] : REPORT_OWNER_LABELS[i!.owner],
    };
    const key = `${l.kind}:${nameOf(l.categoryId)}`;
    const g = groups.get(key) ?? { name: nameOf(l.categoryId), kind: l.kind, totalYen: 0, lines: [] };
    g.totalYen += l.amountYen;
    g.lines.push(line);
    groups.set(key, g);
  }
  // In 収支計算書's order; a group of a 科目 the statement does not show (none expected) after them.
  const order = new Map(statement.map((s, n) => [`${s.kind}:${s.name}`, n]));
  const details = [...groups.entries()].sort(([a], [b]) => (order.get(a) ?? 1e9) - (order.get(b) ?? 1e9)).map(([, g]) => g);
  const large = details
    .filter((g) => g.kind === 'expense')
    .flatMap((g) => g.lines)
    .filter((l) => l.amountYen > LARGE_EXPENSE_YEN)
    .sort((x, y) => x.accrualDate.localeCompare(y.accrualDate) || x.number.localeCompare(y.number));
  return { details, large };
}

/** Income and spending per 部局 of the period. */
export function reportDepartments(ledger: LedgerStore, fiscalYear: number, from: string, through: string): FinancialDepartment[] {
  return departmentTotals(ledger, fiscalYear, { from, through }).map((d) => ({ ...d, surplusYen: d.incomeYen - d.expenseYen }));
}

/** 未収・未払 on the day with the day each is due: an item's due day, or the day a transaction's money moved. */
export function reportUpcoming(ledger: LedgerStore, day: string): FinancialUpcoming[] {
  const titleOf = (id: string | null) => {
    const a = id ? ledger.account(id) : null;
    return a ? accountTitle(a) : '（不明な科目）';
  };
  return openAt(ledger, day)
    .map((r): FinancialUpcoming => {
      const t = r.via === 'tx' ? ledger.tx(r.id) : null;
      const item = r.via === 'item' ? ledger.item(r.id) : null;
      return {
        key: `${r.via}:${r.id}`,
        kind: r.kind,
        kindLabel: ITEM_KIND_LABELS[r.kind],
        due: t ? t.date : (item?.dueDate ?? null),
        accrualDate: r.accrualDate,
        counterparty: r.counterparty,
        memo: r.memo,
        title: titleOf(r.categoryId),
        sourceLabel: t ? `取引 ${t.number}（${TX_SOURCE_LABELS[t.source]}）` : r.owner ? REPORT_OWNER_LABELS[r.owner] : '',
        amountYen: r.openYen,
      };
    })
    .sort((x, y) => (x.due === null ? 1 : 0) - (y.due === null ? 1 : 0) || (x.due ?? '').localeCompare(y.due ?? '') || x.accrualDate.localeCompare(y.accrualDate));
}

/** A month's figures: the 収支 of its 発生日 (of the fiscal year it is in) and the money and 正味財産 at its end. */
function monthFigures(ledger: LedgerStore, from: string, through: string): FinancialMonthFigures {
  const s = surplus(ledger, ledger.yearOf(from), { from, through });
  const b = balanceSheet(ledger, through);
  return { label: `${Number(from.slice(0, 4))}年${Number(from.slice(5, 7))}月`, from, through, incomeYen: s.incomeYen, expenseYen: s.expenseYen, surplusYen: s.surplusYen, moneyYen: b.moneyYen, netYen: b.netYen };
}

/** 今月と前の月: the month of the day up to the day (from the year's first day when it is later), and the month before. */
export function reportCompare(ledger: LedgerStore, yearFrom: string, day: string): { previous: FinancialMonthFigures; current: FinancialMonthFigures } {
  const first = `${day.slice(0, 7)}-01`;
  const currentFrom = first < yearFrom ? yearFrom : first;
  const prevThrough = addDays(first, -1);
  const prevFrom = `${prevThrough.slice(0, 7)}-01`;
  return { previous: monthFigures(ledger, prevFrom, prevThrough), current: monthFigures(ledger, currentFrom, day) };
}
