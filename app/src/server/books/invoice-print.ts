import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { invoiceSubject, validateInvoiceIssuer, type InvoiceIssuer, type InvoicePrintResponse } from '../../shared/books-invoice-print.js';
import {
  DEFAULT_INVOICE_TAX_MODE,
  effectiveTaxMode,
  includedTax,
  INVOICE_TAX_CHOICES,
  INVOICE_TAX_MODE_LABELS,
  isInvoiceTaxChoice,
  isInvoiceTaxMode,
  type InvoiceTaxView,
} from '../../shared/books-invoice-tax.js';
import { DomainError, notFound, type User } from '../domain/types.js';
import { stateOf, type InvoiceRow } from '../payments/store.js';
import type { BooksRouteContext } from './context.js';
import { invoiceTaxStore } from './invoice-tax-store.js';
import { BooksRefused, type BooksStore } from './store.js';

// 請求書の印刷 (2026-12-20, 記帳テスト C-1): 請求管理's invoice printed by the browser (its「PDF に保存」makes the PDF).
// - 請求書の発行者と振込先 (会計設定): who issues it, where to pay, a note — kept in the books' settings with their own
//   version (like 立替の確認の決まり, claims/rules.ts), not in BooksSettings: an earlier image reads the book as before.
//   会計を見る reads them, 会計の確定 changes them (409 for an older screen). Either book (版 '1' and '2').
// - The sheet's facts (GET …/invoices/:invoiceId/print): the invoice's record, its 件名 (the memo's first line, else the
//   organization's kind) and those lines. Read only; nothing is recorded by printing.

// 消費税の書き方 (2026-12-21, shared/books-invoice-tax.ts): chosen on an invoice's print screen by 会計の確定 (PUT
// …/invoices/:invoiceId/tax, its own version, kept by the invoice's id: invoice-tax-store.ts); an invoice not chosen
// prints with 会計設定's default (invoiceIssuer.taxDefault, in the same version as the lines). The default before anyone
// sets it is 「表示しない」: the sheet as before. The amount of the invoice stays what is asked (tax included): the
// sheet only shows the tax in it.

const ISSUER_KEY = 'invoiceIssuer.issuer';
const BANK_KEY = 'invoiceIssuer.bank';
const NOTE_KEY = 'invoiceIssuer.note';
const TAX_DEFAULT_KEY = 'invoiceIssuer.taxDefault';
const VERSION_KEY = 'invoiceIssuer.version';
const UPDATED_AT_KEY = 'invoiceIssuer.updatedAt';
const UPDATED_BY_KEY = 'invoiceIssuer.updatedBy';

const text = (store: BooksStore, key: string) => {
  const v = store.setting<unknown>(key, '');
  return typeof v === 'string' ? v : '';
};

export function invoiceIssuer(store: BooksStore, nameOf: (userId: string) => string): InvoiceIssuer {
  const by = store.setting<string | null>(UPDATED_BY_KEY, null);
  const taxDefault = store.setting<unknown>(TAX_DEFAULT_KEY, DEFAULT_INVOICE_TAX_MODE);
  return {
    issuer: text(store, ISSUER_KEY),
    bank: text(store, BANK_KEY),
    note: text(store, NOTE_KEY),
    taxDefault: isInvoiceTaxMode(taxDefault) ? taxDefault : DEFAULT_INVOICE_TAX_MODE,
    version: store.setting<number>(VERSION_KEY, 1),
    updatedAt: store.setting<string | null>(UPDATED_AT_KEY, null),
    updatedByName: by ? nameOf(by) : null,
  };
}

const invoiceParams = z.strictObject({ invoiceId: z.string().regex(/^iv_[0-9a-f]{16}$/) });
const taxBody = z.strictObject({ expectedVersion: z.number().int().min(0), choice: z.enum(INVOICE_TAX_CHOICES) });

export function registerInvoicePrintRoutes(app: FastifyInstance, ctx: BooksRouteContext): void {
  const { store, deps } = ctx;
  ctx.addHistoryText((h) => {
    if (h.action === 'invoice_issuer_updated') return '請求書の発行者と振込先を変更しました';
    if (h.action !== 'invoice_tax_changed') return null;
    const choice = h.detail?.choice;
    const words = isInvoiceTaxChoice(choice) && choice !== 'default' ? INVOICE_TAX_MODE_LABELS[choice] : '会計設定の既定';
    return `請求書の消費税の書き方を「${words}」に変更しました`;
  });
  const issuer = () => invoiceIssuer(store, ctx.nameOf);
  const taxes = () => invoiceTaxStore(store);

  /** The invoice the print screen is about: 409 without 入金確認 or for a withdrawn one, 404 for none. */
  const printable = (invoiceId: string): InvoiceRow => {
    const payments = deps.payments;
    if (!payments) throw new DomainError('conflict', '入金確認が使えないので、請求書を印刷できません。');
    const invoice = payments.invoice(invoiceId);
    if (!invoice) throw notFound();
    if (stateOf(invoice) === 'void') throw new DomainError('conflict', '取り消した請求は印刷できません。');
    return invoice;
  };

  /** 消費税の書き方 of an invoice as the sheet prints it, worked out from its amount now. */
  const taxView = (invoice: InvoiceRow, user: User): InvoiceTaxView => {
    const row = taxes().row(invoice.id);
    const choice = row?.choice ?? 'default';
    const defaultMode = issuer().taxDefault;
    const mode = effectiveTaxMode(choice, defaultMode);
    return { choice, mode, defaultMode, version: row?.version ?? 0, canChange: ctx.can(user, 'accounting.confirm'), breakdown: mode === 'included' ? includedTax(invoice.amount_yen) : null };
  };

  app.get('/api/books/invoice-issuer', async (request): Promise<{ issuer: InvoiceIssuer }> => {
    ctx.viewer(request);
    return { issuer: issuer() };
  });

  app.put('/api/books/invoice-issuer', async (request): Promise<{ issuer: InvoiceIssuer }> => {
    const user = ctx.editor(request);
    const body = deps.parse(z.strictObject({ expectedVersion: z.number().int().min(1), issuer: z.unknown() }), request.body);
    const input = ctx.checked(() => validateInvoiceIssuer(body.issuer));
    const now = deps.clock();
    store.tx(() => {
      if (issuer().version !== body.expectedVersion) throw new DomainError('conflict', 'ほかの人が先に請求書の発行者と振込先を変更しました。再読み込みしてください。');
      store.setSetting(ISSUER_KEY, input.issuer);
      store.setSetting(BANK_KEY, input.bank);
      store.setSetting(NOTE_KEY, input.note);
      // A screen of before 2026-12-21 sends no taxDefault: kept as it is.
      if (input.taxDefault !== undefined) store.setSetting(TAX_DEFAULT_KEY, input.taxDefault);
      store.setSetting(VERSION_KEY, body.expectedVersion + 1);
      store.setSetting(UPDATED_AT_KEY, now);
      store.setSetting(UPDATED_BY_KEY, user.id);
      // The lines themselves are not copied to the history (a bank account): only that they changed.
      store.addHistory('settings', 'invoice-issuer', user.id, now, 'invoice_issuer_updated', null);
    });
    return { issuer: issuer() };
  });

  app.get('/api/books/invoices/:invoiceId/print', async (request): Promise<InvoicePrintResponse> => {
    const user = ctx.viewer(request);
    const { invoiceId } = deps.parse(invoiceParams, request.params);
    const invoice = printable(invoiceId);
    const org = deps.organizations?.get(invoice.org_id) ?? null;
    const subject = invoiceSubject(invoice.memo, org?.data.kind ?? null, invoice.fiscal_year);
    return {
      number: invoice.number,
      issuedOn: invoice.issued_on,
      dueOn: invoice.due_on,
      amountYen: invoice.amount_yen,
      orgName: org?.data.name ?? invoice.org_name,
      subject: subject.subject,
      subjectFrom: subject.from,
      fiscalYear: invoice.fiscal_year,
      printedOn: ctx.today(),
      issuer: issuer(),
      tax: taxView(invoice, user),
    };
  });

  // 消費税の書き方 of one invoice: 'default' (会計設定's), 'none' or 'included'. Only the choice is written (books.sqlite3);
  // the invoice of 入金確認 and the books' transactions are not touched.
  app.put('/api/books/invoices/:invoiceId/tax', async (request): Promise<{ tax: InvoiceTaxView }> => {
    const user = ctx.editor(request);
    const { invoiceId } = deps.parse(invoiceParams, request.params);
    const body = deps.parse(taxBody, request.body);
    const invoice = printable(invoiceId);
    try {
      taxes().set(invoice.id, body.expectedVersion, body.choice, user.id, deps.clock());
    } catch (err) {
      if (err instanceof BooksRefused && err.reason === 'conflict') throw new DomainError('conflict', 'ほかの人が先にこの請求書の消費税の書き方を変更しました。再読み込みしてください。');
      throw err;
    }
    return { tax: taxView(invoice, user) };
  });
}
