import { describe, expect, it } from 'vitest';
import { validateInvoiceIssuer } from '../../src/shared/books-invoice-print.js';
import { DEFAULT_INVOICE_TAX_MODE, effectiveTaxMode, includedTax, INVOICE_TAX_RATE_PERCENT, isInvoiceTaxChoice, isInvoiceTaxMode } from '../../src/shared/books-invoice-tax.js';
import { PAYMENT_LIMITS } from '../../src/shared/payments.js';

// 請求書の消費税の書き方 (2026-12-21): the one place the tax in a tax-included amount is worked out (内税: × 10 ÷ 110,
// the part under 1 yen cut off; 税抜 = the amount less the tax). Synthetic amounts only.

describe('includedTax', () => {
  it('is 10%: the tax of 110,000 is 10,000', () => {
    expect(INVOICE_TAX_RATE_PERCENT).toBe(10);
    expect(includedTax(110_000)).toEqual({ netYen: 100_000, taxYen: 10_000, totalYen: 110_000, ratePercent: 10 });
  });

  it('cuts off the part under 1 yen when the amount is not a multiple of 11', () => {
    // 100,000 × 10 ÷ 110 = 9,090.90…
    expect(includedTax(100_000)).toEqual({ netYen: 90_910, taxYen: 9_090, totalYen: 100_000, ratePercent: 10 });
    // 61,230 × 10 ÷ 110 = 5,566.36…
    expect(includedTax(61_230)).toMatchObject({ netYen: 55_664, taxYen: 5_566 });
    // 12 × 10 ÷ 110 = 1.09…; 10 × 10 ÷ 110 = 0.90…
    expect(includedTax(12)).toMatchObject({ netYen: 11, taxYen: 1 });
    expect(includedTax(10)).toMatchObject({ netYen: 10, taxYen: 0 });
    expect(includedTax(11)).toMatchObject({ netYen: 10, taxYen: 1 });
  });

  it('gives 0 yen of tax for 1 yen and for 0 yen', () => {
    expect(includedTax(1)).toEqual({ netYen: 1, taxYen: 0, totalYen: 1, ratePercent: 10 });
    expect(includedTax(0)).toEqual({ netYen: 0, taxYen: 0, totalYen: 0, ratePercent: 10 });
  });

  it('is exact for the largest amount an invoice can have', () => {
    expect(PAYMENT_LIMITS.amountMax).toBe(999_999_999);
    // 999,999,999 × 10 ÷ 110 = 90,909,090.8…
    expect(includedTax(999_999_999)).toEqual({ netYen: 909_090_909, taxYen: 90_909_090, totalYen: 999_999_999, ratePercent: 10 });
    expect(includedTax(999_999_990)).toMatchObject({ netYen: 909_090_900, taxYen: 90_909_090 });
  });

  it('always adds up to the amount, and the tax is never more than 10% of 税抜', () => {
    for (const amount of [2, 3, 9, 13, 99, 101, 109, 111, 999, 1_001, 5_000, 33_333, 77_777, 123_456_789]) {
      const t = includedTax(amount);
      expect(t.netYen + t.taxYen).toBe(amount);
      expect(t.taxYen).toBe(Math.floor(amount / 11));
      expect(t.taxYen * 10).toBeLessThanOrEqual(t.netYen);
    }
  });

  it('refuses what is not an amount of yen', () => {
    expect(() => includedTax(-1)).toThrow(RangeError);
    expect(() => includedTax(1.5)).toThrow(RangeError);
    expect(() => includedTax(Number.NaN)).toThrow(RangeError);
  });
});

describe('the choice and the default', () => {
  it('prints the invoice’s choice, or the default when it has none; the default is 表示しない', () => {
    expect(DEFAULT_INVOICE_TAX_MODE).toBe('none');
    expect(effectiveTaxMode('default', 'none')).toBe('none');
    expect(effectiveTaxMode('default', 'included')).toBe('included');
    expect(effectiveTaxMode('none', 'included')).toBe('none');
    expect(effectiveTaxMode('included', 'none')).toBe('included');
    expect([isInvoiceTaxMode('none'), isInvoiceTaxMode('included'), isInvoiceTaxMode('default'), isInvoiceTaxMode('excluded')]).toEqual([true, true, false, false]);
    expect([isInvoiceTaxChoice('default'), isInvoiceTaxChoice('included'), isInvoiceTaxChoice(''), isInvoiceTaxChoice(null)]).toEqual([true, true, false, false]);
  });

  it('takes the default with the lines of 会計設定, and leaves it out when a screen of before sends none', () => {
    const lines = { issuer: '合成学園祭実行委員会', bank: '', note: '' };
    expect(validateInvoiceIssuer(lines)).toEqual(lines);
    expect(validateInvoiceIssuer({ ...lines, taxDefault: 'included' })).toEqual({ ...lines, taxDefault: 'included' });
    expect(() => validateInvoiceIssuer({ ...lines, taxDefault: 'default' })).toThrow('消費税の書き方の既定');
    expect(() => validateInvoiceIssuer({ ...lines, taxDefault: 10 })).toThrow('消費税の書き方の既定');
  });
});
