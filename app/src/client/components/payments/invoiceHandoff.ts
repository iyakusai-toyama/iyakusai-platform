// 未収・未払's invoices not paid yet open in 請求管理 (2026-12-20, 記帳テスト K7). Through sessionStorage, as レポート's
// names open 帳簿 (books/ledger/ledgerHandoff.ts): the row keeps the invoice's id, 請求管理 opens it when it is next
// shown and then forgets it (read in the state's first value, cleared after the first paint).

const KEY = 'payments-open-invoice';
const INVOICE_ID = /^iv_[0-9a-f]{16}$/;

/** Open this invoice the next time 請求管理 is shown. */
export function openInvoiceLater(invoiceId: string): void {
  try {
    sessionStorage.setItem(KEY, invoiceId);
  } catch {
    // a private window: 請求管理 opens without it, nothing else changes
  }
}

/** The invoice asked for, or null (left in place: clearInvoiceHandoff forgets it). */
export function readInvoiceHandoff(): string | null {
  try {
    const id = sessionStorage.getItem(KEY);
    return id && INVOICE_ID.test(id) ? id : null;
  } catch {
    return null;
  }
}

export function clearInvoiceHandoff(): void {
  try {
    sessionStorage.removeItem(KEY);
  } catch {
    // nothing kept
  }
}
