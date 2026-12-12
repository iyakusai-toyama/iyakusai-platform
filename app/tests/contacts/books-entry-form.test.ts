import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BOOKS_LIMITS, type AccountView } from '../../src/shared/books.js';
import type { TxInput } from '../../src/shared/books-ledger.js';
import { counterpartyKey, TX_SUGGESTIONS_MAX, type TxSuggestionsResponse } from '../../src/shared/books-tx-suggest.js';
import { createTx, LEDGER_REFUSALS, LedgerStore } from '../../src/server/books/ledger/index.js';
import { sheetTabs } from '../../src/server/books/sheet-tabs.js';
import { BOOKS_BACKUP_TABLES } from '../../src/server/books/tables.js';
import { booksOf } from '../../src/server/books/views.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp, SESSION_COOKIE } from '../../src/server/http/app.js';
import { openDemoBooks } from '../../src/server/payments/demo.js';
import { EDITOR_C, NOACCESS_D, seedState, TEST_HOST, TEST_PORT, VIEWER_B } from '../helpers.js';

// 記帳のフォームを短く (R5) と 科目の説明 (R12) of 会計の使いやすさ見直し (2026-12-11), on the demo's synthetic book:
// - GET /api/books/ledger/tx/suggestions: the 相手先 written before, one per 相手先 and kind, newest first, from the start
//   of last fiscal year, without the withdrawn ones and without accounts turned off since; 会計を見る reads it, and it
//   answers 409 before the switch like the book's other routes;
// - 科目の説明: written with the account by 会計の確定 (one line, 200 characters, empty clears it), read with every
//   account view (the settings, 立替精算's choices), counted by the backup, and written in the spreadsheet's 科目 tab.

vi.setConfig({ testTimeout: 60_000 });

const ORIGIN = `http://${TEST_HOST}`;
const NOW = '2026-12-01T00:00:00.000Z';
const YEAR = 2026;

let dir: string;
let app: FastifyInstance | null = null;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-books-entry-form-'));
});
afterEach(async () => {
  await app?.close();
  app = null;
  rmSync(dir, { recursive: true, force: true });
});

/** `clock`: the app's time (the demo's book is made at NOW, so a later clock makes the demo's year an old one). */
async function demoApp(version: '1' | '2' = '2', clock = NOW) {
  const seed = await seedState();
  const demo = openDemoBooks(path.join(dir, 'demo'), seed.users, NOW, { bookVersion: version })!;
  expect(demo).not.toBeNull();
  const books = demo.ledger;
  let tick = 0;
  app = await buildApp({ store: new StateStore(seed, null), listenPort: TEST_PORT, clock: () => new Date(Date.parse(clock) + ++tick * 1000).toISOString(), demoBooks: demo });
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
  const accounts = async (who = EDITOR_C) => (await call(who, 'GET', '/api/books/settings')).json.accounts as AccountView[];
  const all = await accounts();
  const id = (name: string) => all.find((a) => a.name === name)!.id;
  const suggestions = async (who = VIEWER_B) => (await call(who, 'GET', '/api/books/ledger/tx/suggestions')).json as TxSuggestionsResponse;
  return { books, ledger: LedgerStore.of(books), call, id, accounts, suggestions };
}

type Demo = Awaited<ReturnType<typeof demoApp>>;

/** A transaction written straight into the book (as a feature would), 手入力 unless said. */
const tx = (d: Demo, f: Partial<TxInput> & { counterparty: string }) =>
  createTx(
    d.ledger,
    {
      kind: 'expense',
      date: `${YEAR}-11-10`,
      accrualDate: null,
      amountYen: 1_100,
      accountId: d.id('現金'),
      toAccountId: null,
      categoryId: d.id('消耗品費'),
      toCategoryId: null,
      memo: '合成の品',
      department: '企画課',
      source: 'manual',
      sourceRef: null,
      ...f,
    } as TxInput,
    { by: 'manual', actor: EDITOR_C, now: NOW },
  );

describe('前回の相手先 (GET /api/books/ledger/tx/suggestions)', () => {
  it('answers 409 before the switch, and only to those who may read the books', async () => {
    const before = await demoApp('1');
    const res = await before.call(VIEWER_B, 'GET', '/api/books/ledger/tx/suggestions');
    expect(res.status).toBe(409);
    expect(res.json.message).toBe(LEDGER_REFUSALS.ledger_inactive.message);
    await app?.close();
    app = null;
    const d = await demoApp();
    expect((await d.call(NOACCESS_D, 'GET', '/api/books/ledger/tx/suggestions')).status).toBe(403);
    expect((await d.call(VIEWER_B, 'GET', '/api/books/ledger/tx/suggestions')).status).toBe(200);
  });

  it('gives the last 収入・支出 of each 相手先 and kind, newest first, the way the form matches a name', async () => {
    const d = await demoApp();
    // The demo's own: 合成印刷株式会社 paid from 普通預金 as 広告宣伝費 for 広報課.
    const demo = (await d.suggestions()).suggestions.find((s) => s.counterparty === '合成印刷株式会社')!;
    expect(demo).toMatchObject({ kind: 'expense', accountId: d.id('普通預金'), categoryId: d.id('広告宣伝費'), department: '広報課' });
    expect(demo.number).toMatch(/\S/);

    tx(d, { counterparty: '合成文具店', date: `${YEAR}-10-01`, categoryId: d.id('消耗品費'), department: '企画課' });
    const last = tx(d, { counterparty: '合成文具店 ', date: `${YEAR}-11-01`, categoryId: d.id('事務用品費'), department: '' });
    // A later one withdrawn does not count; an income of the same name is its own.
    const withdrawn = tx(d, { counterparty: '合成文具店', date: `${YEAR}-11-20`, categoryId: d.id('雑費') });
    expect((await d.call(EDITOR_C, 'POST', `/api/books/ledger/tx/${withdrawn.id}/void`, { expectedVersion: withdrawn.version, reason: '試験' })).status).toBe(200);
    tx(d, { counterparty: '合成文具店', kind: 'income', date: `${YEAR}-09-01`, accountId: d.id('普通預金'), categoryId: d.id('雑収入'), department: '' });
    // 移動 and 付け替え have no 相手先's 科目 to offer.
    tx(d, { counterparty: '合成文具店', kind: 'move', date: `${YEAR}-11-25`, accountId: d.id('普通預金'), toAccountId: d.id('現金'), categoryId: null, department: '' });
    // Full-width letters and spaces are the same name (NFKC, spaces folded, any case).
    tx(d, { counterparty: 'ＡＢＣ　商会', date: `${YEAR}-11-05`, categoryId: d.id('会議費') });

    const got = (await d.suggestions()).suggestions;
    const stationer = got.filter((s) => counterpartyKey(s.counterparty) === '合成文具店');
    expect(stationer).toHaveLength(2);
    expect(stationer[0]).toMatchObject({ kind: 'expense', number: last.number, categoryId: d.id('事務用品費'), accountId: d.id('現金'), department: '', date: `${YEAR}-11-01` });
    expect(stationer[1]).toMatchObject({ kind: 'income', categoryId: d.id('雑収入'), accountId: d.id('普通預金') });
    expect(got.some((s) => s.kind !== 'income' && s.kind !== 'expense')).toBe(false);
    expect(counterpartyKey('abc 商会')).toBe(counterpartyKey('ＡＢＣ　商会'));
    expect(got.filter((s) => counterpartyKey(s.counterparty) === counterpartyKey('abc 商会'))).toHaveLength(1);
    // Newest first (by 日付).
    const dates = got.map((s) => s.date);
    expect([...dates].sort().reverse()).toEqual(dates);
  });

  it('leaves out what is older than last fiscal year and accounts turned off, and stops at the most it sends', async () => {
    // Two years on: the year before last (the demo's year) is left out, last year is in.
    const d = await demoApp('2', `${YEAR + 2}-06-01T00:00:00.000Z`);
    tx(d, { counterparty: '合成の古い取引先', date: `${YEAR}-12-31` });
    tx(d, { counterparty: '合成の昨年の取引先', date: `${YEAR + 1}-01-01` });
    tx(d, { counterparty: '合成の旅行会社', date: `${YEAR + 1}-03-01`, categoryId: d.id('旅費交通費') });
    // 旅費交通費 turned off since: not offered again (the form would be refused); the 口座 still is.
    const travel = (await d.accounts()).find((a) => a.name === '旅費交通費')!;
    const off = await d.call(EDITOR_C, 'PUT', `/api/books/accounts/${travel.id}`, {
      expectedVersion: travel.version,
      account: { name: travel.name, sub: travel.sub, kind: travel.kind, group: travel.group, money: travel.money, label: travel.label, taxClass: travel.taxClass, active: false },
    });
    expect(off.status).toBe(200);
    let got = (await d.suggestions()).suggestions;
    expect(got.some((s) => s.counterparty === '合成の古い取引先' || s.counterparty === '合成印刷株式会社')).toBe(false);
    expect(got.some((s) => s.counterparty === '合成の昨年の取引先')).toBe(true);
    expect(got.find((s) => s.counterparty === '合成の旅行会社')).toMatchObject({ categoryId: null, accountId: d.id('現金') });

    d.ledger.run(() => {
      for (let i = 0; i < TX_SUGGESTIONS_MAX + 5; i += 1) tx(d, { counterparty: `合成の取引先${String(i).padStart(3, '0')}`, date: `${YEAR + 1}-11-30` });
    });
    got = (await d.suggestions()).suggestions;
    expect(got).toHaveLength(TX_SUGGESTIONS_MAX);
    // The newest are kept: the last one written comes first.
    expect(got[0]!.counterparty).toBe(`合成の取引先${String(TX_SUGGESTIONS_MAX + 4).padStart(3, '0')}`);
  });
});

describe('科目の説明', () => {
  const update = (d: Demo, a: AccountView, extra: Record<string, unknown>, who = EDITOR_C) =>
    d.call(who, 'PUT', `/api/books/accounts/${a.id}`, {
      expectedVersion: a.version,
      account: { name: a.name, sub: a.sub, kind: a.kind, group: a.group, money: a.money, label: a.label, taxClass: a.taxClass, active: a.active },
      ...extra,
    });

  it('comes with the demo, and is read with the accounts by those who read the books and in 立替精算', async () => {
    const d = await demoApp();
    const office = (await d.accounts(VIEWER_B)).find((a) => a.name === '事務用品費')!;
    expect(office.note).toContain('広告宣伝費');
    expect((await d.accounts(VIEWER_B)).find((a) => a.name === '雑費')!.note).toBe('');
    // A member without the books reads the 科目 they may choose on a claim, with their notes.
    const claims = await d.call(NOACCESS_D, 'GET', '/api/books/claims');
    expect(claims.status).toBe(200);
    expect((claims.json.accounts as AccountView[]).find((a) => a.name === '事務用品費')!.note).toBe(office.note);
  });

  it('is written by 会計の確定 with the account: one line, 200 characters, empty clears it, absent keeps it', async () => {
    const d = await demoApp();
    const misc = (await d.accounts()).find((a) => a.name === '雑費')!;
    // Only 会計の確定 writes.
    expect((await update(d, misc, { note: '合成の説明' }, VIEWER_B)).status).toBe(403);
    // Too long: refused on the field, and the account is not changed either.
    const long = await update(d, misc, { note: 'あ'.repeat(BOOKS_LIMITS.accountNote + 1) });
    expect(long.status).toBe(422);
    expect(long.json.details?.field).toBe('note');
    expect((await d.accounts()).find((a) => a.id === misc.id)!.version).toBe(misc.version);

    const saved = await update(d, misc, { note: ' ほかの科目に\n当たらない少額のもの。 ' });
    expect(saved.status).toBe(200);
    const after = (saved.json.accounts as AccountView[]).find((a) => a.id === misc.id)!;
    expect(after.note).toBe('ほかの科目に 当たらない少額のもの。');
    // Saved again without a note (an older screen, or 弥生's sync): the note stays.
    const kept = await update(d, after, { account: { name: after.name, sub: after.sub, kind: after.kind, group: after.group, money: after.money, label: '合成の雑費', taxClass: after.taxClass, active: true } });
    expect(kept.status).toBe(200);
    const relabelled = (kept.json.accounts as AccountView[]).find((a) => a.id === misc.id)!;
    expect(relabelled).toMatchObject({ title: '合成の雑費', note: 'ほかの科目に 当たらない少額のもの。' });
    // Empty clears it (the row goes).
    const cleared = await update(d, relabelled, { note: '' });
    expect((cleared.json.accounts as AccountView[]).find((a) => a.id === misc.id)!.note).toBe('');
    expect(Number((d.books.db.prepare('SELECT count(*) AS n FROM account_notes WHERE account_id=?').get(misc.id) as { n: number }).n)).toBe(0);

    // A new account takes its note at once.
    const made = await d.call(EDITOR_C, 'POST', '/api/books/accounts', { account: { name: '合成の備品費', sub: '', kind: 'expense', group: '支出', money: false, label: '', taxClass: '対象外', active: true }, note: '10 万円未満の机・棚など。' });
    expect(made.status).toBe(201);
    expect(made.json.account.note).toBe('10 万円未満の机・棚など。');
  });

  it('is kept by the backup and written in the spreadsheet’s 科目 tab', async () => {
    const d = await demoApp();
    expect(BOOKS_BACKUP_TABLES).toContain('account_notes');
    const tables = (d.books.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map((t) => t.name);
    expect(tables).toContain('account_notes');
    const tab = sheetTabs(d.books, booksOf(d.books, () => '管理担当'), '', YEAR, NOW).find((t) => t.title === '科目')!;
    const head = tab.rows[0]!;
    expect(head.at(-1)).toBe('説明');
    const office = tab.rows.find((r) => r[1] === '事務用品費')!;
    expect(String(office[head.length - 1])).toContain('広告宣伝費');
  });
});

describe('口座番号', () => {
  const update = (d: Demo, a: AccountView, extra: Record<string, unknown>, who = EDITOR_C) =>
    d.call(who, 'PUT', `/api/books/accounts/${a.id}`, {
      expectedVersion: a.version,
      account: { name: a.name, sub: a.sub, kind: a.kind, group: a.group, money: a.money, label: a.label, taxClass: a.taxClass, active: a.active },
      ...extra,
    });
  const find = (json: { accounts: unknown }, id: string) => (json.accounts as AccountView[]).find((a) => a.id === id)!;

  it('is written by 会計の確定 on a money account: digits read as half-width, refused otherwise, empty clears it, absent keeps it', async () => {
    const d = await demoApp();
    const bank = (await d.accounts()).find((a) => a.name === '普通預金')!;
    expect(bank.accountNumber).toBe('');
    // Only 会計の確定 writes.
    expect((await update(d, bank, { accountNumber: '1234567' }, VIEWER_B)).status).toBe(403);
    // Letters, or too long: refused on the field, and the account is not changed either.
    const letters = await update(d, bank, { accountNumber: '12a4567' });
    expect(letters.status).toBe(422);
    expect(letters.json.details?.field).toBe('accountNumber');
    expect((await update(d, bank, { accountNumber: '1'.repeat(BOOKS_LIMITS.accountNumber + 1) })).status).toBe(422);
    expect((await update(d, bank, { accountNumber: '12--34' })).status).toBe(422);
    expect((await d.accounts()).find((a) => a.id === bank.id)!.version).toBe(bank.version);

    // Full-width digits, spaces and a full-width hyphen (ゆうちょ's 記号と番号): read as half-width.
    const saved = await update(d, bank, { accountNumber: ' １２３４５－１２３ ４５６７ ' });
    expect(saved.status).toBe(200);
    const after = find(saved.json, bank.id);
    expect(after.accountNumber).toBe('12345-1234567');
    // Read by those who read the books.
    expect((await d.accounts(VIEWER_B)).find((a) => a.id === bank.id)!.accountNumber).toBe('12345-1234567');
    // Saved again without a number (an older screen): it stays.
    const kept = await update(d, after, { account: { name: after.name, sub: after.sub, kind: after.kind, group: after.group, money: true, label: '合成の口座', taxClass: after.taxClass, active: true } });
    expect(kept.status).toBe(200);
    const relabelled = find(kept.json, bank.id);
    expect(relabelled).toMatchObject({ title: '合成の口座', accountNumber: '12345-1234567' });
    // Empty clears it (the row goes).
    const cleared = await update(d, relabelled, { accountNumber: '' });
    expect(find(cleared.json, bank.id).accountNumber).toBe('');
    expect(Number((d.books.db.prepare('SELECT count(*) AS n FROM account_numbers WHERE account_id=?').get(bank.id) as { n: number }).n)).toBe(0);
  });

  it('is shown for a money account only, a new one takes it at once, and the backup keeps it', async () => {
    const d = await demoApp();
    // A number sent with an account that is not a money account is not shown.
    const misc = (await d.accounts()).find((a) => a.name === '雑費')!;
    const odd = await update(d, misc, { accountNumber: '7654321' });
    expect(odd.status).toBe(200);
    expect(find(odd.json, misc.id).accountNumber).toBe('');

    const made = await d.call(EDITOR_C, 'POST', '/api/books/accounts', {
      account: { name: '普通預金', sub: '合成銀行 本店', kind: 'asset', group: '現金・預金', money: true, label: '', taxClass: '対象外', active: true },
      accountNumber: '7654321',
    });
    expect(made.status).toBe(201);
    expect(made.json.account.accountNumber).toBe('7654321');

    expect(BOOKS_BACKUP_TABLES).toContain('account_numbers');
    const tables = (d.books.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map((t) => t.name);
    expect(tables).toContain('account_numbers');
  });
});
