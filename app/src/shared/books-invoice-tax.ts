// 請求書の消費税の書き方 (2026-12-21, 委員長「消費税は扱えるようにしましょう」): how a printed invoice of 請求管理 shows
// the consumption tax. The committee is not registered for インボイス (decided 2026-07-27: it is neither a company nor a
// sole proprietor, so it has no registration number), and whether its invoices carry the tax is not decided for this
// year: the default prints as before (#360), with no tax line.
// - The amount of the invoice (payments' amount_yen) is the total the payer pays, tax included, as before. 照合・不足の承認・
//   手数料の差額・帳簿の収入 keep using it; the books are not split into 仮受消費税. The tax is only words on the sheet.
// - Chosen per invoice by a person (never from the organization's kind), kept in books.sqlite3 by the invoice's id
//   (server: books/invoice-tax-store.ts); 会計設定 › 請求書の発行者と振込先 has the default for an invoice not chosen.
// - No registration number and no wording of a qualified invoice are printed.

/** The one rate the sheet uses (標準税率). */
export const INVOICE_TAX_RATE_PERCENT = 10;

/** none: no tax line (as before). included: the amount is tax-included; 小計（税抜）・消費税・合計 are printed. */
export const INVOICE_TAX_MODES = ['none', 'included'] as const;
export type InvoiceTaxMode = (typeof INVOICE_TAX_MODES)[number];

/** What an invoice says: a mode, or 'default' (会計設定's default; also an invoice never chosen). */
export const INVOICE_TAX_CHOICES = ['default', ...INVOICE_TAX_MODES] as const;
export type InvoiceTaxChoice = (typeof INVOICE_TAX_CHOICES)[number];

export const INVOICE_TAX_MODE_LABELS: Record<InvoiceTaxMode, string> = {
  none: '表示しない',
  included: '税込で内訳を出す',
};

/** The default of 会計設定 before anyone sets it: as before. */
export const DEFAULT_INVOICE_TAX_MODE: InvoiceTaxMode = 'none';

export const isInvoiceTaxMode = (v: unknown): v is InvoiceTaxMode => typeof v === 'string' && (INVOICE_TAX_MODES as readonly string[]).includes(v);
export const isInvoiceTaxChoice = (v: unknown): v is InvoiceTaxChoice => typeof v === 'string' && (INVOICE_TAX_CHOICES as readonly string[]).includes(v);

/** The lines of a tax-included amount. netYen + taxYen === totalYen. */
export interface InvoiceTaxBreakdown {
  /** 小計（税抜）. */
  netYen: number;
  /** 消費税（10%）. */
  taxYen: number;
  /** 合計: the amount of the invoice. */
  totalYen: number;
  ratePercent: number;
}

/**
 * The tax in a tax-included amount (内税): amount × 10 ÷ 110, the part under 1 yen cut off (AI の判断: 切り捨て); 税抜 is
 * the amount less the tax, so the three lines add up to the amount. Integers only (up to 999,999,999 × 10 is exact).
 */
export function includedTax(amountYen: number): InvoiceTaxBreakdown {
  if (!Number.isSafeInteger(amountYen) || amountYen < 0) throw new RangeError(`not an amount of yen: ${amountYen}`);
  const taxYen = Math.floor((amountYen * INVOICE_TAX_RATE_PERCENT) / (100 + INVOICE_TAX_RATE_PERCENT));
  return { netYen: amountYen - taxYen, taxYen, totalYen: amountYen, ratePercent: INVOICE_TAX_RATE_PERCENT };
}

/** The mode that prints: the invoice's choice, or the default when it has none. */
export const effectiveTaxMode = (choice: InvoiceTaxChoice, defaultMode: InvoiceTaxMode): InvoiceTaxMode => (choice === 'default' ? defaultMode : choice);

/** GET /api/books/invoices/:invoiceId/print › tax, and PUT …/tax's answer. */
export interface InvoiceTaxView {
  /** This invoice's choice ('default': not chosen, or set back to the default). */
  choice: InvoiceTaxChoice;
  /** What the sheet prints. */
  mode: InvoiceTaxMode;
  /** 会計設定 › 請求書の発行者と振込先's default. */
  defaultMode: InvoiceTaxMode;
  /** The choice's version (0: never chosen). */
  version: number;
  /** 会計の確定: may change the choice. */
  canChange: boolean;
  /** The lines printed when mode is 'included' (null: none). */
  breakdown: InvoiceTaxBreakdown | null;
}

/** The words of the screen near the choice (the same in the docs). */
export const INVOICE_TAX_NOTICE = '登録番号は載せません（委員会はインボイスの登録をしていません）。消費税を載せるかは、会計課で決めてください。';
export const INVOICE_TAX_ROUNDING = '消費税は、ご請求金額（税込）× 10 ÷ 110 の 1 円未満を切り捨てた額です。小計（税抜）は、ご請求金額から消費税を引いた額です。';
