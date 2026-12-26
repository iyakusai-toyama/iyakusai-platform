import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTx, LedgerStore, setOpening } from '../../src/server/books/ledger/index.js';
import { backupBook } from '../../src/server/books/master/backup.js';
import { ACCOUNT_WIDTH } from '../../src/server/books/master/figures.js';
import { originalSheets } from '../../src/server/books/master/original.js';
import { sheetTabs } from '../../src/server/books/sheet-tabs.js';
import { monthSheet } from '../../src/server/books/month-close/sheet.js';
import { booksOf, line } from '../../src/server/books/views.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp, SESSION_COOKIE } from '../../src/server/http/app.js';
import { openDemoBooks } from '../../src/server/payments/demo.js';
import { seedState, T0, TEST_HOST, TEST_PORT } from '../helpers.js';
import { addRows, idOf, W } from './books-ledger-shapes.js';

// Which bank an account is of (2026-12-26, 委員長「何銀行か書いてないのが致命傷」): an account with a 表示名 (「メインの口座」)
// is said with its bank on every screen of the books and in the workbooks (委員長「原本控えにも銀行名入れたいな」). People
// choose it on 会計帳簿（控え）'s 「記帳」 and the import looks it up there. Synthetic names and amounts only.

vi.setConfig({ testTimeout: 60_000 });

const EDITOR = 'u-editor-c';
const LABEL = 'メインの口座';
const FULL = `ごうせい銀行 ${LABEL}`;
const BANK = { name: '普通預金', sub: 'ごうせい銀行 本店営業部 _01', kind: 'asset' as const, group: '現金及び預金', money: true, label: LABEL, taxClass: '対象外', active: true };

let dir: string;
let app: FastifyInstance;
let books: NonNullable<ReturnType<typeof openDemoBooks>>['ledger'];
let main: string;
beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-books-bank-name-'));
  const seed = await seedState();
  const demo = openDemoBooks(path.join(dir, 'demo'), seed.users, T0, { bookVersion: '2' })!;
  books = demo.ledger;
  addRows(books);
  main = books.createAccount(BANK, EDITOR, T0).id;
  const ledger = LedgerStore.of(books);
  setOpening(ledger, main, '2026-01-01', 100_000, 0, '', W);
  createTx(
    ledger,
    { kind: 'move', date: '2026-09-15', accrualDate: '2026-09-15', amountYen: 30_000, accountId: main, toAccountId: idOf(books, '現金'), categoryId: null, toCategoryId: null, counterparty: '', memo: '合成の移動', department: '', source: 'manual', sourceRef: null },
    { ...W, by: 'manual' },
  );
  createTx(
    ledger,
    { kind: 'expense', date: '2026-09-16', accrualDate: '2026-09-16', amountYen: 4_000, accountId: main, toAccountId: null, categoryId: idOf(books, '消耗品費'), toCategoryId: null, counterparty: '合成文具', memo: '合成の支払', department: '', source: 'manual', sourceRef: null },
    { ...W, by: 'manual' },
  );
  app = await buildApp({ store: new StateStore(seed, null), listenPort: TEST_PORT, clock: () => T0, demoBooks: demo });
});
afterEach(async () => {
  await app.close();
  rmSync(dir, { recursive: true, force: true });
});

const call = async (method: 'GET' | 'PUT', url: string, body?: unknown) => {
  const res = await app.inject({
    method,
    url,
    headers: { host: TEST_HOST, cookie: `${SESSION_COOKIE}=${EDITOR}`, ...(method === 'PUT' ? { origin: `http://${TEST_HOST}`, 'x-smm-csrf': '1', 'content-type': 'application/json' } : {}) },
    ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
  });
  expect(res.statusCode, `${method} ${url}: ${res.body.slice(0, 200)}`).toBe(200);
  return res.json();
};

/** Every string of an answer that has the 表示名 in it, but for the fields that are the settings' own (label, sub). */
function named(value: unknown, key = ''): string[] {
  if (typeof value === 'string') return key !== 'label' && value.includes(LABEL) ? [value] : [];
  if (Array.isArray(value)) return value.flatMap((v) => named(v, key));
  if (value && typeof value === 'object') return Object.entries(value).flatMap(([k, v]) => named(v, k));
  return [];
}

describe('the bank of an account', () => {
  it('is said on every screen of the books', async () => {
    for (const key of ['double-entry', 'financial-report', 'month-close', 'cash', 'statements']) {
      const { version } = await call('GET', '/api/books/features');
      await call('PUT', '/api/books/features', { expectedVersion: version, key, enabled: true });
    }
    const screens = {
      設定と選択肢: '/api/books/settings',
      やること: '/api/books/summary?fiscalYear=2026',
      帳簿の一覧: '/api/books/ledger/tx?fiscalYear=2026',
      出納帳: `/api/books/ledger/cashbook?fiscalYear=2026&accountId=${main}`,
      残高と予算: '/api/books/ledger/report?fiscalYear=2026',
      期首と締め: '/api/books/ledger/openings',
      未収と未払: '/api/books/ledger/open-items?fiscalYear=2026',
      貸借対照表: '/api/books/ledger/balance-sheet?fiscalYear=2026',
      財務レポート: '/api/books/ledger/financial-report?fiscalYear=2026',
      仕訳帳: '/api/books/ledger/journal?fiscalYear=2026',
      総勘定元帳: '/api/books/ledger/general-ledger?fiscalYear=2026',
      現金: '/api/books/ledger/cash',
      銀行明細: '/api/books/ledger/statements',
    };
    const answers: [string, unknown][] = [];
    for (const [screen, url] of Object.entries(screens)) answers.push([screen, await call('GET', url)]);
    // The sheet of a closed month, without closing one here.
    answers.push(['月の締め', monthSheet({ store: books, ledger: LedgerStore.of(books), today: '2026-10-01', now: T0, featureOn: () => true, nameOf: () => '合成 花子' }, '2026-09', '2026-09-30')]);
    for (const [screen, answer] of answers) {
      const names = named(answer);
      expect(names.length, screen).toBeGreaterThan(0);
      expect(names.filter((n) => !n.includes(FULL)), screen).toEqual([]);
    }
  });

  it('is said wherever the workbooks name the account, and on what people choose it from', () => {
    const opts = { fiscalYear: 2026, today: '2026-10-01', invoices: [] };
    const nameOf = () => '合成 花子';
    const backup = backupBook(books, { ...opts, originalUrl: 'https://docs.google.com/spreadsheets/d/synthetic/edit' })!;
    const workbooks = { 原本: originalSheets(books, { ...opts, nameOf })!, 控え: backup.sheets };
    for (const [which, sheets] of Object.entries(workbooks)) {
      const names = named(sheets);
      expect(names.length, which).toBeGreaterThan(5);
      expect(names.filter((n) => !n.includes(FULL)), which).toEqual([]);
    }
    // A bank and its branch make the name long: every column it goes in has the width for it (委員長、2026-12-27「見本のとおり広げる」).
    for (const [which, sheets] of Object.entries(workbooks)) {
      const narrow = sheets.flatMap((s) => ('rows' in s && !s.hidden ? s.columns.filter((c, i) => c.width < ACCOUNT_WIDTH && s.rows.some((r) => r.cells[i] === FULL)).map((c) => `${s.title} ${c.head}`) : []));
      expect(narrow, which).toEqual([]);
    }
    const entry = backup.sheets.find((s) => s.title === '記帳')!;
    expect(entry.columns.filter((c) => /口座/.test(c.head)).map((c) => c.width)).toEqual([ACCOUNT_WIDTH, ACCOUNT_WIDTH]);
    expect(backup.accounts.get(FULL)?.id).toBe(main);
    expect(backup.accounts.has(LABEL)).toBe(false);
  });

  it('is said in the copy to read (スプレッドシートの写し) too', async () => {
    const before = openDemoBooks(path.join(dir, 'before'), (await seedState()).users, T0)!;
    try {
      const store = before.ledger;
      const bank = store.createAccount(BANK, EDITOR, T0);
      const lines = [line('debit', store.account(idOf(store, '消耗品費'))!, 2_000), line('credit', bank, 2_000)];
      store.createJournal({ date: '2026-09-17', fiscalYear: 2026, form: 'compound', entry: null, counterparty: '合成文具', memo: '合成の仕訳', department: '', source: 'manual', sourceRef: null, claimId: null, yayoiNo: '', yayoiKey: null, sticky: 0, lines }, 'synthetic-journal-0001', EDITOR, T0);
      const names = named(sheetTabs(store, booksOf(store, () => '合成 花子'), '', 2026, '2026/10/01 09:00')).filter((n) => n !== LABEL);
      expect(names.length).toBeGreaterThan(1); // on the journals and on the balances
      expect(names.filter((n) => !n.includes(FULL))).toEqual([]);
    } finally {
      [before.contacts, before.organizations, before.payments, before.ledger].forEach((x) => x.close());
    }
  });
});
