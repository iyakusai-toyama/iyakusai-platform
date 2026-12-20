import { yen } from '../../../../shared/books.js';
import type { TxView } from '../../../../shared/books-ledger-tx.js';

// How a transaction of the single-entry book reads on the screens (版 '2', 担当 P1-4): its amount with the way the
// money went, and its accounts and 科目 (a 移動 from → to, a 付け替え from → to). No 借方・貸方.

/** ＋ money in, − money out; a 移動 and a 付け替え move it without a sign. */
export function txAmount(t: Pick<TxView, 'kind' | 'amountYen'>): string {
  if (t.kind === 'income') return `＋${yen(t.amountYen)}`;
  if (t.kind === 'expense') return `−${yen(t.amountYen)}`;
  return yen(t.amountYen);
}

/** The money accounts: the one of a 収入・支出, a 移動's from → to; none for a 付け替え. */
export function accountsLine(t: Pick<TxView, 'kind' | 'accountTitle' | 'toAccountTitle'>): string | null {
  if (t.kind === 'move') return `${t.accountTitle ?? ''} → ${t.toAccountTitle ?? ''}`;
  return t.accountTitle;
}

/** The 科目: the one of a 収入・支出, a 付け替え's from → to; none for a 移動. */
export function categoriesLine(t: Pick<TxView, 'kind' | 'categoryTitle' | 'toCategoryTitle'>): string | null {
  if (t.kind === 'reclass') return `${t.categoryTitle ?? ''} → ${t.toCategoryTitle ?? ''}`;
  return t.categoryTitle;
}

/** A row's reading of where the money went: 口座 ← 科目 (収入), 口座 → 科目 (支出), 元 → 先. */
export function flowLine(t: Pick<TxView, 'kind' | 'accountTitle' | 'toAccountTitle' | 'categoryTitle' | 'toCategoryTitle'>): string {
  if (t.kind === 'income') return `${t.accountTitle ?? ''} ← ${t.categoryTitle ?? ''}`;
  if (t.kind === 'expense') return `${t.accountTitle ?? ''} → ${t.categoryTitle ?? ''}`;
  if (t.kind === 'move') return `${t.accountTitle ?? ''} → ${t.toAccountTitle ?? ''}`;
  return `${t.categoryTitle ?? ''} → ${t.toCategoryTitle ?? ''}`;
}

/**
 * A row's money in and out on 帳簿's table (2026-12-11): with the list narrowed to an account, what came into it or
 * left it (a 移動 on its side); without, a 収入 in and a 支出 out, and a 移動 or a 付け替え neither (null, null).
 */
export function rowInOut(t: Pick<TxView, 'kind' | 'amountYen' | 'accountId' | 'toAccountId'>, accountId: string | null): { inYen: number | null; outYen: number | null } {
  if (accountId) {
    if (t.kind === 'income' && t.accountId === accountId) return { inYen: t.amountYen, outYen: null };
    if (t.kind === 'expense' && t.accountId === accountId) return { inYen: null, outYen: t.amountYen };
    if (t.kind === 'move' && t.toAccountId === accountId) return { inYen: t.amountYen, outYen: null };
    if (t.kind === 'move' && t.accountId === accountId) return { inYen: null, outYen: t.amountYen };
    return { inYen: null, outYen: null };
  }
  if (t.kind === 'income') return { inYen: t.amountYen, outYen: null };
  if (t.kind === 'expense') return { inYen: null, outYen: t.amountYen };
  return { inYen: null, outYen: null };
}

/** A day as the badges say it: 1/15 (the whole day is beside the badge, on the row and in the opened one). */
const shortDay = (day: string) => {
  const [, m, d] = day.split('-');
  return `${Number(m)}/${Number(d)}`;
};

/**
 * The badge of a transaction whose money moves after today (2026-12-20, 記帳テスト B-6): 「未払・1/15 に払う予定」 and
 * 「未収・1/15 に入る予定」 for those 未収・未払 counts today, 「1/15 に払う予定」「1/15 に入る予定」「1/15 に移す予定」 for those
 * only to come (the server decides which: TxUpcoming). Null for the rest.
 */
export function upcomingText(t: Pick<TxView, 'kind' | 'date' | 'upcoming'>): string | null {
  if (!t.upcoming || t.kind === 'reclass') return null;
  const day = shortDay(t.date);
  const when = t.kind === 'expense' ? `${day} に払う予定` : t.kind === 'income' ? `${day} に入る予定` : `${day} に移す予定`;
  if (t.upcoming === 'open' && t.kind === 'expense') return `未払・${when}`;
  if (t.upcoming === 'open' && t.kind === 'income') return `未収・${when}`;
  return when;
}
