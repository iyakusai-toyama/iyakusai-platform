// 請求管理 and the single-entry book (版 '2'): what an invoice's confirmed deposits became in the books, and taking a
// confirmation back with them (記帳テストの指摘 K4, 2026-12-20: 確定を解除 left the 収入 booked from the deposit in the
// books, and the person had to find it and withdraw it by hand). Shared by the server (books/ledger-screens/
// invoice-cash-routes.ts) and 請求管理's screen (payments/InvoicePane.tsx). Synthetic data only in tests.

/** A live transaction of the books made from a deposit of 入金確認 (its 収入, and a 支払手数料 booked with it). */
export interface InvoiceBookedTx {
  id: string;
  number: string;
  date: string;
  amountYen: number;
  kind: 'income' | 'expense';
  /** On or before the closing day: it cannot be withdrawn. */
  closed: boolean;
  /** Tied to a bank statement line: withdrawing it puts the line back to 未処理. */
  onLine: boolean;
}

/** GET /api/books/ledger/invoices/:invoiceId/booked: each deposit confirmed on the invoice, with its transactions. */
export interface InvoiceBookedResponse {
  deposits: { depositId: string; txs: InvoiceBookedTx[] }[];
}

/** POST /api/books/ledger/invoices/unconfirm: what was done (the invoice is read again by the screen). */
export interface InvoiceUnconfirmResponse {
  org: 'advanced' | 'reverted' | 'unchanged' | 'failed';
  /** The numbers of the transactions withdrawn (none when asked to keep them, or when there were none). */
  voided: string[];
  /** Bank statement lines put back to 未処理. */
  linesReopened: number;
}
