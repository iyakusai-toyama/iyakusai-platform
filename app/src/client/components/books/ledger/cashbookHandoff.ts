// 口座's cards open レポート at the 出納帳 of their account (2026-12-11). Through sessionStorage, as the views of レポート
// are remembered: the card sets the view and the account, the 出納帳 reads the account once when it is next shown.
// 残高照合 (A-4a, 2026-12-12) opens it at one day as well: the days are read once the same way.

const REPORT_VIEW_KEY = 'books-ledger-report-view';
const CASHBOOK_ACCOUNT_KEY = 'books-ledger-cashbook-account';
const CASHBOOK_RANGE_KEY = 'books-ledger-cashbook-range';

/** Open レポート at the 出納帳 of an account (between two days, else its usual days): read once when next shown. */
export function openCashbookOf(accountId: string, range?: { from: string; to: string }): void {
  try {
    sessionStorage.setItem(REPORT_VIEW_KEY, 'cashbook');
    sessionStorage.setItem(CASHBOOK_ACCOUNT_KEY, accountId);
    if (range) sessionStorage.setItem(CASHBOOK_RANGE_KEY, `${range.from}/${range.to}`);
    else sessionStorage.removeItem(CASHBOOK_RANGE_KEY);
  } catch {
    // a private window: レポート opens at its first view, nothing else changes
  }
}

/** The account a card asked the 出納帳 for (once), or null. */
export function takeCashbookAccount(): string | null {
  try {
    const id = sessionStorage.getItem(CASHBOOK_ACCOUNT_KEY);
    sessionStorage.removeItem(CASHBOOK_ACCOUNT_KEY);
    return id;
  } catch {
    return null;
  }
}

/** The days 残高照合 asked the 出納帳 for (once), or null. */
export function takeCashbookRange(): { from: string; to: string } | null {
  try {
    const value = sessionStorage.getItem(CASHBOOK_RANGE_KEY);
    sessionStorage.removeItem(CASHBOOK_RANGE_KEY);
    const m = value ? /^(\d{4}-\d{2}-\d{2})\/(\d{4}-\d{2}-\d{2})$/.exec(value) : null;
    return m ? { from: m[1]!, to: m[2]! } : null;
  } catch {
    return null;
  }
}
