import { accountTitle } from '../../../shared/books.js';
import { monthOf, monthShortLabel, type CloseCheckPart, type CloseCheckResult, type CloseCheckState } from '../../../shared/books-month-close.js';
import { differenceText } from '../../../shared/books-statements.js';
import { CashStore } from '../cash/store.js';
import { LedgerStore } from '../ledger/index.js';
import type { BooksStore } from '../store.js';
import { STATEMENTS_FEATURE } from './access.js';
import { bookStarts, compareOn, differs, linesByAccount } from './reconcile.js';
import { lineStatuses } from './state.js';
import { StatementsStore } from './store.js';

// 月の締め's 口座ごとに残高が一致 from 残高照合 (A-4a, 2026-12-12; month-close/ ctx.addCloseCheck, docs/books-month-close.md
// §6): each bank account's statement against its book at the end of the month's last day, as 残高照合 compares a day
// (reconcile.ts compareOn). The accounts are those 未処理の明細 counts (month-close/checks.ts): the money accounts in use
// that are not cash, and any account with lines. It runs inside the close's transaction: it reads only, and answers
// 手で確認 rather than throw.

/**
 * Whether a difference at the month's end stops the close. The chair is asked (2026-12-12); until the answer it does
 * not: the check is 手で確認 ('unknown') with the difference and its day in the words. To stop the close on a
 * difference, make this true — the state becomes 残りあり ('open') and the words follow; nothing else changes (the
 * vitest runs both ways through balancesCloseCheck's `stops`).
 */
export const BALANCE_DIFFERENCE_STOPS_CLOSE = false;

const md = (day: string) => `${Number(day.slice(5, 7))}/${Number(day.slice(8, 10))}`;
const BY_HAND = '通帳・銀行の残高と、レポート › 出納帳の月末の残高を手で見比べてください。';

function worst(parts: CloseCheckPart[]): CloseCheckState {
  if (parts.some((p) => p.state === 'open')) return 'open';
  if (parts.some((p) => p.state === 'unknown')) return 'unknown';
  return 'ok';
}

export function balancesCloseCheck(d: { store: BooksStore; featureOn(key: string): boolean }, m: { from: string; to: string }, stops = BALANCE_DIFFERENCE_STOPS_CLOSE): CloseCheckResult {
  const differenceState: CloseCheckState = stops ? 'open' : 'unknown';
  if (!d.featureOn(STATEMENTS_FEATURE)) return { state: 'unknown', text: `口座の銀行の明細を使っていないので（機能が無効）、アプリでは照らせません。${BY_HAND}` };
  try {
    const statements = new StatementsStore(d.store);
    const lines = statements.liveLines();
    if (lines.length === 0) return { state: 'unknown', text: `明細をまだ 1 行も取り込んでいないので、照らせません。${BY_HAND}`, section: 'statements' };
    const ledger = LedgerStore.of(d.store);
    const statuses = lineStatuses(ledger, statements, lines);
    const byAccount = linesByAccount(lines);
    const startOf = bookStarts(ledger);
    const cash = new Set(new CashStore(d.store).cashAccountIds());
    const accounts = d.store.accounts().filter((a) => a.money === 1 && ((a.active === 1 && !cash.has(a.id)) || byAccount.has(a.id)));
    const month = monthShortLabel(monthOf(m.from));
    let differing = 0;
    const parts: CloseCheckPart[] = accounts.map((a) => {
      const name = accountTitle(a);
      const own = byAccount.get(a.id);
      if (!own) return { name, state: 'unknown', text: '明細の取り込みがありません' };
      const c = compareOn({ ledger, accountId: a.id, lines: own, statuses, start: startOf(a.id) }, m.to);
      if (c.kind === 'none') {
        const why = { no_lines: `${md(m.to)} までの明細がありません`, before_book: `${md(m.to)} は帳簿の始まりより前です`, no_book: '帳簿の期首・取引がまだありません' }[c.why];
        return { name, state: 'unknown', text: why };
      }
      if (c.kind === 'unknown') return { name, state: 'unknown', text: `明細の ${c.statementDate} の残高が確かめられません（${c.reason === 'no_balance' ? '残高の列が無い明細' : 'その日の行の並びが残高とつながらない'}）` };
      const through = `明細は ${c.statementDate} まで`;
      // The month's statement may not be imported yet (or nothing moved): as 未処理の明細 says it.
      if (c.statementDate < m.from) return { name, state: 'unknown', text: `${month}の明細がまだありません（${through}）` };
      if (!differs(c.day)) return { name, state: 'ok', text: `${md(m.to)} の残高が一致（${through}）` };
      differing += 1;
      return { name, state: differenceState, text: `${md(m.to)} の${differenceText(c.day)}。${through}` };
    });
    const state = worst(parts);
    const text =
      state === 'ok'
        ? `口座ごとに、${md(m.to)} の残高が明細と一致しています。`
        : differing > 0
          ? `${md(m.to)} の残高が明細と合わない口座があります。口座の明細の「残高照合」で、差の出た日を確かめてください。${stops ? '差がなくなるまで締められません。' : '締めは止めません。'}`
          : `明細で照らせない口座があります。${BY_HAND}`;
    return { state, text, parts, section: 'statements' };
  } catch {
    // Read only and never in the way of the close's transaction: what cannot be counted is left to the person.
    return { state: 'unknown', text: `残高照合を数えられませんでした。${BY_HAND}` };
  }
}
