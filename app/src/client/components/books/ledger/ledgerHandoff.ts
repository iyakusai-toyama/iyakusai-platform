// レポート's names open 帳簿 narrowed to that account or 科目 (2026-12-11, R7). Through sessionStorage, as 口座's cards open
// the 出納帳 (cashbookHandoff.ts): the name sets the conditions, 帳簿 reads them when it is next shown and then forgets
// them (read in the state's first value, cleared after the first paint, so a second first value in development reads
// the same conditions).

import { ACCOUNT_ID } from '../../../../shared/books';

const KEY = 'books-ledger-tx-filter';

export interface LedgerFilterHandoff {
  accountId?: string;
  categoryId?: string;
  openNew?: boolean;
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
    return { accountId: id(v.accountId), categoryId: id(v.categoryId), openNew: v.openNew === true };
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
