import { accountTitle, fiscalRange } from '../../../shared/books.js';
import type { Item, Tx } from '../../../shared/books-ledger.js';
import { BRIDGE_DEFAULT_NAMES, type BridgeRole } from '../../../shared/books-yayoi.js';
import { claimNumber, claimsStore } from '../claims/store.js';
import { openAt, prepaidAt, type BridgeChoice, type BridgeSource, type LedgerStore } from '../ledger/index.js';
import type { BooksStore } from '../store.js';
import type { MasterColumn, MasterRow } from './grid.js';

// What the two workbooks of 会計帳簿 — the original (original.ts) and the backup (backup.ts) — say in the same way:
// the day they stand on, the numbers of what is owed, 未収・未払帳's lines and what is owed by account (2026-12-25).

/** The equity the year began with: the books have no account for it. */
export const NET_START = '前期繰越正味財産';

export const NOTHING: MasterRow = { cells: ['記録はありません'] };

export const slash = (day: string) => day.replaceAll('-', '/');
export const monthDay = (day: string) => `${Number(day.slice(5, 7))}/${Number(day.slice(8, 10))}`;
export const sum = (xs: readonly number[]) => xs.reduce((s, n) => s + n, 0);
export const col = (head: string, kind: MasterColumn['kind'], width: number): MasterColumn => ({ head, kind, width });
/** The width of a column that names accounts: a bank, its branch and the number stay on one line. */
export const ACCOUNT_WIDTH = 280;

/** The last day whose figures the book of a fiscal year has; null before its first day. */
export function bookAsOf(fiscalYear: number, startMonth: number, today: string): string | null {
  const { from, to } = fiscalRange(fiscalYear, startMonth);
  return today < from ? null : today < to ? today : to;
}

export const titleOf = (store: BooksStore, id: string | null): string => {
  const a = id ? store.account(id) : null;
  return a ? accountTitle(a) : '（なし）';
};

/** An item's number as people know it: the claim's (TK-2026-001), the old journal's (J-000123); none otherwise. */
export function itemNumbers(store: BooksStore): (item: Pick<Item, 'owner' | 'ownerRef'>) => string {
  const claims = new Map(claimsStore(store).allClaims().map((c) => [c.id, claimNumber(c.fiscal_year, c.seq)]));
  return (item) => {
    if (item.owner === 'claim') return claims.get(item.ownerRef) ?? '';
    return /^J-\d+(?:#\d+)?$/.test(item.ownerRef) ? item.ownerRef : '';
  };
}

/**
 * The name 貸借対照表 has what is owed under: the account's, or the usual name when the account is of the other side
 * (a claim waits on 立替金, an asset: what the committee owes for it is 未払金).
 */
export function owedName(role: BridgeRole, choice: BridgeChoice): { title: string; elsewhere: boolean } {
  const asset = role === 'receivable' || role === 'prepaid';
  const fits = choice.account && (choice.account.kind === 'asset') === asset;
  return { title: fits ? accountTitle(choice.account!) : BRIDGE_DEFAULT_NAMES[role], elsewhere: choice.account !== null && !fits };
}

/** 未収・前払 and 未払・前受 of a day, each on the account the journals put it on (balanceSheet's sums, by account). */
export function owedByAccount(ledger: LedgerStore, asOf: string, bridges: BridgeSource): { assets: [string, number][]; liabilities: [string, number][] } {
  const sums = { assets: new Map<string, number>(), liabilities: new Map<string, number>() };
  const txs = new Map(ledger.liveTxs().map((t) => [t.id, t]));
  const items = new Map(ledger.items({ includeVoided: true }).map((i) => [i.id, i]));
  const choiceOf = (tx: Tx) => bridges.ofTx(tx, tx.itemId ? (items.get(tx.itemId) ?? null) : null);
  const add = (role: BridgeRole, choice: BridgeChoice, yen: number) => {
    // An account of the other side (an item paid before it arose sits on 未払金): named for what it is on the day.
    const name = owedName(role, choice).title;
    const side = role === 'receivable' || role === 'prepaid' ? sums.assets : sums.liabilities;
    side.set(name, (side.get(name) ?? 0) + yen);
  };
  for (const r of openAt(ledger, asOf)) add(r.kind === 'receivable' ? 'receivable' : 'payable', r.via === 'item' ? bridges.ofItem(items.get(r.id)!) : choiceOf(txs.get(r.id)!), r.openYen);
  for (const r of prepaidAt(ledger, asOf)) add(r.kind, choiceOf(txs.get(r.txId)!), r.amountYen);
  return { assets: [...sums.assets], liabilities: [...sums.liabilities] };
}

/** A line of 未収・未払帳: an item, or a transaction that has arisen and whose money moves after the day. */
export interface OwedLine {
  kind: 'receivable' | 'payable';
  /** 発生日. */
  day: string;
  of: { item: Item } | { tx: Tx };
  amountYen: number;
  paidYen: number;
  leftYen: number;
  /** 期日, or the day the transaction's money is to move. */
  due: string | null;
}

export const wordsOfLine = (l: Pick<OwedLine, 'of'>): Pick<Tx, 'counterparty' | 'memo' | 'categoryId'> => ('item' in l.of ? l.of.item : l.of.tx);

/**
 * 未収・未払帳: the items that arose in the year or were still open when it began, with what was paid on them by the day,
 * and the transactions that have arisen and whose money moves after the day (while they wait). 未収 first, by day.
 */
export function owedLines(ledger: LedgerStore, ctx: { fiscalYear: number; from: string; asOf: string }): OwedLine[] {
  const paid = new Map<string, { before: number; by: number }>();
  for (const t of ledger.liveTxs()) {
    if (!t.itemId || t.date > ctx.asOf) continue;
    const p = paid.get(t.itemId) ?? { before: 0, by: 0 };
    p.by += t.amountYen;
    if (t.date < ctx.from) p.before += t.amountYen;
    paid.set(t.itemId, p);
  }
  const lines: OwedLine[] = [];
  for (const i of ledger.items()) {
    if (i.accrualDate > ctx.asOf || (i.kind !== 'receivable' && i.kind !== 'payable')) continue;
    const p = paid.get(i.id) ?? { before: 0, by: 0 };
    if (i.fiscalYear !== ctx.fiscalYear && p.before >= i.amountYen) continue;
    lines.push({ kind: i.kind, day: i.accrualDate, of: { item: i }, amountYen: i.amountYen, paidYen: p.by, leftYen: i.amountYen - p.by, due: i.dueDate });
  }
  const txs = new Map(ledger.liveTxs().map((t) => [t.id, t]));
  for (const r of openAt(ledger, ctx.asOf)) {
    if (r.via !== 'tx') continue;
    const t = txs.get(r.id)!;
    lines.push({ kind: t.kind === 'income' ? 'receivable' : 'payable', day: t.accrualDate, of: { tx: t }, amountYen: t.amountYen, paidYen: 0, leftYen: t.amountYen, due: t.date });
  }
  const order = (l: OwedLine) => (l.kind === 'receivable' ? 0 : 1);
  return lines.sort((x, y) => order(x) - order(y) || x.day.localeCompare(y.day));
}

export const leftOf = (lines: readonly OwedLine[], kind: OwedLine['kind']) => sum(lines.filter((l) => l.kind === kind).map((l) => l.leftYen));
