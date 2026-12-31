import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { budgetStatus, categoryTotals, LedgerStore, periodMoney, surplus, yearMoney } from '../../src/server/books/ledger/index.js';
import { monthChecks } from '../../src/server/books/month-close/checks.js';
import { StatementsStore } from '../../src/server/books/statements/store.js';
import type { BooksStore } from '../../src/server/books/store.js';
import { planLedgerExport, recordLedgerExport } from '../../src/server/books/yayoi-ledger/index.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp, SESSION_COOKIE } from '../../src/server/http/app.js';
import { openDemoBooks } from '../../src/server/payments/demo.js';
import { monthRange, nextMonth, type CloseCheck } from '../../src/shared/books-month-close.js';
import { seedState, T0, TEST_HOST, TEST_PORT } from '../helpers.js';

// 月の締め (第 3 弾 R8, 担当 D): /api/books/ledger/month-close on the demo's books after the switch (版 '2'), today
// 2026-10-01 (T0). The order of the checks (the switch 404, the permission 403, the version 409); the months close in
// order from the book's first (its 期首 2026-01-01), only once over; what is left (a claim waiting, a statement line, a
// cash count, 弥生 not written) does not stop a close and is kept in its record; a close moves the 締めの日; 解除 puts it
// back where the close found it; the sheet's figures are ledger/read.ts's, before the close too. Synthetic names and amounts only; the demo's personas
// (u-editor-c: 会計の確定, u-viewer-b: 会計を見る, u-editor-a: a member without either).

vi.setConfig({ testTimeout: 60_000 });

const ORIGIN = `http://${TEST_HOST}`;
const EDITOR = 'u-editor-c';
const VIEWER = 'u-viewer-b';
const MEMBER = 'u-editor-a';
const BASE = '/api/books/ledger/month-close';

let dir: string;
let app: FastifyInstance | null = null;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-books-d-'));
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

async function demoApp(opts: { version?: '1' | '2'; on?: string[] } = {}) {
  const version = opts.version ?? '2';
  const seed = await seedState();
  const demo = openDemoBooks(path.join(dir, `demo${version}`), seed.users, T0, version === '2' ? { bookVersion: '2' } : {})!;
  expect(demo).not.toBeNull();
  const books = demo.ledger;
  // The demo's own statement (statements/demo.ts, 口座 A-3) is taken back: the checks start from no statement line.
  const seeded = new StatementsStore(books);
  for (const i of seeded.imports()) seeded.removeImport(i.id, 'test', T0);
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
  const switchOn = async (key: string, enabled = true) => {
    const features = await call(EDITOR, 'GET', '/api/books/features');
    expect((await call(EDITOR, 'PUT', '/api/books/features', { expectedVersion: features.json.version, key, enabled })).status).toBe(200);
  };
  for (const key of opts.on ?? ['month-close']) await switchOn(key);
  const ledger = LedgerStore.of(books);
  const view = async (persona = VIEWER, month?: string) => {
    const res = await call(persona, 'GET', month ? `${BASE}?month=${month}` : BASE);
    expect(res.status).toBe(200);
    return res.json;
  };
  /**
   * The close of the next month alone (the first of the choices; K3 2026-12-20): the screen offers the month before
   * today's on the first close, so the tests that go month by month choose it, as a person does with the select.
   */
  const viewNext = async (persona = VIEWER) => {
    const v = await view(persona);
    return v.target.month === v.choices[0].month ? v : view(persona, v.choices[0].month);
  };
  const check = (v: { target: { checks: CloseCheck[] } }, key: string): CloseCheck => v.target.checks.find((c) => c.key === key)!;
  /** Closes the next month alone (as the screen sends it once that month is chosen). */
  const closeNext = async (persona = EDITOR) => {
    const v = await viewNext();
    return call(persona, 'POST', BASE, { month: v.target.month, expected: v.closedThrough });
  };
  /** 弥生会計連携's export up to a day (the journals of 2026 not in 弥生 yet): 弥生 then has the months up to it. */
  const yayoiUpTo = (to: string) => {
    const plan = planLedgerExport(books, { fiscalYear: 2026, to });
    recordLedgerExport(books, { fiscalYear: 2026, to, planHash: plan.hash }, EDITOR, T0, { rows: 10_000 });
  };
  return { books, ledger, call, switchOn, view, viewNext, check, closeNext, yayoiUpTo };
}

describe('the order of the checks', () => {
  it('answers 404 while the part is off, 403 without the permission, 409 before the switch', async () => {
    const off = await demoApp({ on: [] });
    expect((await off.call(VIEWER, 'GET', BASE)).status).toBe(404);
    expect((await off.call(EDITOR, 'POST', BASE, { month: '2026-01', expected: null })).status).toBe(404);
    expect((await off.call(VIEWER, 'GET', `${BASE}/sheet?month=2026-01`)).status).toBe(404);
    expect((await off.call(VIEWER, 'GET', '/api/books/me')).json.features).toMatchObject({ 'month-close': false });
    await off.switchOn('month-close');
    expect((await off.call(MEMBER, 'GET', BASE)).status).toBe(403);
    expect((await off.call(VIEWER, 'POST', BASE, { month: '2026-01', expected: null })).status).toBe(403);
    expect((await off.call(VIEWER, 'POST', `${BASE}/reopen`, { month: '2026-01', expected: null, reason: 'x' })).status).toBe(403);
    expect((await off.call(VIEWER, 'GET', BASE)).status).toBe(200);
    expect(off.ledger.closedThrough()).toBeNull();
    await app!.close();
    app = null;

    const before = await demoApp({ version: '1' });
    const read = await before.call(VIEWER, 'GET', BASE);
    expect(read.status).toBe(409);
    expect(read.json.message).toContain('まだ単式に切り替わっていません');
    expect((await before.call(EDITOR, 'POST', BASE, { month: '2026-01', expected: null })).status).toBe(409);
  });
});

describe('closing month by month', () => {
  it('starts at the book’s first month, closes in order, and keeps the record of the 締めの日', async () => {
    const d = await demoApp();
    // Nothing closed yet (K3): the screen offers January (the book's first month) up to September (the month before
    // today's), and January alone when it is chosen.
    const offered = await d.view();
    expect(offered.target).toMatchObject({ month: '2026-09', firstMonth: '2026-01', rangeLabel: '2026年1月〜9月', rangeShortLabel: '1月〜9月', months: 9, from: '2026-01-01', to: '2026-09-30', first: true });
    expect(offered.defaultMonth).toBe('2026-09');
    expect(offered.choices.map((c: { month: string }) => c.month)).toEqual(['2026-01', '2026-02', '2026-03', '2026-04', '2026-05', '2026-06', '2026-07', '2026-08', '2026-09']);
    expect(offered.choices[0]).toEqual({ month: '2026-01', label: '2026年1月' });
    const v = await d.viewNext();
    // The demo's 期首 is 2026-01-01: the first close is January, with the book's own checks.
    expect(v.target).toMatchObject({ month: '2026-01', label: '2026年1月', shortLabel: '1月', firstMonth: '2026-01', rangeLabel: '2026年1月', rangeShortLabel: '1月', months: 1, from: '2026-01-01', to: '2026-01-31', ended: true, first: true });
    expect(v.target.checks.map((c: { key: string; state: string }) => [c.key, c.state])).toEqual([
      ['statements', 'off'],
      ['filebox', 'off'],
      ['claims', 'ok'],
      ['balances', 'unknown'],
      ['cash', 'off'],
      ['yayoi', 'ok'],
    ]);
    expect(v.last).toBeNull();
    expect(v.canEdit).toBe(false);
    expect((await d.view(EDITOR)).canEdit).toBe(true);

    // With the 締めの日 the person saw.
    expect((await d.call(EDITOR, 'POST', BASE, { month: '2026-01', expected: '2025-12-31' })).status).toBe(409);
    const closed = await d.call(EDITOR, 'POST', BASE, { month: '2026-01', expected: null });
    expect(closed.status).toBe(200);
    expect(d.ledger.closedThrough()).toBe('2026-01-31');
    // The next close starts at February and offers it first (the month after the last close).
    expect(closed.json.target).toMatchObject({ month: '2026-02', firstMonth: '2026-02', first: false });
    expect(closed.json.defaultMonth).toBe('2026-02');
    expect(closed.json.choices.map((c: { month: string }) => c.month)).toEqual(['2026-02', '2026-03', '2026-04', '2026-05', '2026-06', '2026-07', '2026-08', '2026-09']);
    expect(closed.json.last).toMatchObject({ month: '2026-01', label: '2026年1月', firstMonth: '2026-01', rangeLabel: '2026年1月', reopensTo: null, closedByName: expect.any(String) });
    // A month closed already is not closed again (from a screen with the 締めの日 of now).
    const again = await d.call(EDITOR, 'POST', BASE, { month: '2026-01', expected: '2026-01-31' });
    expect(again.status).toBe(409);
    expect(again.json.message).toContain('2026年1月はもう締めています。締められるのは2026年2月からです');
    expect(closed.json.sheetMonths.filter((m: { closed: boolean }) => m.closed)).toEqual([{ month: '2026-01', label: '2026年1月', closed: true }]);
    expect(closed.json.closedMonths).toEqual([{ month: '2026-01', label: '2026年1月' }]);
    // The same record as a 締めの日 set in 設定 › 期首と締め, with the month and what the app could not check.
    const rev = d.ledger.revisions('closed', 'ledger')[0]!;
    expect(rev).toMatchObject({ actorId: EDITOR, action: 'closed', before: { closedThrough: null }, after: { closedThrough: '2026-01-31' } });
    expect(rev.reason).toBe('2026年1月の締め（やること・月の締め）。手で確認の項目：口座ごとに残高が一致');
    const openings = await d.call(VIEWER, 'GET', '/api/books/ledger/openings');
    expect(openings.json.closedThrough).toBe('2026-01-31');
    expect(openings.json.closedHistory[0].text).toBe('2026-01-31 まで締めました');
    // The same click again (the screen was not reloaded): the 締めの日 moved since.
    expect((await d.call(EDITOR, 'POST', BASE, { month: '2026-01', expected: null })).status).toBe(409);
    // A write on a closed day is refused, as with the 締めの日 set by hand.
    const tx = await d.call(EDITOR, 'POST', '/api/books/ledger/tx', {
      clientToken: 'month-close-test-0001',
      tx: { kind: 'expense', date: '2026-01-20', accrualDate: '2026-01-20', amountYen: 100, accountId: idOf(d.books, '現金'), toAccountId: null, categoryId: idOf(d.books, '消耗品費'), toCategoryId: null, counterparty: '合成', memo: '', department: '' },
    });
    expect(tx.status).toBe(409);
  });

  it('closes a month with something left and keeps what was left in the record, and stops at a month not over yet', async () => {
    const d = await demoApp();
    d.yayoiUpTo('2026-08-31');
    for (const m of ['2026-01', '2026-02', '2026-03', '2026-04', '2026-05', '2026-06', '2026-07']) {
      const res = await d.closeNext();
      expect(res.status, m).toBe(200);
    }
    // August: the demo's claim of 08-20 waits for its check. It is shown, and the month closes all the same.
    let v = await d.viewNext();
    expect(v.target.month).toBe('2026-08');
    expect(d.check(v, 'claims')).toMatchObject({ state: 'open', left: '1 件' });
    expect(d.check(v, 'claims').text).toContain('確認待ちが 1 件');
    expect((await d.closeNext()).status).toBe(200);
    expect(d.ledger.closedThrough()).toBe('2026-08-31');
    expect(d.ledger.revisions('closed', 'ledger')[0]!.reason).toBe('2026年8月の締め（やること・月の締め）。残ったまま締めた項目：確認待ちの立替 1 件。手で確認の項目：口座ごとに残高が一致');
    expect((await d.view()).last.reason).toContain('残ったまま締めた項目：確認待ちの立替 1 件');
    // What the screen says before the close: the claim (paid on a closed day) cannot be approved until it is taken back.
    const claims = await d.call(EDITOR, 'GET', '/api/books/claims');
    const claim = claims.json.submitted[0];
    const approve = () => d.call(EDITOR, 'POST', `/api/books/claims/${claim.id}/approve`, { expectedVersion: claim.version, accountId: idOf(d.books, '事務用品費') });
    expect((await approve()).status).toBe(409);
    expect((await d.call(EDITOR, 'POST', `${BASE}/reopen`, { month: '2026-08', expected: '2026-08-31' })).status).toBe(200);
    expect((await approve()).status).toBe(200);
    expect((await d.closeNext()).status).toBe(200);
    // September: the receivable's money of 09-20 is not in 弥生 yet (手で確認).
    v = await d.viewNext();
    expect(d.check(v, 'yayoi')).toMatchObject({ state: 'unknown' });
    expect((await d.closeNext()).status).toBe(200);
    // October is not over (today 2026-10-01 is in it).
    v = await d.viewNext();
    expect(v.target).toMatchObject({ month: '2026-10', ended: false, closableFrom: '2026-11-01' });
    const early = await d.closeNext();
    expect(early.status).toBe(422);
    expect(early.json.message).toContain('2026年10月はまだ終わっていません');
    expect(d.ledger.closedThrough()).toBe('2026-09-30');
    // The sheets: today's month back to the book's first, newest first, the closed ones marked.
    expect(v.sheetMonths.map((m: { month: string; closed: boolean }) => [m.month, m.closed])).toEqual([['2026-10', false], ...['2026-09', '2026-08', '2026-07', '2026-06', '2026-05', '2026-04', '2026-03', '2026-02', '2026-01'].map((m) => [m, true])]);
  });

  it('takes the last close back to where it found the 締めの日, with a reason or without one', async () => {
    const d = await demoApp();
    expect((await d.closeNext()).status).toBe(200);
    expect((await d.closeNext()).status).toBe(200);
    const v = await d.viewNext();
    expect(v.last.month).toBe('2026-02');
    // Longer than what is kept: said, not cut.
    expect((await d.call(EDITOR, 'POST', `${BASE}/reopen`, { month: '2026-02', expected: v.closedThrough, reason: 'あ'.repeat(1901) })).status).toBe(422);
    expect((await d.call(EDITOR, 'POST', `${BASE}/reopen`, { month: '2026-01', expected: v.closedThrough, reason: '合成の理由' })).status).toBe(409);
    const back = await d.call(EDITOR, 'POST', `${BASE}/reopen`, { month: '2026-02', expected: v.closedThrough, reason: '合成の理由' });
    expect(back.status).toBe(200);
    expect(d.ledger.closedThrough()).toBe('2026-01-31');
    expect(back.json.target.month).toBe('2026-02');
    expect(back.json.last.month).toBe('2026-01');
    expect(d.ledger.revisions('closed', 'ledger')[0]).toMatchObject({ action: 'closed', reason: '2026年2月の締めを解除（合成の理由）', before: { closedThrough: '2026-02-28' }, after: { closedThrough: '2026-01-31' } });
    // The first close taken back: nothing closed, as before it (not the year before closed instead).
    const first = await d.call(EDITOR, 'POST', `${BASE}/reopen`, { month: '2026-01', expected: '2026-01-31', reason: '  ' });
    expect(first.status).toBe(200);
    expect(d.ledger.revisions('closed', 'ledger')[0]!.reason).toBe('2026年1月の締めを解除');
    expect(d.ledger.closedThrough()).toBeNull();
    expect(first.json.last).toBeNull();
    // Nothing closed again: the first close's offer (January up to the month before today's).
    expect(first.json.target).toMatchObject({ month: '2026-09', firstMonth: '2026-01', first: true });
  });

  it('starts from a 締めの日 set by hand, and takes back only a close to a month’s end', async () => {
    const d = await demoApp();
    // 設定 › 期首と締め, a day inside a month: the next close is that month.
    expect((await d.call(EDITOR, 'PUT', '/api/books/ledger/closed-through', { closedThrough: '2026-03-15', expected: null, reason: '合成の理由' })).status).toBe(200);
    const v = await d.viewNext();
    expect(v.target).toMatchObject({ month: '2026-03', first: false });
    expect(v.last).toBeNull();
    expect(v.sheetMonths.filter((m: { closed: boolean }) => m.closed).map((m: { month: string }) => m.month)).toEqual(['2026-02', '2026-01']);
    expect((await d.call(EDITOR, 'POST', `${BASE}/reopen`, { month: '2026-02', expected: '2026-03-15', reason: '合成の理由' })).status).toBe(409);
    expect((await d.closeNext()).status).toBe(200);
    expect(d.ledger.closedThrough()).toBe('2026-03-31');
    // Taken back: to 03-15, as the close found it.
    expect((await d.call(EDITOR, 'POST', `${BASE}/reopen`, { month: '2026-03', expected: '2026-03-31', reason: '合成の理由' })).status).toBe(200);
    expect(d.ledger.closedThrough()).toBe('2026-03-15');
    // A 締めの日 set later than the month (by hand) and moved back to its end: taken back to before that month, not further.
    expect((await d.call(EDITOR, 'PUT', '/api/books/ledger/closed-through', { closedThrough: '2026-05-31', expected: '2026-03-15', reason: '合成の理由' })).status).toBe(200);
    expect((await d.call(EDITOR, 'PUT', '/api/books/ledger/closed-through', { closedThrough: '2026-04-30', expected: '2026-05-31', reason: '合成の理由' })).status).toBe(200);
    expect((await d.call(EDITOR, 'POST', `${BASE}/reopen`, { month: '2026-04', expected: '2026-04-30', reason: '合成の理由' })).status).toBe(200);
    expect(d.ledger.closedThrough()).toBe('2026-03-15');
  });
});

describe('the checks of the parts', () => {
  it('明細: lines up to the month’s end left 未処理, per account, are kept in the record of the close', async () => {
    const d = await demoApp({ on: ['month-close', 'statements'] });
    const bank = idOf(d.books, '普通預金');
    let v = await d.viewNext();
    expect(d.check(v, 'statements')).toMatchObject({ state: 'unknown' });
    expect(d.check(v, 'statements').text).toContain('明細をまだ 1 行も取り込んでいません');
    const rows = [
      { line: 2, date: '2026/01/20', description: 'ﾌﾘｺﾐ ｺﾞｳｾｲ', deposit: '1,000', withdrawal: '', balance: '801,000' },
      { line: 3, date: '2026/02/05', description: 'ｺﾞｳｾｲ ﾃｽｳﾘｮｳ', deposit: '', withdrawal: '220', balance: '800,780' },
    ];
    const preview = await d.call(EDITOR, 'POST', '/api/books/ledger/statements/import', { accountId: bank, dryRun: true, rows });
    expect((await d.call(EDITOR, 'POST', '/api/books/ledger/statements/import', { accountId: bank, dryRun: false, rows, planToken: preview.json.planToken })).status).toBe(200);
    v = await d.viewNext();
    const s = d.check(v, 'statements');
    expect(s.state).toBe('open');
    expect(s.parts).toContainEqual({ name: '普通預金', state: 'open', text: '未処理 1 件（1/31 までの日付）' });
    expect((await d.closeNext()).status).toBe(200);
    expect(d.ledger.revisions('closed', 'ledger')[0]!.reason).toContain('残ったまま締めた項目：未処理の明細（口座ごと） 普通預金 1 件');
    expect((await d.call(EDITOR, 'POST', `${BASE}/reopen`, { month: '2026-01', expected: '2026-01-31' })).status).toBe(200);
    // Set aside (対象外): January is done; February's line waits for February.
    const lines = (await d.call(VIEWER, 'GET', `/api/books/ledger/statements/lines?accountId=${bank}`)).json.lines;
    const jan = lines.find((l: { date: string }) => l.date === '2026-01-20');
    expect((await d.call(EDITOR, 'POST', '/api/books/ledger/statements/exclude', { lines: [{ id: jan.id, expectedVersion: jan.version }], note: '合成' })).status).toBe(200);
    v = await d.viewNext();
    expect(d.check(v, 'statements').parts).toContainEqual({ name: '普通預金', state: 'ok', text: '未処理 0 件（明細は 2026-02-05 まで）' });
    expect((await d.closeNext()).status).toBe(200);
    v = await d.viewNext();
    expect(d.check(v, 'statements').parts).toContainEqual({ name: '普通預金', state: 'open', text: '未処理 1 件（2/28 までの日付）' });
  });

  it('実査: a count of each cash account since the month began; the sheet shows it', async () => {
    const d = await demoApp({ on: ['month-close', 'cash'] });
    const cash = idOf(d.books, '現金');
    let v = await d.viewNext();
    expect(d.check(v, 'cash')).toMatchObject({ state: 'open', parts: [{ name: '現金', state: 'open', text: 'まだ数えていません（1/31 までの出し入れ 0 件）' }] });
    expect((await d.closeNext()).status).toBe(200);
    expect(d.ledger.revisions('closed', 'ledger')[0]!.reason).toContain('残ったまま締めた項目：現金の実査 なし（現金）');
    expect((await d.call(EDITOR, 'POST', `${BASE}/reopen`, { month: '2026-01', expected: '2026-01-31' })).status).toBe(200);
    const book = 20_000 + 50_000 - 3_300;
    const counted = await d.call(EDITOR, 'POST', '/api/books/ledger/cash/counts', { clientToken: 'month-close-count-0001', count: { accountId: cash, countedOn: '2026-09-30', countedYen: book - 100, denominations: null, witnessId: null, reason: '合成の差の理由' } });
    expect(counted.status).toBe(201);
    v = await d.viewNext();
    expect(d.check(v, 'cash')).toMatchObject({ state: 'ok', parts: [{ name: '現金', state: 'ok', text: '最後に数えた日 2026-09-30（現金が帳簿より 100円 少ない）' }] });
    expect((await d.closeNext()).status).toBe(200);
    const sheet = await d.call(VIEWER, 'GET', `${BASE}/sheet?month=2026-01`);
    expect(sheet.json.cash).toEqual([
      { accountId: cash, title: '現金', countedOn: '2026-09-30', countedYen: book - 100, bookYen: book, differenceYen: -100, reason: '合成の差の理由', countedByName: expect.any(String), witnessName: '', afterMonth: true },
    ]);
  });

  it('証憑: the open ones dated up to the month’s end (else the day put in)', async () => {
    const d = await demoApp({ on: ['month-close', 'filebox'] });
    d.yayoiUpTo('2026-07-31');
    for (let i = 0; i < 7; i += 1) expect((await d.closeNext()).status).toBe(200);
    const v = await d.viewNext();
    expect(v.target.month).toBe('2026-08');
    // The demo's open receipts are of 08-03 and 09-12, and one without a day put in on 2026-10-01 (T0).
    expect(d.check(v, 'filebox')).toMatchObject({ state: 'open' });
    expect(d.check(v, 'filebox').text).toContain('日付が 8/31 までの未処理の証憑が 1 件あります（それより後の日付の 2 件は次の月で）');
  });

  it('弥生: what is not written to 弥生 up to the month’s end is 手で確認 and does not stop it (the chair, 2026-12-12)', async () => {
    const d = await demoApp();
    let v = await d.viewNext();
    // January: nothing of the demo is dated in it.
    expect(d.check(v, 'yayoi')).toMatchObject({ state: 'ok' });
    expect((await d.closeNext()).status).toBe(200);
    // June: the 55,000 of 06-10 is not in 弥生.
    for (let i = 0; i < 4; i += 1) expect((await d.closeNext()).status).toBe(200);
    v = await d.viewNext();
    expect(v.target.month).toBe('2026-06');
    expect(d.check(v, 'yayoi')).toMatchObject({ state: 'unknown', text: '6/30 までの分で、弥生へ書き出していない仕訳 1 本があります。弥生会計連携で書き出してから締めると、弥生とそろいます。' });
    // It closes, and the record names what was left to check by hand (the label without its 「 0」).
    expect((await d.closeNext()).status).toBe(200);
    const rev = d.ledger.revisions('closed', 'ledger')[0]!;
    expect(rev.reason).toBe('2026年6月の締め（やること・月の締め）。手で確認の項目：口座ごとに残高が一致・弥生への未反映（並走中）');
    // July: June's piece (closed without writing it to 弥生) and July's two are left; written to 弥生, it is done again.
    v = await d.viewNext();
    expect(v.target.month).toBe('2026-07');
    expect(d.check(v, 'yayoi')).toMatchObject({ state: 'unknown' });
    expect(d.check(v, 'yayoi').text).toContain('弥生へ書き出していない仕訳 3 本');
    d.yayoiUpTo('2026-07-31');
    v = await d.viewNext();
    expect(d.check(v, 'yayoi')).toMatchObject({ state: 'ok' });
    expect((await d.closeNext()).status).toBe(200);
  });

  it('counts the statement lines with 担当 A’s lineStatuses as soon as statements/state.ts is there (A-2a)', () => {
    // The stand-in (month-close/statement-states.ts) keeps A-1's rule; once A-2a brings statements/state.ts, checks.ts
    // must import lineStatuses from there and the stand-in goes, or the count stays on A-1's rule (a line another
    // account ties would not be 未処理).
    const file = (rel: string) => fileURLToPath(new URL(rel, import.meta.url));
    const checks = readFileSync(file('../../src/server/books/month-close/checks.ts'), 'utf8');
    if (existsSync(file('../../src/server/books/statements/state.ts'))) {
      expect(checks, 'checks.ts: import { lineStatuses } from ../statements/state.js').toMatch(/^import \{ lineStatuses \} from '\.\.\/statements\/state\.js';\r?$/m);
      expect(existsSync(file('../../src/server/books/month-close/statement-states.ts')), 'delete month-close/statement-states.ts').toBe(false);
    } else {
      expect(checks).toMatch(/^import \{ lineStatuses \} from '\.\/statement-states\.js';\r?$/m);
    }
  });

  it('a part’s own check replaces the default one (残高の一致 from 残高照合)', async () => {
    const d = await demoApp();
    const deps = { store: d.books, ledger: d.ledger, today: '2026-10-01', featureOn: () => false, own: (key: string) => (key === 'balances' ? () => ({ state: 'ok' as const, text: '合成：一致', parts: [{ name: '普通預金', state: 'ok' as const, text: '一致' }] }) : undefined) };
    const checks = monthChecks(deps, monthRange('2026-01'));
    expect(checks.find((c) => c.key === 'balances')).toMatchObject({ state: 'ok', text: '合成：一致', label: '口座ごとに残高が一致', section: 'reports' });
    // A part that answers null leaves the default.
    const none = monthChecks({ ...deps, own: () => () => null }, monthRange('2026-01'));
    expect(none.find((c) => c.key === 'balances')).toMatchObject({ state: 'unknown' });
  });
});

describe('the sheet of a month', () => {
  it('is said to be before the close until then, and its figures are ledger/read.ts’s', async () => {
    const d = await demoApp();
    // Before the close: the figures of now, marked so, with nobody who closed it.
    const before = (await d.call(VIEWER, 'GET', `${BASE}/sheet?month=2026-07`)).json;
    expect(before).toMatchObject({ month: '2026-07', provisional: true, ended: true, closedThrough: null, closedByName: null, incomeYen: 30_000, expenseYen: 0 });
    expect((await d.call(VIEWER, 'GET', `${BASE}/sheet?month=2026-10`)).json).toMatchObject({ month: '2026-10', provisional: true, ended: false });
    d.yayoiUpTo('2026-07-31');
    for (let i = 0; i < 7; i += 1) expect((await d.closeNext()).status).toBe(200);
    const res = await d.call(VIEWER, 'GET', `${BASE}/sheet?month=2026-07`);
    expect(res.status).toBe(200);
    const s = res.json;
    expect(s).toMatchObject({ month: '2026-07', label: '2026年7月', from: '2026-07-01', to: '2026-07-31', fiscalYear: 2026, closedThrough: '2026-07-31', provisional: false, ended: true, cash: null });
    expect(s.closedByName).toEqual(expect.any(String));
    expect(s.reason).toContain('2026年7月の締め');
    // July: 30,000 in (寄付) and 50,000 from the bank to the cash; June's 55,000 out before it.
    const row = (name: string) => s.money.find((r: { title: string }) => r.title === name);
    expect(row('普通預金')).toMatchObject({ openingYen: 745_000, inYen: 30_000, outYen: 50_000, closingYen: 725_000 });
    expect(row('現金')).toMatchObject({ openingYen: 20_000, inYen: 50_000, outYen: 0, closingYen: 70_000 });
    expect(s).toMatchObject({ incomeYen: 30_000, expenseYen: 0, categories: [{ title: '学内寄付金', kind: 'income', actualYen: 30_000 }] });
    // The budget left at July's end: 広告宣伝費 200,000 − 55,000 (June), not the year's figures up to today.
    expect(s.budget.find((b: { accountName: string }) => b.accountName === '広告宣伝費')).toEqual({ accountName: '広告宣伝費', kind: 'expense', budgetYen: 200_000, actualYen: 55_000, remainingYen: 145_000 });
    expect(s.budget.find((b: { accountName: string }) => b.accountName === '消耗品費')).toMatchObject({ actualYen: 0, remainingYen: 100_000 });
    expect(budgetStatus(d.ledger, 2026).find((b) => b.accountName === '消耗品費')!.actualYen).toBeGreaterThan(0);
    expect((await d.call(VIEWER, 'GET', `${BASE}/sheet?month=2026-13`)).status).toBe(400);
  });

  it('the months add up to the year (read.ts: periodMoney, categoryTotals with a range)', async () => {
    const d = await demoApp();
    const { ledger } = d;
    const months = Array.from({ length: 12 }, (_, i) => nextMonth('2026-01', i));
    const ins = new Map<string, number>();
    const outs = new Map<string, number>();
    let income = 0;
    let expense = 0;
    for (const m of months) {
      const { from, to } = monthRange(m);
      for (const r of periodMoney(ledger, from, to)) {
        expect(r.openingYen + r.inYen - r.outYen, `${m} ${r.title}`).toBe(r.closingYen);
        ins.set(r.accountId, (ins.get(r.accountId) ?? 0) + r.inYen);
        outs.set(r.accountId, (outs.get(r.accountId) ?? 0) + r.outYen);
      }
      const s = surplus(ledger, 2026, { from, through: to });
      income += s.incomeYen;
      expense += s.expenseYen;
    }
    for (const r of yearMoney(ledger, 2026)) {
      expect(ins.get(r.accountId) ?? 0).toBe(r.inYen);
      expect(outs.get(r.accountId) ?? 0).toBe(r.outYen);
    }
    expect({ income, expense }).toEqual({ income: surplus(ledger, 2026).incomeYen, expense: surplus(ledger, 2026).expenseYen });
    // A range keeps the year's rule: the 付け替え of 08-20 moves 1,100 from 消耗品費 to 事務用品費 in August only.
    const aug = categoryTotals(ledger, 2026, { from: '2026-08-01', through: '2026-08-31' });
    expect(aug.find((c) => c.title === '事務用品費')?.actualYen).toBe(1_100);
    expect(categoryTotals(ledger, 2026, { from: '2026-09-01', through: '2026-09-30' }).find((c) => c.title === '事務用品費')).toBeUndefined();
  });
});
