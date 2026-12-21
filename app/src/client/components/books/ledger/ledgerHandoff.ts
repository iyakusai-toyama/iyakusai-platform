// レポート's names open 帳簿 narrowed to that account or 科目 (2026-12-11, R7). Through sessionStorage, as 口座's cards open
// the 出納帳 (cashbookHandoff.ts): the name sets the conditions, 帳簿 reads them when it is next shown and then forgets
// them (read in the state's first value, cleared after the first paint, so a second first value in development reads
// the same conditions).
// 2026-12-20 (記帳テスト C-5): 部局ごとの収支 opens it narrowed to a 部局, or to those without one (部局なし).

import { ACCOUNT_ID, BOOKS_LIMITS } from '../../../../shared/books';
import { TX_ID } from '../../../../shared/books-ledger';

const KEY = 'books-ledger-tx-filter';

export interface LedgerFilterHandoff {
  accountId?: string;
  categoryId?: string;
  /** A 部局's name (as written on the transactions). */
  department?: string;
  /** Those without a 部局. */
  noDepartment?: boolean;
  openNew?: boolean;
  /** A transaction to open (閲覧's 帳簿（取引一覧） hands it to 取引の記帳・修正 to change it, 2026-12-21). */
  txId?: string;
}

/** Open 帳簿 narrowed to an account or a 科目 (or with the entry form open): read by 帳簿 the next time it is shown. */
export function openLedgerWith(filter: LedgerFilterHandoff): void {
  try {
    sessionStorage.setItem(KEY, JSON.stringify(filter));
  } catch {
    // a private window: 帳簿 opens without the conditions, nothing else changes
  }
}

/** The conditions レポート or ホーム asked 帳簿 for, or none (left in place: clearLedgerFilter forgets them). */
export function readLedgerFilter(): LedgerFilterHandoff {
  try {
    const raw = sessionStorage.getItem(KEY);
    if (!raw) return {};
    const v = JSON.parse(raw) as Record<string, unknown>;
    const id = (x: unknown) => (typeof x === 'string' && ACCOUNT_ID.test(x) ? x : undefined);
    const department = typeof v.department === 'string' && v.department !== '' && v.department.length <= BOOKS_LIMITS.department ? v.department : undefined;
    const txId = typeof v.txId === 'string' && TX_ID.test(v.txId) ? v.txId : undefined;
    return { accountId: id(v.accountId), categoryId: id(v.categoryId), department, noDepartment: v.noDepartment === true, openNew: v.openNew === true, txId };
  } catch {
    return {};
  }
}

export function clearLedgerFilter(): void {
  try {
    sessionStorage.removeItem(KEY);
  } catch {
    // nothing kept
  }
}
