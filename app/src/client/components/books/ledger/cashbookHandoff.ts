// 口座's cards open レポート at the 出納帳 of their account (2026-12-11). Through sessionStorage, as the views of レポート
// are remembered: the card sets the view and the account, the 出納帳 reads the account once when it is next shown.

const REPORT_VIEW_KEY = 'books-ledger-report-view';
const CASHBOOK_ACCOUNT_KEY = 'books-ledger-cashbook-account';

/** Open レポート at the 出納帳 of an account: read once by the 出納帳 the next time it is shown. */
export function openCashbookOf(accountId: string): void {
  try {
    sessionStorage.setItem(REPORT_VIEW_KEY, 'cashbook');
    sessionStorage.setItem(CASHBOOK_ACCOUNT_KEY, accountId);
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
