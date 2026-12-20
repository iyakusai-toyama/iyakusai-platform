import { BooksValidationError } from './books.js';
import { isInvoiceTaxMode, type InvoiceTaxMode, type InvoiceTaxView } from './books-invoice-tax.js';

// 請求書の印刷 (2026-12-20, 記帳テスト C-1 「請求書そのもの（PDF・印刷）を出す操作が見つからなかった」): 請求管理 keeps
// the invoice's record only (団体・金額・請求日・支払の期限・振込名義・メモ). A printed invoice also says who issues it
// (the committee's name, address and contact), where to pay (bank, branch, kind, number, holder) and a note: the lines
// below, kept in 会計設定 › 請求書の発行者と振込先 with their own version (server: books/invoice-print.ts). 会計を見る reads
// them, 会計の確定 changes them. The screen prints with the browser (its「PDF に保存」makes the PDF). Synthetic data only
// in tests.

export const INVOICE_ISSUER_LIMITS = { issuer: 400, bank: 300, note: 500, lines: 12 } as const;

/** The lines a printed invoice carries besides its record (empty: not set). */
export interface InvoiceIssuerInput {
  /** Who issues it: name, address, contact, a line each. */
  issuer: string;
  /** Where to pay: bank, branch, kind, number, holder. */
  bank: string;
  /** 備考 (a note printed at the foot). */
  note: string;
  /**
   * 消費税の書き方の既定 (2026-12-21, books-invoice-tax.ts) for an invoice not chosen on its print screen. Absent in a
   * PUT (a screen of before it): kept as it is.
   */
  taxDefault?: InvoiceTaxMode;
}

/** GET /api/books/invoice-issuer. */
export interface InvoiceIssuer extends InvoiceIssuerInput {
  taxDefault: InvoiceTaxMode;
  version: number;
  updatedAt: string | null;
  updatedByName: string | null;
}

/** GET /api/books/invoices/:invoiceId/print: what the printed invoice says. */
export interface InvoicePrintResponse {
  number: string;
  /** 請求日 of the record (null: not entered; the sheet then prints `printedOn`). */
  issuedOn: string | null;
  dueOn: string | null;
  amountYen: number;
  orgName: string;
  /** 件名: the first line of the invoice's memo, or from the kind of the organization. */
  subject: string;
  /** Where the subject came from (the screen says when it is not the memo). */
  subjectFrom: 'memo' | 'kind';
  fiscalYear: number;
  /** Today in Japan (the day the sheet is printed). */
  printedOn: string;
  issuer: InvoiceIssuer;
  /** 消費税の書き方 of this invoice (2026-12-21): mode 'none' prints the sheet as before. */
  tax: InvoiceTaxView;
}

const fail = (field: string, message: string): never => {
  throw new BooksValidationError(field, message);
};

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0009\u000b-\u001f\u007f\u2028\u2029]/;

/** Several lines of text: NFC, each line trimmed at its end, blank lines at the ends dropped; no other control. */
function lines(value: unknown, field: 'issuer' | 'bank' | 'note', label: string): string {
  if (typeof value !== 'string') return fail(field, `${label}の形式が正しくありません。`);
  const text = value
    .normalize('NFC')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((l) => l.trimEnd())
    .join('\n')
    .replace(/^\n+|\n+$/g, '');
  if (CONTROL.test(text)) return fail(field, `${label}に使えない文字があります。`);
  if (Array.from(text).length > INVOICE_ISSUER_LIMITS[field]) return fail(field, `${label}は ${INVOICE_ISSUER_LIMITS[field]} 文字までです。`);
  if (text.split('\n').length > INVOICE_ISSUER_LIMITS.lines) return fail(field, `${label}は ${INVOICE_ISSUER_LIMITS.lines} 行までです。`);
  return text;
}

/** The server's rule for 請求書の発行者と振込先 (the form shows the same errors). Throws BooksValidationError. */
export function validateInvoiceIssuer(input: unknown): InvoiceIssuerInput {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return fail('issuer', '請求書の発行者と振込先の形式が正しくありません。');
  const o = input as Record<string, unknown>;
  const out: InvoiceIssuerInput = { issuer: lines(o.issuer, 'issuer', '発行者'), bank: lines(o.bank, 'bank', '振込先'), note: lines(o.note, 'note', '備考') };
  if (o.taxDefault !== undefined) {
    if (!isInvoiceTaxMode(o.taxDefault)) return fail('taxDefault', '消費税の書き方の既定は「表示しない」か「税込で内訳を出す」を選んでください。');
    out.taxDefault = o.taxDefault;
  }
  return out;
}

/** 件名 by the kind of the organization when the memo has none (AI の案). */
const SUBJECT_BY_KIND: Record<string, string> = {
  sponsor: '協賛金',
  donor: '寄付金',
  exhibitor: '出展料',
};

/** The 件名 of a printed invoice: the memo's first line, else from the organization's kind and the fiscal year. */
export function invoiceSubject(memo: string, orgKind: string | null, fiscalYear: number): { subject: string; from: 'memo' | 'kind' } {
  const first = memo
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  if (first) return { subject: Array.from(first).slice(0, 80).join(''), from: 'memo' };
  const word = (orgKind && SUBJECT_BY_KIND[orgKind]) ?? 'ご請求';
  return { subject: `${word}（${fiscalYear}年度）`, from: 'kind' };
}

/** YYYY-MM-DD as the sheet prints it (2026年12月20日). */
export function printedDay(day: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  return m ? `${m[1]}年${Number(m[2])}月${Number(m[3])}日` : day;
}

/** The words the detail and the print screen show when 振込先 is not set. */
export const INVOICE_BANK_MISSING = '振込先が未設定です（会計設定 › 請求書の発行者と振込先）。';
/** The words they show when 発行者 is not set. */
export const INVOICE_ISSUER_MISSING = '発行者が未設定です（会計設定 › 請求書の発行者と振込先）。';
