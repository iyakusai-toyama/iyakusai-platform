import { isInvoiceTaxChoice, type InvoiceTaxChoice } from '../../shared/books-invoice-tax.js';
import { BooksRefused, type BooksStore } from './store.js';

// 請求書の消費税の書き方 (2026-12-21, shared/books-invoice-tax.ts) in books.sqlite3: one row an invoice whose print
// screen chose one, by the invoice's id (iv_…). 入金確認's invoice (payments.sqlite3) is not touched: editing it (PUT
// /api/payments/invoices/:id) leaves the choice, and the tax is worked out from its amount each time it is printed
// (nothing but the choice is kept). The table is made here, the first time it is used, with "CREATE TABLE IF NOT
// EXISTS", as 立替精算's 返金先 (claims/refund-store.ts): the file's version stays '1' and an earlier image opens the
// file and leaves the table alone.

export const INVOICE_TAX_SCHEMA = `
CREATE TABLE IF NOT EXISTS invoice_tax_choices(
  invoice_id TEXT PRIMARY KEY,
  choice TEXT NOT NULL,
  version INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL
);
`;

export interface InvoiceTaxChoiceRow {
  invoice_id: string;
  choice: InvoiceTaxChoice;
  version: number;
  updated_at: string;
  updated_by: string;
}

export class InvoiceTaxStore {
  constructor(readonly books: BooksStore) {
    books.db.exec(INVOICE_TAX_SCHEMA);
  }

  /** The invoice's row, or null when its print screen never chose (the default applies). */
  row(invoiceId: string): InvoiceTaxChoiceRow | null {
    const r = this.books.db.prepare('SELECT * FROM invoice_tax_choices WHERE invoice_id=?').get(invoiceId) as Record<string, unknown> | undefined;
    if (!r) return null;
    return {
      invoice_id: String(r.invoice_id),
      // A value this image does not know (a later one wrote it) reads as the default.
      choice: isInvoiceTaxChoice(r.choice) ? r.choice : 'default',
      version: Number(r.version),
      updated_at: String(r.updated_at),
      updated_by: String(r.updated_by),
    };
  }

  /**
   * Sets the invoice's choice. expectedVersion 0: never chosen. Refused as 'conflict' when it changed meanwhile. The same
   * choice again writes nothing. The history keeps the choice (no amount, no account).
   */
  set(invoiceId: string, expectedVersion: number, choice: InvoiceTaxChoice, actor: string, now: string): InvoiceTaxChoiceRow | null {
    return this.books.tx(() => {
      const before = this.row(invoiceId);
      if ((before?.version ?? 0) !== expectedVersion) throw new BooksRefused('conflict');
      if ((before?.choice ?? 'default') === choice) return before;
      if (before) {
        this.books.db.prepare('UPDATE invoice_tax_choices SET choice=?, version=version+1, updated_at=?, updated_by=? WHERE invoice_id=?').run(choice, now, actor, invoiceId);
      } else {
        this.books.db.prepare('INSERT INTO invoice_tax_choices(invoice_id, choice, version, updated_at, updated_by) VALUES(?,?,1,?,?)').run(invoiceId, choice, now, actor);
      }
      this.books.addHistory('invoice', invoiceId, actor, now, 'invoice_tax_changed', { choice });
      return this.row(invoiceId);
    });
  }
}

const opened = new WeakMap<BooksStore, InvoiceTaxStore>();

/** The choices of an open book (one store per BooksStore; the table is made on the first use). */
export function invoiceTaxStore(books: BooksStore): InvoiceTaxStore {
  let store = opened.get(books);
  if (!store) opened.set(books, (store = new InvoiceTaxStore(books)));
  return store;
}
