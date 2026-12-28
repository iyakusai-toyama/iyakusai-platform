import { LEDGER_LIMITS, type Tx } from '../../../shared/books-ledger.js';
import {
  STATEMENT_RECONCILE_STATES,
  type StatementReconcileDay,
  type StatementReconcileResponse,
  type StatementReconcileRun,
  type StatementReconcileState,
  type StatementReconcileUnknown,
} from '../../../shared/books-statements.js';
import { addDays, dailyBalances, flowOn, moneyBalance, txList, type LedgerStore } from '../ledger/index.js';
import type { LineStatus } from './state.js';
import type { StatementLineRow } from './store.js';

// 残高照合 (口座：明細から記帳 A-4a, 2026-12-12; 見直し_v1 §5.3 (a), 要件 v5 C): one account's statement against its
// book at the end of each day. The one place for the three that show it — 残高照合's list (every day from the
// statement's first to its last), the card's 差 (its last day) and 月の締め's 口座ごとに残高が一致 (a month's last day,
// close-check.ts) — so they never disagree. Read only. The book's balances are ledger/read.ts's (dailyBalances,
// moneyBalance) and its transactions txList's; the bank's side is the statement's own lines.
// - The statement's balance at the end of a day is its last line's, in the order the lines are kept (the bank's order:
//   GMO's 入出金明細 runs 前の行の残高＋入金−出金＝その行の残高 from top to bottom, several lines a day). A day without
//   lines keeps the day before's. A day whose last line has no balance, or whose lines (all with a balance) do not follow
//   one another in that order (a day split over two imports, the first taken back and imported again), cannot be
//   compared, nor the days after it until a balance is known again (AI の案).
// - Days before the book's start (the end of the day before the account's 期首) are not compared: their money is in the
//   期首.
// - The difference (statement − book) is split (AI の案; shared/books-statements.ts StatementReconcileDay): the 未処理
//   lines, the 対象外 lines, the book's transactions tied to no bank line (from the statement's first day), and what
//   none of them accounts for. Known to show as unexplained without being a mistake (AI の案,
//   docs/books-statements.md §12): a line matched to a transaction a day off (照合 ±1 日), on the day between; a line
//   marked 弥生で記帳済み while its transaction is in the books untied, until it is matched instead.

const signed = (l: Pick<StatementLineRow, 'direction' | 'amountYen'>) => (l.direction === 'in' ? l.amountYen : -l.amountYen);

export interface ReconcileInput {
  ledger: LedgerStore;
  accountId: string;
  /** The account's lines (not taken back), in the bank's order (StatementsStore.linesOf, or liveLines of one account). */
  lines: readonly StatementLineRow[];
  /** Their states (state.ts lineStatuses). */
  statuses: ReadonlyMap<string, LineStatus>;
  /** The book's first day for the account (bookStarts). */
  start: string | null;
}

/**
 * The first day the book has a balance of an account to compare with the bank's: the end of the day before its 期首
 * (moneyBalance counts a 期首 from there), else before the book's first 期首, else before its first transaction. null:
 * no book yet. The book's own first day is read once.
 */
export function bookStarts(ledger: LedgerStore): (accountId: string) => string | null {
  let book: string | null | undefined;
  return (accountId) => {
    const own = ledger.opening(accountId);
    if (own) return addDays(own.onDate, -1);
    if (book === undefined) {
      const first = ledger
        .openings()
        .map((o) => o.onDate)
        .sort()[0];
      const tx = first ? undefined : ledger.liveTxs()[0];
      book = first ? addDays(first, -1) : tx ? addDays(tx.date, -1) : null;
    }
    return book;
  };
}

/** Each account's lines, in the order given (liveLines keeps the bank's order within an account). */
export function linesByAccount(lines: readonly StatementLineRow[]): Map<string, StatementLineRow[]> {
  const out = new Map<string, StatementLineRow[]>();
  for (const l of lines) {
    const own = out.get(l.accountId);
    if (own) own.push(l);
    else out.set(l.accountId, [l]);
  }
  return out;
}

interface DayEnd {
  date: string;
  /** null: not known (reason). */
  balanceYen: number | null;
  reason: StatementReconcileUnknown | null;
}

/** The statement's balance at the end of each day it has lines, oldest first. */
function dayEnds(lines: readonly StatementLineRow[]): DayEnd[] {
  const out: DayEnd[] = [];
  for (let i = 0; i < lines.length; ) {
    const date = lines[i]!.date;
    let j = i;
    while (j < lines.length && lines[j]!.date === date) j += 1;
    const day = lines.slice(i, j);
    const last = day[day.length - 1]!;
    let reason: StatementReconcileUnknown | null = last.balanceYen === null ? 'no_balance' : null;
    // Every line with a balance: each follows the one before it (the bank's order is the order kept). Lines without a
    // balance among them say nothing of the order (the last one's balance is used).
    if (reason === null && day.every((l) => l.balanceYen !== null)) {
      for (let k = 1; k < day.length; k += 1) if (day[k - 1]!.balanceYen! + signed(day[k]!) !== day[k]!.balanceYen) reason = 'order';
    }
    out.push({ date, balanceYen: reason === null ? last.balanceYen : null, reason });
    i = j;
  }
  return out;
}

interface Item {
  date: string;
  yen: number;
  /** Of the part `book`: the transaction. */
  tx?: Tx;
}

/** The parts of a difference (StatementReconcileDay), each a list of items by day. */
type Part = 'open' | 'excluded' | 'book';
const PARTS: readonly Part[] = ['open', 'excluded', 'book'];
type Sums = Record<Part, { yen: number; n: number }>;
const noSums = (): Sums => ({ open: { yen: 0, n: 0 }, excluded: { yen: 0, n: 0 }, book: { yen: 0, n: 0 } });

interface Prepared {
  ends: DayEnd[];
  /**
   * open, excluded: the 未処理 (a conflict too) and the 対象外 lines after the book's start, money in − out. book: the
   * book's transactions of the account tied to no bank line, from the statement's first day, −(in − out). Oldest first.
   */
  items: Record<Part, Item[]>;
}

function prepare(input: ReconcileInput): Prepared {
  const { ledger, accountId, lines, statuses, start } = input;
  const ends = dayEnds(lines);
  const first = lines[0]?.date;
  if (start === null || first === undefined) return { ends, items: { open: [], excluded: [], book: [] } };
  // A line tied to the book through its key (登録済み: its own tie, 入金確認's deposit, a mark) is not an item; a line
  // 未処理 (a conflict too) or 対象外 is.
  const linesIn = (state: 'open' | 'excluded') => lines.filter((l) => l.date > start && statuses.get(l.id)?.state === state).map((l) => ({ date: l.date, yen: signed(l) }));
  // A transaction tied to any bank line (this account's, another account's move, 入金確認's deposit) is not one.
  const from = first > start ? first : addDays(start, 1);
  const book = txList(ledger, { from, accountId })
    .map((t) => ({ t, flow: flowOn(t, accountId) }))
    .filter(({ t, flow }) => flow !== 0 && ledger.liveLinkOfTx(t.id) === null)
    .map(({ t, flow }) => ({ date: t.date, yen: -flow, tx: t }));
  return { ends, items: { open: linesIn('open'), excluded: linesIn('excluded'), book } };
}

/** The parts up to a day (inclusive). */
function sumsTo(p: Prepared, day: string): Sums {
  const out = noSums();
  for (const part of PARTS) {
    for (const i of p.items[part]) {
      if (i.date > day) break;
      out[part].yen += i.yen;
      out[part].n += 1;
    }
  }
  return out;
}

function dayOf(date: string, statementYen: number, bookYen: number, sums: Sums): StatementReconcileDay {
  const diffYen = statementYen - bookYen;
  const { open, excluded, book } = sums;
  return { date, statementYen, bookYen, diffYen, openYen: open.yen, open: open.n, excludedYen: excluded.yen, excluded: excluded.n, bookOnlyYen: book.yen, bookOnly: book.n, unexplainedYen: diffYen - open.yen - excluded.yen - book.yen };
}

const stateOf = (d: StatementReconcileDay): StatementReconcileState => (d.unexplainedYen !== 0 ? 'unexplained' : d.diffYen !== 0 ? 'explained' : 'ok');

/** Whether a day compared differs (a difference, or a part none of the items accounts for). */
export const differs = (d: StatementReconcileDay) => stateOf(d) !== 'ok';

/**
 * Every day of the account's statement against its book (残高照合's list). `titleOf`: the 科目 or the accounts of a
 * transaction in words, for the list of those tied to no bank line.
 */
export function reconcileAccount(input: ReconcileInput, titleOf: (t: Tx) => string = () => ''): Omit<StatementReconcileResponse, 'accountId'> {
  const { ledger, accountId, lines, start } = input;
  const counts = Object.fromEntries(STATEMENT_RECONCILE_STATES.map((s) => [s, 0])) as Record<StatementReconcileState, number>;
  const p = prepare(input);
  const first = lines[0]?.date;
  const last = lines[lines.length - 1]?.date;
  const beforeBook = start === null ? p.ends.length : p.ends.filter((e) => e.date < start).length;
  const none = { bookStart: start, from: null, to: null, runs: [], counts, beforeBook, last: null, bookOnly: [] };
  if (start === null || first === undefined || last === undefined || last < start) return none;
  const from = first > start ? first : start;
  const to = last;

  // The book's balance at the end of each day (dailyBalances answers up to LEDGER_LIMITS.dailyDays at a time).
  const book = new Map<string, number>();
  for (let s = from; s <= to; ) {
    const e = addDays(s, LEDGER_LIMITS.dailyDays) < to ? addDays(s, LEDGER_LIMITS.dailyDays) : to;
    for (const r of dailyBalances(ledger, accountId, s, e)) book.set(r.date, r.balanceYen);
    s = addDays(e, 1);
  }

  const ends = new Map(p.ends.map((e) => [e.date, e]));
  // The statement's balance on the first day compared: the last day end on or before it.
  let balance: number | null = null;
  let reason: StatementReconcileUnknown | null = null;
  for (const e of p.ends) {
    if (e.date > from) break;
    balance = e.balanceYen;
    reason = e.reason;
  }
  const runs: StatementReconcileRun[] = [];
  const at: Record<Part, number> = { open: 0, excluded: 0, book: 0 };
  const sums = noSums();
  let before = 0;
  let lastDay: StatementReconcileDay | null = null;
  for (let d = from; d <= to; d = addDays(d, 1)) {
    const end = ends.get(d);
    if (end && d !== from) {
      balance = end.balanceYen;
      reason = end.reason;
    }
    for (const part of PARTS) {
      const items = p.items[part];
      while (at[part] < items.length && items[at[part]]!.date <= d) {
        sums[part].yen += items[at[part]]!.yen;
        sums[part].n += 1;
        at[part] += 1;
      }
    }
    const run = runs[runs.length - 1];
    if (balance === null) {
      counts.unknown += 1;
      if (run && run.state === 'unknown' && run.reason === reason) {
        run.to = d;
        run.days += 1;
      } else runs.push({ from: d, to: d, days: 1, state: 'unknown', first: null, changeYen: 0, hasLines: end !== undefined, reason });
      continue;
    }
    const day = dayOf(d, balance, book.get(d)!, sums);
    const state = stateOf(day);
    counts[state] += 1;
    if (run && run.state === state && run.first && run.first.diffYen === day.diffYen && run.first.unexplainedYen === day.unexplainedYen) {
      run.to = d;
      run.days += 1;
    } else runs.push({ from: d, to: d, days: 1, state, first: day, changeYen: day.unexplainedYen - before, hasLines: end !== undefined, reason: null });
    before = day.unexplainedYen;
    lastDay = day;
  }
  const upTo = lastDay?.date ?? null;
  const bookOnly = p.items.book.flatMap((i) => (i.tx && upTo !== null && i.date <= upTo ? [{ id: i.tx.id, number: i.tx.number, date: i.date, flowYen: -i.yen, title: titleOf(i.tx), counterparty: i.tx.counterparty, memo: i.tx.memo }] : []));
  return { bookStart: start, from, to, runs, counts, beforeBook, last: lastDay, bookOnly };
}

/** The statement against the book at the end of one day (月の締め: the month's last day). */
export type Comparison =
  /** statementDate: the statement's last day up to it (its balance carries over the days after). */
  | { kind: 'day'; day: StatementReconcileDay; statementDate: string }
  | { kind: 'unknown'; reason: StatementReconcileUnknown; statementDate: string }
  /** No line up to the day; the day is before the book's start; no book yet. */
  | { kind: 'none'; why: 'no_lines' | 'before_book' | 'no_book' };

export function compareOn(input: ReconcileInput, day: string): Comparison {
  const { ledger, accountId, start } = input;
  if (start === null) return { kind: 'none', why: 'no_book' };
  const p = prepare(input);
  const end = p.ends.filter((e) => e.date <= day).pop();
  if (!end) return { kind: 'none', why: 'no_lines' };
  if (day < start) return { kind: 'none', why: 'before_book' };
  if (end.balanceYen === null) return { kind: 'unknown', reason: end.reason ?? 'no_balance', statementDate: end.date };
  return { kind: 'day', day: dayOf(day, end.balanceYen, moneyBalance(ledger, accountId, day), sumsTo(p, day)), statementDate: end.date };
}
