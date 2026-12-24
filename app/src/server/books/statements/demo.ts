import { lineKey } from '../ledger/line-key.js';
import type { BooksDemoContext } from '../demo.js';
import type { BooksStore } from '../store.js';
import { StatementsStore, type NewStatementLine } from './store.js';

// 口座：明細から記帳 in the demo (A-3, 2026-12-12): one made-up statement of 普通預金, as a bank gives it — the lines of
// the demo book's own transactions (版 '2': they come up as 照合 candidates), a fee and a deposit not in the books, and
// the running balance from the demo's opening (800,000). Every name and amount is synthetic. The part's switch is off by
// default, so the lines stay out of sight until it is turned on.

/** The label of that import. */
export const DEMO_STATEMENT_LABEL = 'デモの入出金明細.csv';

export function seedStatementsDemo(store: BooksStore, ctx: BooksDemoContext): void {
  const statements = new StatementsStore(store);
  if (statements.liveLines().length > 0) return;
  const rows: [monthDay: string, description: string, signedYen: number][] = [
    ['06-10', 'ゴウセイインサツ(カ', -55_000],
    ['07-01', 'フリコミ ゴウセイコウエンカイ', 30_000],
    ['07-15', 'ATM ヒキダシ', -50_000],
    ['08-05', 'フリコミテスウリヨウ', -440],
    ['09-20', 'フリコミ ゴウセイシヨウジ(カ', 60_000],
    ['09-21', 'フリコミテスウリヨウ', -440],
    ['09-25', 'フリコミ ゴウセイサ-クル', 12_000],
  ];
  let balance = 800_000;
  const lines: NewStatementLine[] = rows
    .map(([md, description, signed], i) => ({ i, date: ctx.day(md), description, signed }))
    .sort((a, b) => a.date.localeCompare(b.date) || a.i - b.i)
    .map(({ i, date, description, signed }) => {
      balance += signed;
      const fields = { direction: signed > 0 ? ('in' as const) : ('out' as const), date, description, amountYen: Math.abs(signed), balanceYen: balance };
      return { line: i + 2, ...fields, dupKey: lineKey(fields), lineKey: lineKey(fields) };
    });
  store.tx(() => {
    statements.addImport(ctx.id('普通預金'), DEMO_STATEMENT_LABEL, lines, ctx.actor, ctx.now);
  });
}
