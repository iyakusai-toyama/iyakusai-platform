import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invoiceSubject } from '../../src/shared/books-invoice-print.js';
import { LEDGER_LIMITS } from '../../src/shared/books-ledger.js';
import { depositKey, normalizePayerName } from '../../src/shared/payments.js';
import { LedgerStore } from '../../src/server/books/ledger/index.js';
import { StatementsStore } from '../../src/server/books/statements/store.js';
import type { BooksStore } from '../../src/server/books/store.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp, SESSION_COOKIE } from '../../src/server/http/app.js';
import type { PaymentsStore } from '../../src/server/payments/store.js';
import { openDemoBooks } from '../../src/server/payments/demo.js';
import { seedState, T0, TEST_HOST, TEST_PORT } from '../helpers.js';

// The limits of 会計 found beside the listed ones (2026-12-31): lists that ended without a word (the invoices a deposit
// may be for, the imports that can be taken back), counts that refused with a line about the form (deposits booked or
// put on an invoice at once, a long search), and the record of a close, which must never be too long for the close.
// On the demo's single-entry book (版 '2') with synthetic data only.

vi.setConfig({ testTimeout: 120_000 });

const ORIGIN = `http://${TEST_HOST}`;
const EDITOR = 'u-editor-c';
const VIEWER = 'u-viewer-b';

let dir: string;
let app: FastifyInstance;
let books: BooksStore;
let payments: PaymentsStore;

beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-books-limits-rest-'));
  const seed = await seedState();
  const demo = openDemoBooks(path.join(dir, 'demo'), seed.users, T0, { bookVersion: '2' })!;
  books = demo.ledger;
  payments = demo.payments;
  books.setSetting('features', { statements: true, 'month-close': true });
  let tick = 0;
  app = await buildApp({ store: new StateStore(seed, null), listenPort: TEST_PORT, clock: () => new Date(Date.parse(T0) + ++tick * 1000).toISOString(), demoBooks: demo });
});
afterEach(async () => {
  await app.close();
  rmSync(dir, { recursive: true, force: true });
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the answers are read loosely here
const call = async (persona: string, method: 'GET' | 'POST', url: string, body?: unknown): Promise<{ status: number; json: any }> => {
  const res = await app.inject({ method, url, headers: { host: TEST_HOST, cookie: `${SESSION_COOKIE}=${persona}`, ...(method === 'POST' ? { origin: ORIGIN, 'x-smm-csrf': '1' } : {}) }, ...(body !== undefined ? { payload: body as object } : {}) });
  return { status: res.statusCode, json: res.json() };
};

let tokens = 0;
/** A new invoice for the demo's first organization. */
const invoiceOf = (amountYen: number) => {
  const first = payments.openInvoices()[0]!;
  return payments.createInvoice(
    { orgId: first.org_id, number: '', amountYen, issuedOn: '2026-08-01', dueOn: '2026-10-31', payerKana: '', memo: '' },
    { name: first.org_name, nameKey: first.org_name_key, fiscalYear: first.fiscal_year },
    `test-limits-rest-${String((tokens += 1)).padStart(6, '0')}`,
    EDITOR,
    T0,
  );
};
/** One import of this many deposits of 1,000 yen; their ids. */
const depositsOf = (n: number, label = '合成の明細') => {
  const before = new Set(payments.deposits().map((d) => d.id));
  const rows = Array.from({ length: n }, (_, i) => {
    const description = `ｺﾞｳｾｲ${i}`;
    const row = { bookedOn: '2026-09-10', description, amountYen: 1_000, balanceYen: null };
    return { ...row, line: i + 2, payerKey: normalizePayerName(description), dupKey: depositKey(row) };
  });
  payments.addImport(label, rows, EDITOR, T0);
  return payments.deposits().filter((d) => !before.has(d.id)).map((d) => d.id);
};

describe('入金と請求', () => {
  it('offers every open invoice for a deposit, and lists every import with the ones that can be taken back', async () => {
    for (let i = 0; i < 40; i += 1) invoiceOf(5_000 + i);
    const [deposit] = depositsOf(1);
    const detail = await call(VIEWER, 'GET', `/api/payments/deposits/${deposit}`);
    expect(detail.status).toBe(200);
    expect(detail.json.candidates).toHaveLength(payments.openInvoices().length);
    expect(detail.json.candidates.length).toBeGreaterThan(40);

    const before = payments.imports().length;
    for (let i = 0; i < 25; i += 1) depositsOf(1, `合成の明細 ${i}`);
    const listed = (await call(VIEWER, 'GET', '/api/payments/overview')).json.imports as { id: string; label: string }[];
    expect(listed).toHaveLength(before + 25);
    // The oldest of them is still there to be taken back.
    const oldest = listed.find((i) => i.label === '合成の明細 0')!;
    expect((await call(EDITOR, 'POST', `/api/payments/imports/${oldest.id}/remove`, {})).json).toEqual({ removed: true });
  });

  it('puts many deposits on one invoice, books them all at once, and says how many when they are too many', async () => {
    const ids = depositsOf(250);
    const invoice = invoiceOf(250_000);
    const confirmed = await call(EDITOR, 'POST', `/api/payments/invoices/${invoice.id}/confirm`, { expectedVersion: invoice.version, depositIds: ids });
    expect(confirmed.status, confirmed.json.message).toBe(200);
    expect(confirmed.json.invoice.invoice).toMatchObject({ state: 'paid', paidYen: 250_000 });

    const list = (await call(EDITOR, 'GET', '/api/books/ledger/deposits')).json;
    const [moneyAccountId, accountId] = [list.moneyAccounts[0].id as string, list.incomeAccounts[0].id as string];
    const items = ids.map((depositId) => ({ depositId, moneyAccountId, accountId }));
    const booked = await call(EDITOR, 'POST', '/api/books/ledger/deposits/book', { items });
    expect(booked.status, booked.json.message).toBe(200);
    expect(booked.json).toEqual({ booked: 250 });
    const ledger = LedgerStore.of(books);
    expect(ids.every((id) => ledger.txBySource('payments', id)?.amountYen === 1_000)).toBe(true);

    const count = ledger.txs().length;
    const many = Array.from({ length: LEDGER_LIMITS.settleMax + 1 }, (_, i) => ({ depositId: `dp_${i.toString(16).padStart(16, '0')}`, moneyAccountId, accountId }));
    const refused = await call(EDITOR, 'POST', '/api/books/ledger/deposits/book', { items: many });
    expect(refused.status).toBe(422);
    expect(refused.json.message).toBe('一度に帳簿に登録できるのは 1,000 件までです（選んだのは 1,001 件）。分けてください。');
    expect(ledger.txs()).toHaveLength(count);
  });

  it('prints the whole first line of a memo as the 件名', () => {
    const long = '合成の件名'.repeat(30);
    expect(invoiceSubject(`${long}\n二行目`, 'sponsor', 2026)).toEqual({ subject: long, from: 'memo' });
  });
});

describe('帳簿', () => {
  it('takes a search longer than the 100 characters of before', async () => {
    const q = encodeURIComponent('合成の長い摘要'.repeat(60));
    const res = await call(VIEWER, 'GET', `/api/books/ledger/tx?q=${q}`);
    expect(res.status).toBe(200);
    expect(res.json.txs).toEqual([]);
  });
});

describe('月の締め', () => {
  it('closes with lines left in many accounts: the record says where it was cut', async () => {
    const statements = new StatementsStore(books);
    for (const i of statements.imports()) statements.removeImport(i.id, 'test', T0);
    const names = Array.from({ length: 80 }, (_, i) => `合成の口座${String(i + 1).padStart(3, '0')}`);
    for (const [i, label] of names.entries()) {
      const account = books.createAccount({ name: `合成口座${i + 1}`, sub: '', kind: 'asset', group: '流動資産', money: true, label: `${label}・${'長い表示名'.repeat(4)}`, taxClass: '対象外', active: true }, 'test', T0);
      statements.addImport(account.id, '合成の明細', [{ line: 2, date: '2026-07-10', direction: 'out', description: 'ｺﾞｳｾｲ', amountYen: 100 + i, balanceYen: null, dupKey: `synthetic-dup-${i}`, lineKey: `synthetic-line-${i}` }], 'test', T0);
    }
    const url = '/api/books/ledger/month-close';
    const view = (await call(EDITOR, 'GET', `${url}?month=2026-08`)).json;
    const check = view.target.checks.find((c: { key: string }) => c.key === 'statements');
    // The screen names every account; the record of the close holds as many as fit.
    expect(check.left.length).toBeGreaterThan(LEDGER_LIMITS.reason);
    expect(check.left).toContain('合成の口座080');
    expect(view.target.ready).toBe(true);
    const done = await call(EDITOR, 'POST', url, { month: '2026-08', expected: null });
    expect(done.status, done.json.message).toBe(200);
    const reason = LedgerStore.of(books).revisions('closed', 'ledger')[0]!.reason;
    expect(reason.length).toBeLessThanOrEqual(LEDGER_LIMITS.reason);
    expect(reason).toContain('残ったまま締めた項目：未処理の明細（口座ごと） 合成の口座001');
    expect(reason).toContain('…（以下は省略）');
  });
});
