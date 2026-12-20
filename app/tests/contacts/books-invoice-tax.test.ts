import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invoiceTaxStore } from '../../src/server/books/invoice-tax-store.js';
import { LedgerStore } from '../../src/server/books/ledger/index.js';
import type { BooksStore } from '../../src/server/books/store.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp, SESSION_COOKIE } from '../../src/server/http/app.js';
import { openDemoBooks } from '../../src/server/payments/demo.js';
import { seedState, T0, TEST_HOST, TEST_PORT } from '../helpers.js';

// 請求書の消費税の書き方 (2026-12-21, 委員長「消費税は扱えるようにしましょう」): GET /api/books/invoices/:id/print › tax,
// PUT /api/books/invoices/:id/tax (会計の確定, its own version, kept in books.sqlite3 by the invoice's id) and 会計設定's
// default (PUT /api/books/invoice-issuer › taxDefault). The default prints as before (#360); the amount of the invoice
// stays the total (tax included) for 入金確認 and the books. Synthetic names, amounts and days only; the demo's personas
// (u-editor-c: 会計の確定, u-viewer-b: 会計を見る, u-editor-a: a member without 会計).

vi.setConfig({ testTimeout: 60_000 });

const ORIGIN = `http://${TEST_HOST}`;
const EDITOR = 'u-editor-c';
const VIEWER = 'u-viewer-b';
const MEMBER = 'u-editor-a';

let dir: string;
let app: FastifyInstance | null = null;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-books-tax-'));
});
afterEach(async () => {
  await app?.close();
  app = null;
  rmSync(dir, { recursive: true, force: true });
});

const idOf = (books: BooksStore, name: string) => {
  const a = books.accounts().find((x) => x.name === name && x.sub === '');
  if (!a) throw new Error(`no account ${name}`);
  return a.id;
};

async function demoApp(bookVersion: '1' | '2' = '2') {
  const seed = await seedState();
  const demo = openDemoBooks(path.join(dir, `demo${bookVersion}`), seed.users, T0, { bookVersion })!;
  const books = demo.ledger;
  let tick = 0;
  app = await buildApp({ store: new StateStore(seed, null), listenPort: TEST_PORT, clock: () => new Date(Date.parse(T0) + ++tick * 1000).toISOString(), demoBooks: demo });
  const call = async (persona: string, method: 'GET' | 'PUT' | 'POST', url: string, body?: unknown) => {
    const res = await app!.inject({
      method,
      url,
      headers: { host: TEST_HOST, cookie: `${SESSION_COOKIE}=${persona}`, ...(method !== 'GET' ? { origin: ORIGIN, 'x-smm-csrf': '1' } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { payload: JSON.stringify(body) } : {}),
    });
    let json: unknown = null;
    try {
      json = res.json();
    } catch {
      // not JSON
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { status: res.statusCode, json: json as any };
  };
  const payments = demo.payments;
  let tokens = 0;
  /** A new invoice of this amount for the demo's first organization. */
  const invoiceOf = (amountYen: number, payerKana: string, memo = '') => {
    const first = payments.openInvoices()[0]!;
    tokens += 1;
    return payments.createInvoice(
      { orgId: first.org_id, number: '', amountYen, issuedOn: '2026-08-01', dueOn: '2026-10-31', payerKana, memo },
      { name: first.org_name, nameKey: first.org_name_key, fiscalYear: first.fiscal_year },
      `test-invoice-tax-${String(tokens).padStart(6, '0')}`,
      EDITOR,
      T0,
    );
  };
  const print = (persona: string, invoiceId: string) => call(persona, 'GET', `/api/books/invoices/${invoiceId}/print`);
  const setTax = (persona: string, invoiceId: string, expectedVersion: number, choice: unknown) => call(persona, 'PUT', `/api/books/invoices/${invoiceId}/tax`, { expectedVersion, choice });
  const setDefault = async (taxDefault: 'none' | 'included') => {
    const now = (await call(EDITOR, 'GET', '/api/books/invoice-issuer')).json.issuer;
    const res = await call(EDITOR, 'PUT', '/api/books/invoice-issuer', { expectedVersion: now.version, issuer: { issuer: now.issuer, bank: now.bank, note: now.note, taxDefault } });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    return res.json.issuer;
  };
  return { books, demo, payments, call, invoiceOf, print, setTax, setDefault };
}

describe('請求書の消費税の書き方', () => {
  it('prints as before by default: 表示しない, no breakdown, the amount as it is', async () => {
    const d = await demoApp();
    const invoice = d.invoiceOf(100_000, 'ｺﾞｳｾｲｷﾃｲ');
    const sheet = await d.print(VIEWER, invoice.id);
    expect(sheet.status, JSON.stringify(sheet.json)).toBe(200);
    expect(sheet.json.amountYen).toBe(100_000);
    expect(sheet.json.issuer.taxDefault).toBe('none');
    expect(sheet.json.tax).toEqual({ choice: 'default', mode: 'none', defaultMode: 'none', version: 0, canChange: false, breakdown: null });
    // 会計の確定 may change it; the rest of the answer is the same.
    const editor = await d.print(EDITOR, invoice.id);
    expect(editor.json.tax).toMatchObject({ choice: 'default', mode: 'none', canChange: true });
    expect({ ...editor.json, tax: null }).toEqual({ ...sheet.json, tax: null });
    // Reading writes nothing.
    expect(invoiceTaxStore(d.books).row(invoice.id)).toBeNull();
  });

  it('keeps a choice per invoice with a version, for 会計の確定 only, and works the tax out of the amount', async () => {
    const d = await demoApp();
    const invoice = d.invoiceOf(100_000, 'ｺﾞｳｾｲｾﾝﾀｸ');
    const other = d.invoiceOf(110_000, 'ｺﾞｳｾｲﾍﾞﾂ');
    expect((await d.setTax(VIEWER, invoice.id, 0, 'included')).status).toBe(403);
    expect((await d.setTax(MEMBER, invoice.id, 0, 'included')).status).toBe(403);
    expect((await d.print(MEMBER, invoice.id)).status).toBe(403);
    const paymentsVersion = d.payments.invoice(invoice.id)!.version;

    const set = await d.setTax(EDITOR, invoice.id, 0, 'included');
    expect(set.status, JSON.stringify(set.json)).toBe(200);
    // 100,000 × 10 ÷ 110 = 9,090.90…: 9,090 (the part under 1 yen cut off), 税抜 90,910.
    expect(set.json.tax).toEqual({ choice: 'included', mode: 'included', defaultMode: 'none', version: 1, canChange: true, breakdown: { netYen: 90_910, taxYen: 9_090, totalYen: 100_000, ratePercent: 10 } });
    const sheet = await d.print(VIEWER, invoice.id);
    expect(sheet.json.amountYen).toBe(100_000);
    expect(sheet.json.tax).toMatchObject({ choice: 'included', mode: 'included', version: 1, canChange: false, breakdown: { netYen: 90_910, taxYen: 9_090, totalYen: 100_000 } });
    // Another invoice is not chosen (the default).
    expect((await d.print(VIEWER, other.id)).json.tax).toMatchObject({ choice: 'default', mode: 'none', version: 0, breakdown: null });

    // An older screen; a choice that is not one; the same choice again (nothing written).
    const stale = await d.setTax(EDITOR, invoice.id, 0, 'none');
    expect(stale.status).toBe(409);
    expect(stale.json.message).toContain('ほかの人が先にこの請求書の消費税の書き方を変更しました');
    // A malformed request (the screen sends one of the three): 400, as every route's body.
    expect((await d.setTax(EDITOR, invoice.id, 1, 'excluded')).status).toBe(400);
    expect((await d.call(EDITOR, 'PUT', `/api/books/invoices/${invoice.id}/tax`, { expectedVersion: 1 })).status).toBe(400);
    const same = await d.setTax(EDITOR, invoice.id, 1, 'included');
    expect(same.status).toBe(200);
    expect(same.json.tax.version).toBe(1);

    // Back to 表示しない, then to the default.
    expect((await d.setTax(EDITOR, invoice.id, 1, 'none')).json.tax).toMatchObject({ choice: 'none', mode: 'none', version: 2, breakdown: null });
    expect((await d.setTax(EDITOR, invoice.id, 2, 'default')).json.tax).toMatchObject({ choice: 'default', mode: 'none', version: 3 });
    // The history keeps the choices (no amount), the latest first.
    const history = d.books.history('invoice', invoice.id);
    expect(history.map((h) => [h.action, h.detail])).toEqual([
      ['invoice_tax_changed', { choice: 'default' }],
      ['invoice_tax_changed', { choice: 'none' }],
      ['invoice_tax_changed', { choice: 'included' }],
    ]);
    // 入金確認's invoice was not touched.
    expect(d.payments.invoice(invoice.id)!.version).toBe(paymentsVersion);
    expect(d.payments.invoice(invoice.id)!.amount_yen).toBe(100_000);
  });

  it('uses 会計設定’s default for an invoice not chosen; a screen of before keeps it; a chosen invoice keeps its own', async () => {
    const d = await demoApp();
    const plain = d.invoiceOf(61_230, 'ｺﾞｳｾｲｷﾃｲﾁ');
    const chosen = d.invoiceOf(50_000, 'ｺﾞｳｾｲｺﾍﾞﾂ');
    expect((await d.setTax(EDITOR, chosen.id, 0, 'none')).status).toBe(200);
    const issuer = await d.setDefault('included');
    expect(issuer).toMatchObject({ taxDefault: 'included', version: 2 });
    // 61,230 × 10 ÷ 110 = 5,566.36…
    expect((await d.print(VIEWER, plain.id)).json.tax).toMatchObject({ choice: 'default', mode: 'included', defaultMode: 'included', breakdown: { netYen: 55_664, taxYen: 5_566, totalYen: 61_230 } });
    expect((await d.print(VIEWER, chosen.id)).json.tax).toMatchObject({ choice: 'none', mode: 'none', defaultMode: 'included', breakdown: null });
    // A screen of before 2026-12-21 sends the three lines only: the default is kept.
    const before = await d.call(EDITOR, 'PUT', '/api/books/invoice-issuer', { expectedVersion: 2, issuer: { issuer: '合成学園祭実行委員会', bank: '', note: '' } });
    expect(before.status, JSON.stringify(before.json)).toBe(200);
    expect(before.json.issuer).toMatchObject({ issuer: '合成学園祭実行委員会', taxDefault: 'included', version: 3 });
    // A default that is not one; 会計を見る cannot change it.
    const wrong = await d.call(EDITOR, 'PUT', '/api/books/invoice-issuer', { expectedVersion: 3, issuer: { issuer: '', bank: '', note: '', taxDefault: 'default' } });
    expect([wrong.status, wrong.json.details?.field]).toEqual([422, 'taxDefault']);
    expect((await d.call(VIEWER, 'PUT', '/api/books/invoice-issuer', { expectedVersion: 3, issuer: { issuer: '', bank: '', note: '', taxDefault: 'none' } })).status).toBe(403);
    expect((await d.setDefault('none')).taxDefault).toBe('none');
    expect((await d.print(VIEWER, plain.id)).json.tax).toMatchObject({ mode: 'none', breakdown: null });
  });

  it('stays when the invoice is edited (worked out of the new amount), withdrawn and restored', async () => {
    const d = await demoApp();
    const invoice = d.invoiceOf(100_000, 'ｺﾞｳｾｲﾍﾝｼｭｳ', '2026年度 協賛（合成プラン）');
    expect((await d.setTax(EDITOR, invoice.id, 0, 'included')).status).toBe(200);
    // 請求を編集する (入金確認's own route): a new amount.
    const current = d.payments.invoice(invoice.id)!;
    const edited = await d.call(EDITOR, 'PUT', `/api/payments/invoices/${invoice.id}`, {
      expectedVersion: current.version,
      invoice: { orgId: current.org_id, number: current.number, amountYen: 220_000, issuedOn: '2026-08-01', dueOn: '2026-11-30', payerKana: 'ｺﾞｳｾｲﾍﾝｼｭｳ', memo: '2026年度 協賛（合成プラン・増額）' },
    });
    expect(edited.status, JSON.stringify(edited.json)).toBe(200);
    const sheet = await d.print(VIEWER, invoice.id);
    expect(sheet.json).toMatchObject({ amountYen: 220_000, dueOn: '2026-11-30', subject: '2026年度 協賛（合成プラン・増額）' });
    expect(sheet.json.tax).toMatchObject({ choice: 'included', version: 1, breakdown: { netYen: 200_000, taxYen: 20_000, totalYen: 220_000 } });

    // Withdrawn: neither printed nor chosen; restored: the choice is still there.
    const voided = await d.call(EDITOR, 'POST', `/api/payments/invoices/${invoice.id}/void`, { expectedVersion: d.payments.invoice(invoice.id)!.version, note: '合成の取り消し' });
    expect(voided.status, JSON.stringify(voided.json)).toBe(200);
    expect((await d.print(VIEWER, invoice.id)).status).toBe(409);
    expect((await d.setTax(EDITOR, invoice.id, 1, 'none')).status).toBe(409);
    const restored = await d.call(EDITOR, 'POST', `/api/payments/invoices/${invoice.id}/restore`, { expectedVersion: d.payments.invoice(invoice.id)!.version });
    expect(restored.status, JSON.stringify(restored.json)).toBe(200);
    expect((await d.print(VIEWER, invoice.id)).json.tax).toMatchObject({ choice: 'included', version: 1 });
    // An invoice that is not there.
    expect((await d.setTax(EDITOR, 'iv_0000000000000000', 0, 'included')).status).toBe(404);
    expect((await d.setTax(EDITOR, 'not-an-invoice', 0, 'included')).status).toBe(400);
  });

  it('does not change what 入金確認 and the books use: the invoice is paid and booked at its amount (tax included)', async () => {
    const d = await demoApp();
    const books = d.books;
    const ledger = LedgerStore.of(books);
    const invoice = d.invoiceOf(110_000, 'ｺﾞｳｾｲｾﾞｲｺﾐ');
    const txs = ledger.txs('1=1').length;
    expect((await d.setTax(EDITOR, invoice.id, 0, 'included')).status).toBe(200);
    // Choosing writes nothing to the books' transactions.
    expect(ledger.txs('1=1').length).toBe(txs);
    // A deposit of the whole amount: 入金済み, and one 収入 of 110,000 (not split into 税抜 and 消費税).
    const rows = [{ line: 2, date: '2026/09/10', description: 'ﾌﾘｺﾐ ｺﾞｳｾｲｾﾞｲｺﾐ', deposit: '110,000', withdrawal: '', balance: '' }];
    const preview = await d.call(EDITOR, 'POST', '/api/payments/statements/import', { dryRun: true, rows });
    expect((await d.call(EDITOR, 'POST', '/api/payments/statements/import', { dryRun: false, rows, planToken: preview.json.planToken })).status).toBe(200);
    const deposit = d.payments.deposits().filter((x) => x.booked_on === '2026-09-10' && x.amount_yen === 110_000).at(-1)!;
    const booked = await d.call(EDITOR, 'POST', '/api/books/ledger/invoices/confirm-and-book', {
      invoiceId: invoice.id,
      expectedVersion: d.payments.invoice(invoice.id)!.version,
      depositIds: [deposit.id],
      moneyAccountId: idOf(books, '普通預金'),
      categoryId: idOf(books, '協賛金'),
    });
    expect(booked.status, JSON.stringify(booked.json)).toBe(200);
    expect(booked.json).toMatchObject({ state: 'paid', remainingYen: 0, booked: [{ income: { amountYen: 110_000 }, fee: null }] });
    expect(ledger.txs('1=1').length).toBe(txs + 1);
    expect(ledger.txBySource('payments', deposit.id)).toMatchObject({ kind: 'income', amountYen: 110_000 });
    // The sheet still says the same.
    expect((await d.print(VIEWER, invoice.id)).json.tax).toMatchObject({ mode: 'included', breakdown: { netYen: 100_000, taxYen: 10_000, totalYen: 110_000 } });
  });

  it('works on the journal book (版 1) as well', async () => {
    const d = await demoApp('1');
    const invoice = d.invoiceOf(33_000, 'ｺﾞｳｾｲｷｭｳﾊﾞﾝ');
    const set = await d.setTax(EDITOR, invoice.id, 0, 'included');
    expect(set.status, JSON.stringify(set.json)).toBe(200);
    expect(set.json.tax.breakdown).toEqual({ netYen: 30_000, taxYen: 3_000, totalYen: 33_000, ratePercent: 10 });
  });
});
