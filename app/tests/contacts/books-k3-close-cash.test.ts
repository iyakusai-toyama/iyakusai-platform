import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { heldBalances, LedgerStore, moneyBalance } from '../../src/server/books/ledger/index.js';
import { StatementsStore } from '../../src/server/books/statements/store.js';
import type { BooksStore } from '../../src/server/books/store.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp, SESSION_COOKIE } from '../../src/server/http/app.js';
import { openDemoBooks } from '../../src/server/payments/demo.js';
import type { CloseCheck } from '../../src/shared/books-month-close.js';
import { seedState, T0, TEST_HOST, TEST_PORT } from '../helpers.js';

// 月次締めと現金の見直し (記帳テストの指摘 K3・N5・N8・N4, 2026-12-20) on the demo's books after the switch (版 '2'),
// today 2026-10-01 (T0):
// - K3: up to which month a close goes (GET ?month=, POST month): the months up to it close at once, the checks are
//   the chosen month's and hold what is left of the months before it, the first close offers the month before
//   today's, the next one the month after the last close; a 解除 opens the months closed at once; 現金の実査 without a
//   count stops the close or (cash settings' closeRule 'manual') is 手で確認, with the last day counted shown.
// - N5: a count's difference put in the book from the count (POST cash/entries with countId), counted again inside
//   the write against the book of that day now.
// - N8: 預かっているお金 (GET cash: held) by 相手先, and which 科目 are 預り金・仮受金 or 仮払金.
// Synthetic names and amounts only; the demo's personas (u-editor-c: 会計の確定, u-viewer-b: 会計を見る).

vi.setConfig({ testTimeout: 60_000 });

const ORIGIN = `http://${TEST_HOST}`;
const EDITOR = 'u-editor-c';
const VIEWER = 'u-viewer-b';
const TODAY = '2026-10-01';
const BASE = '/api/books/ledger/month-close';

let dir: string;
let app: FastifyInstance | null = null;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-books-k3-'));
});
afterEach(async () => {
  await app?.close();
  app = null;
  rmSync(dir, { recursive: true, force: true });
});

const idOf = (books: BooksStore, name: string, sub = '') => {
  const a = books.accounts().find((x) => x.name === name && x.sub === sub);
  if (!a) throw new Error(`no account ${name}`);
  return a.id;
};

let tokens = 0;
const newToken = () => `k3-test-token-${String(++tokens).padStart(6, '0')}`;

async function demoApp(on: string[] = ['month-close']) {
  const seed = await seedState();
  const demo = openDemoBooks(path.join(dir, 'demo2'), seed.users, T0, { bookVersion: '2' })!;
  expect(demo).not.toBeNull();
  const books = demo.ledger;
  // The demo's own statement is taken back: the checks start from no statement line.
  const seeded = new StatementsStore(books);
  for (const i of seeded.imports(50)) seeded.removeImport(i.id, 'test', T0);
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
  const switchOn = async (key: string) => {
    const features = await call(EDITOR, 'GET', '/api/books/features');
    expect((await call(EDITOR, 'PUT', '/api/books/features', { expectedVersion: features.json.version, key, enabled: true })).status).toBe(200);
  };
  for (const key of on) await switchOn(key);
  const ledger = LedgerStore.of(books);
  const view = async (month?: string, persona = VIEWER) => {
    const res = await call(persona, 'GET', month ? `${BASE}?month=${month}` : BASE);
    expect(res.status).toBe(200);
    return res.json;
  };
  const check = (v: { target: { checks: CloseCheck[] } }, key: string): CloseCheck => v.target.checks.find((c) => c.key === key)!;
  const cash = idOf(books, '現金');
  const bank = idOf(books, '普通預金');
  const entry = (e: Record<string, unknown>, extra: Record<string, unknown> = {}, clientToken = newToken()) =>
    call(EDITOR, 'POST', '/api/books/ledger/cash/entries', {
      clientToken,
      entry: { kind: 'income', date: TODAY, accountId: cash, toAccountId: null, categoryId: idOf(books, '雑収入'), counterparty: '', memo: '合成の摘要', department: '', witnessId: null, ...e },
      ...extra,
    });
  const count = (countedYen: number, more: Record<string, unknown> = {}) =>
    call(EDITOR, 'POST', '/api/books/ledger/cash/counts', { clientToken: newToken(), count: { accountId: cash, countedOn: TODAY, countedYen, denominations: null, witnessId: null, reason: '合成の差の理由', ...more } });
  const screen = async () => (await call(VIEWER, 'GET', '/api/books/ledger/cash')).json;
  const settings = async (s: Record<string, unknown>, persona = EDITOR) => {
    const now = (await call(EDITOR, 'GET', '/api/books/ledger/cash')).json.settings;
    return call(persona, 'PUT', '/api/books/ledger/cash/settings', { expectedVersion: now.version, settings: { checkYen: now.checkYen, accountIds: [cash], ...s } });
  };
  return { books, ledger, call, view, check, cash, bank, entry, count, screen, settings };
}

describe('K3: up to which month a close goes', () => {
  it('closes January to July at once, names the months in the record, and opens them again at once', async () => {
    const d = await demoApp();
    const v = await d.view('2026-07');
    expect(v.target).toMatchObject({ month: '2026-07', firstMonth: '2026-01', rangeLabel: '2026年1月〜7月', rangeShortLabel: '1月〜7月', months: 7, from: '2026-01-01', to: '2026-07-31', ended: true, ready: true });
    const closed = await d.call(EDITOR, 'POST', BASE, { month: '2026-07', expected: null });
    expect(closed.status).toBe(200);
    expect(d.ledger.closedThrough()).toBe('2026-07-31');
    // June's 55,000 is not in 弥生: 手で確認, named in the record with the months.
    expect(d.ledger.revisions('closed', 'ledger', 1)[0]).toMatchObject({ before: { closedThrough: null }, after: { closedThrough: '2026-07-31' }, reason: '2026年1月〜7月の締め（やること・月の締め）。手で確認の項目：口座ごとに残高が一致・弥生への未反映（並走中）' });
    expect(closed.json.last).toMatchObject({ month: '2026-07', firstMonth: '2026-01', rangeLabel: '2026年1月〜7月', rangeShortLabel: '1月〜7月', reopensTo: null });
    // The next close starts at August and offers it first; the sheets are there for each month.
    expect(closed.json).toMatchObject({ defaultMonth: '2026-08', target: { month: '2026-08', firstMonth: '2026-08', months: 1 } });
    expect(closed.json.choices.map((c: { month: string }) => c.month)).toEqual(['2026-08', '2026-09']);
    expect(closed.json.closedMonths.map((c: { month: string }) => c.month)).toEqual(['2026-07', '2026-06', '2026-05', '2026-04', '2026-03', '2026-02', '2026-01']);
    expect((await d.call(VIEWER, 'GET', `${BASE}/sheet?month=2026-03`)).status).toBe(200);
    // A day inside the months closed is refused, as with one month.
    const tx = await d.call(EDITOR, 'POST', '/api/books/ledger/tx', {
      clientToken: newToken(),
      tx: { kind: 'expense', date: '2026-03-10', accrualDate: '2026-03-10', amountYen: 100, accountId: d.cash, toAccountId: null, categoryId: idOf(d.books, '消耗品費'), toCategoryId: null, counterparty: '合成', memo: '', department: '' },
    });
    expect(tx.status).toBe(409);
    // 解除: the months closed at once open at once (back to nothing closed), with the reason.
    const back = await d.call(EDITOR, 'POST', `${BASE}/reopen`, { month: '2026-07', expected: '2026-07-31', reason: '合成の理由' });
    expect(back.status).toBe(200);
    expect(d.ledger.closedThrough()).toBeNull();
    expect(d.ledger.revisions('closed', 'ledger', 1)[0]).toMatchObject({ reason: '2026年1月〜7月の締めを解除（合成の理由）', after: { closedThrough: null } });
  });

  it('counts what is left of every month up to the one chosen, and refuses the close while it is left', async () => {
    const d = await demoApp(['month-close', 'statements']);
    const bank = d.bank;
    const rows = [
      { line: 2, date: '2026/01/20', description: 'ﾌﾘｺﾐ ｺﾞｳｾｲ', deposit: '1,000', withdrawal: '', balance: '801,000' },
      { line: 3, date: '2026/03/05', description: 'ｺﾞｳｾｲ ﾃｽｳﾘｮｳ', deposit: '', withdrawal: '220', balance: '800,780' },
    ];
    const preview = await d.call(EDITOR, 'POST', '/api/books/ledger/statements/import', { accountId: bank, dryRun: true, rows });
    expect((await d.call(EDITOR, 'POST', '/api/books/ledger/statements/import', { accountId: bank, dryRun: false, rows, planToken: preview.json.planToken })).status).toBe(200);
    // Up to March: both lines (January's and March's) are 未処理.
    let v = await d.view('2026-03');
    expect(d.check(v, 'statements').parts).toContainEqual({ name: '普通預金', state: 'open', text: '未処理 2 件（3/31 までの日付）' });
    expect(v.target.ready).toBe(false);
    const refused = await d.call(EDITOR, 'POST', BASE, { month: '2026-03', expected: null });
    expect(refused.status).toBe(409);
    expect(refused.json.message).toContain('が済んでいないため、2026年1月〜3月は締められません');
    // Up to September: also the claim of 08-20 waiting for its check.
    v = await d.view('2026-09');
    expect(d.check(v, 'claims')).toMatchObject({ state: 'open' });
    expect(d.check(v, 'claims').text).toContain('9/30 までに払った分の確認待ちが 1 件');
    // Up to July: the claim is not in it.
    v = await d.view('2026-07');
    expect(d.check(v, 'claims')).toMatchObject({ state: 'ok' });
    expect(d.ledger.closedThrough()).toBeNull();
  });

  it('answers a month that cannot be chosen with the one offered, and refuses to close a month not over', async () => {
    const d = await demoApp();
    // October (today's), December and the month before the book: not choices.
    for (const m of ['2026-10', '2026-12', '2025-12']) expect((await d.view(m)).target.month, m).toBe('2026-09');
    expect((await d.call(VIEWER, 'GET', `${BASE}?month=2026-13`)).status).toBe(400);
    for (const m of ['2026-10', '2026-12']) {
      const early = await d.call(EDITOR, 'POST', BASE, { month: m, expected: null });
      expect([early.status, early.json.message], m).toEqual([422, expect.stringContaining('はまだ終わっていません')]);
    }
    expect(d.ledger.closedThrough()).toBeNull();
    // Everything over is closed: the next month alone is the choice, and it waits.
    expect((await d.call(EDITOR, 'PUT', '/api/books/ledger/closed-through', { closedThrough: '2026-09-30', expected: null, reason: '合成の理由' })).status).toBe(200);
    const v = await d.view();
    expect(v.choices).toEqual([{ month: '2026-10', label: '2026年10月' }]);
    expect(v.target).toMatchObject({ month: '2026-10', ended: false, ready: false });
  });

  it('starts after a 締めの日 set by hand inside a month, and its 解除 puts that day back', async () => {
    const d = await demoApp();
    expect((await d.call(EDITOR, 'PUT', '/api/books/ledger/closed-through', { closedThrough: '2026-03-15', expected: null, reason: '合成の理由' })).status).toBe(200);
    let v = await d.view();
    // Not the first close: the month after the 締めの日 is offered first.
    expect(v).toMatchObject({ defaultMonth: '2026-03', target: { month: '2026-03', firstMonth: '2026-03', first: false } });
    v = await d.view('2026-05');
    expect(v.target).toMatchObject({ rangeLabel: '2026年3月〜5月', months: 3 });
    expect((await d.call(EDITOR, 'POST', BASE, { month: '2026-05', expected: '2026-03-15' })).status).toBe(200);
    v = await d.view();
    expect(v.last).toMatchObject({ month: '2026-05', firstMonth: '2026-03', rangeLabel: '2026年3月〜5月', reopensTo: '2026-03-15' });
    expect((await d.call(EDITOR, 'POST', `${BASE}/reopen`, { month: '2026-05', expected: '2026-05-31', reason: '合成の理由' })).status).toBe(200);
    expect(d.ledger.closedThrough()).toBe('2026-03-15');
  });
});

describe('K3: 現金の実査 for the close', () => {
  it('shows the last day counted and the movements since; stops the close, or leaves it to 手で確認 by the setting', async () => {
    const d = await demoApp(['month-close', 'cash']);
    let v = await d.view('2026-03');
    expect(d.check(v, 'cash')).toMatchObject({ state: 'open', parts: [{ name: '現金', state: 'open', text: 'まだ数えていません（3/31 までの出し入れ 0 件）' }] });
    expect(d.check(v, 'cash').text).toContain('会計設定 › 記帳・照合ルール › 現金の設定で選べます');
    // Counted in January: March has no count since its first day; the movements after it up to 3/31 are counted.
    expect((await d.count(moneyBalance(d.ledger, d.cash, '2026-01-15'), { countedOn: '2026-01-15', reason: '' })).status).toBe(201);
    v = await d.view('2026-03');
    expect(d.check(v, 'cash').parts).toEqual([{ name: '現金', state: 'open', text: '3/1 以降の実査がありません（最後に数えた日 2026-01-15・その翌日から 3/31 までの出し入れ 0 件）' }]);
    expect(v.target.ready).toBe(false);
    // The setting: only 会計の確定, with the version, one of the two rules.
    expect((await d.settings({ closeRule: 'manual' }, VIEWER)).status).toBe(403);
    const bad = await d.settings({ closeRule: 'sometimes' });
    expect([bad.status, bad.json.details?.field]).toEqual([422, 'closeRule']);
    const stale = await d.call(EDITOR, 'PUT', '/api/books/ledger/cash/settings', { expectedVersion: 99, settings: { checkYen: 100_000, accountIds: [d.cash], closeRule: 'manual' } });
    expect(stale.status).toBe(409);
    const set = await d.settings({ closeRule: 'manual' });
    expect(set.status).toBe(200);
    expect(set.json.settings).toMatchObject({ closeRule: 'manual' });
    expect((await d.screen()).settings).toMatchObject({ closeRule: 'manual' });
    // 手で確認: the close goes on, and its record names 現金の実査.
    v = await d.view('2026-03');
    expect(d.check(v, 'cash')).toMatchObject({ state: 'unknown', parts: [{ name: '現金', state: 'unknown' }] });
    expect(d.check(v, 'cash').text).toContain('締めは止めません（会計設定で「手で確認」にしています）');
    expect(v.target.ready).toBe(true);
    expect((await d.call(EDITOR, 'POST', BASE, { month: '2026-03', expected: null })).status).toBe(200);
    expect(d.ledger.revisions('closed', 'ledger', 1)[0]!.reason).toBe('2026年1月〜3月の締め（やること・月の締め）。手で確認の項目：口座ごとに残高が一致・現金の実査');
    // Back to stopping: a settings screen of before K3 (no closeRule) keeps the rule.
    const old = await d.call(EDITOR, 'PUT', '/api/books/ledger/cash/settings', { expectedVersion: (await d.screen()).settings.version, settings: { checkYen: 100_000, accountIds: [d.cash] } });
    expect(old.json.settings.closeRule).toBe('manual');
    expect((await d.settings({ closeRule: 'stop' })).json.settings.closeRule).toBe('stop');
    v = await d.view('2026-07');
    expect(d.check(v, 'cash').parts[0]).toMatchObject({ state: 'open', text: '7/1 以降の実査がありません（最後に数えた日 2026-01-15・その翌日から 7/31 までの出し入れ 1 件）' });
  });
});

describe('N5: the difference of a count, put in the book from the count', () => {
  it('books what is left on the day counted, once and never twice, and gives it back when withdrawn', async () => {
    const d = await demoApp(['cash']);
    const book = moneyBalance(d.ledger, d.cash, TODAY);
    const counted = await d.count(book - 110);
    expect(counted.status).toBe(201);
    const c = counted.json.count;
    expect(c).toMatchObject({ differenceYen: -110, unbookedYen: -110, booked: [], latest: true, witnessId: null });
    const misc = idOf(d.books, '雑費');
    const countOf = async () => (await d.screen()).counts.find((x: { id: string }) => x.id === c.id);
    // The shape: on the account and the day counted, a 入金 or 出金 (422); a count that is not there (404).
    expect((await d.entry({ kind: 'move', accountId: d.cash, toAccountId: d.bank, categoryId: null, amountYen: 110 }, { countId: c.id })).json.details?.field).toBe('kind');
    expect((await d.entry({ kind: 'expense', date: '2026-09-30', categoryId: misc, amountYen: 110 }, { countId: c.id })).json.details?.field).toBe('date');
    expect((await d.entry({ kind: 'expense', categoryId: misc, amountYen: 110 }, { countId: 'cc_0000000000000000' })).status).toBe(404);
    // The way and the amount must be what is left (else the screen is older than the book): 409.
    expect((await d.entry({ kind: 'income', categoryId: idOf(d.books, '雑収入'), amountYen: 110 }, { countId: c.id })).status).toBe(409);
    expect((await d.entry({ kind: 'expense', categoryId: misc, amountYen: 100 }, { countId: c.id })).status).toBe(409);
    // Only 会計の確定.
    const asViewer = await d.call(VIEWER, 'POST', '/api/books/ledger/cash/entries', { clientToken: newToken(), countId: c.id, entry: { kind: 'expense', date: TODAY, accountId: d.cash, toAccountId: null, categoryId: misc, counterparty: '', memo: '', department: '', witnessId: null, amountYen: 110 } });
    expect(asViewer.status).toBe(403);
    // Booked: a 出金 of 110 with the 科目 chosen, tied to the count; the book of that day matches the count; the record is the same.
    const booked = await d.entry({ kind: 'expense', categoryId: misc, amountYen: 110, memo: `実査の差（${TODAY} に数えた分）` }, { countId: c.id });
    expect(booked.status).toBe(201);
    expect(booked.json.entry).toMatchObject({ kind: 'expense', amountYen: 110, categoryTitle: '雑費', date: TODAY, state: 'recorded', number: expect.stringMatching(/^T-2026-\d{6}$/) });
    expect(moneyBalance(d.ledger, d.cash, TODAY)).toBe(book - 110);
    expect(await countOf()).toMatchObject({ bookYen: book, differenceYen: -110, unbookedYen: 0, booked: [{ entryId: booked.json.entry.id, number: booked.json.entry.number, kind: 'expense', amountYen: 110, categoryTitle: '雑費' }] });
    expect(d.books.history('cash', booked.json.entry.id)[0]).toMatchObject({ action: 'cash_entered', detail: { amountYen: 110, needsCheck: false, countId: c.id } });
    // A movement of the same day put in afterwards (not from the count) does not change what is left of it.
    expect((await d.entry({ kind: 'expense', categoryId: idOf(d.books, '消耗品費'), amountYen: 10_000 })).status).toBe(201);
    expect(await countOf()).toMatchObject({ differenceYen: -110, unbookedYen: 0 });
    // Twice (another sending): nothing is left to book.
    const twice = await d.entry({ kind: 'expense', categoryId: misc, amountYen: 110 }, { countId: c.id });
    expect(twice.status).toBe(409);
    expect(twice.json.message).toContain('この実査の差は、もう帳簿に記帳しています');
    // Withdrawn (取り消し, with a reason), the booked movement gives its part back: it can be booked again.
    const withdrawn = await d.call(EDITOR, 'POST', `/api/books/ledger/cash/entries/${booked.json.entry.id}/void`, { expectedVersion: booked.json.entry.version, reason: '合成：科目の誤り' });
    expect(withdrawn.status).toBe(200);
    expect(await countOf()).toMatchObject({ unbookedYen: -110, booked: [] });
    expect((await d.entry({ kind: 'expense', categoryId: idOf(d.books, '消耗品費'), amountYen: 110 }, { countId: c.id })).status).toBe(201);
    expect(await countOf()).toMatchObject({ unbookedYen: 0, booked: [{ amountYen: 110, categoryTitle: '消耗品費' }] });
  });

  it('is not changed by a movement put in otherwise (a forgotten one is counted again), only for the newest count, and asks the person who watched from the line on', async () => {
    const d = await demoApp(['cash']);
    const book = moneyBalance(d.ledger, d.cash, TODAY);
    const c = (await d.count(book + 150_300)).json.count;
    expect(c.unbookedYen).toBe(150_300);
    // A forgotten 入金 of 300 found and put in after the count (the same day): the count keeps its own difference
    // (the screen says to count again rather than book from it).
    expect((await d.entry({ kind: 'income', amountYen: 300 })).status).toBe(201);
    expect((await d.screen()).counts[0]).toMatchObject({ id: c.id, differenceYen: 150_300, unbookedYen: 150_300 });
    // The input is checked first (422), then what is left (409).
    expect((await d.entry({ kind: 'income', amountYen: 150_300 }, { countId: c.id })).json.details?.field).toBe('witnessId');
    expect((await d.entry({ kind: 'income', amountYen: 150_000, witnessId: VIEWER }, { countId: c.id })).status).toBe(409);
    // Counted again (the 300 is in the book now): 150,000 is left on the newer count; the older one is not booked any more.
    const newer = (await d.count(book + 150_300, { reason: '合成：数え直し' })).json.count;
    expect(newer).toMatchObject({ differenceYen: 150_000, unbookedYen: 150_000, latest: true });
    expect((await d.screen()).counts.find((x: { id: string }) => x.id === c.id)).toMatchObject({ latest: false });
    const old = await d.entry({ kind: 'income', amountYen: 150_300, witnessId: VIEWER }, { countId: c.id });
    expect(old.status).toBe(409);
    expect(old.json.message).toContain('あとから数えた実査があります');
    const ok = await d.entry({ kind: 'income', amountYen: 150_000, witnessId: VIEWER }, { countId: newer.id });
    expect(ok.status).toBe(201);
    expect(ok.json.entry).toMatchObject({ state: 'pending', witnessName: expect.any(String) });
    // Waiting for its check, it is in the book: nothing is left of the newer count.
    expect((await d.screen()).counts.find((x: { id: string }) => x.id === newer.id)).toMatchObject({ unbookedYen: 0, latest: true, booked: [{ kind: 'income', amountYen: 150_000 }] });
  });
});

describe('N8: 預かっているお金 and the 科目 that carry no 収支', () => {
  it('adds the 預り金 up by 相手先 over every money account, leaves out what is back to 0, and agrees with the balance sheet', async () => {
    const d = await demoApp(['cash']);
    const held = d.books.accounts().find((a) => a.name === '預り金' && a.sub === '')?.id ?? d.books.createAccount({ name: '預り金', sub: '', kind: 'liability', group: '負債', money: false, label: '', taxClass: '対象外', active: true }, EDITOR, T0).id;
    const advance = d.books.createAccount({ name: '仮払金', sub: '', kind: 'asset', group: 'その他の資産', money: false, label: '', taxClass: '対象外', active: true }, EDITOR, T0).id;
    let s = await d.screen();
    expect(s.held).toEqual([]);
    expect(s.categories.find((c: { id: string }) => c.id === held)).toMatchObject({ kind: 'held', suspense: 'held' });
    expect(s.categories.find((c: { id: string }) => c.id === advance)).toMatchObject({ kind: 'held', suspense: 'advance' });
    expect(s.categories.find((c: { title: string }) => c.title === '雑費')).toMatchObject({ kind: 'expense', suspense: null });
    // 合成商店: 10,000 and 5,000 in (written with and without a space), 3,000 back; ほかの相手: in and back to 0.
    for (const e of [
      { kind: 'income', amountYen: 10_000, counterparty: '合成商店', date: '2026-09-01' },
      { kind: 'income', amountYen: 5_000, counterparty: '合成 商店', date: '2026-09-02' },
      { kind: 'expense', amountYen: 3_000, counterparty: '合成商店', date: '2026-09-03' },
      { kind: 'income', amountYen: 2_000, counterparty: 'ほかの相手', date: '2026-09-04' },
      { kind: 'expense', amountYen: 2_000, counterparty: 'ほかの相手', date: '2026-09-05' },
      { kind: 'income', amountYen: 700, counterparty: '', date: '2026-09-06' },
    ]) {
      expect((await d.entry({ ...e, categoryId: held })).status).toBe(201);
    }
    // A 保証金 that came in on the bank (not through the safe) is held all the same.
    const bankTx = await d.call(EDITOR, 'POST', '/api/books/ledger/tx', {
      clientToken: newToken(),
      tx: { kind: 'income', date: '2026-09-10', accrualDate: '2026-09-10', amountYen: 20_000, accountId: d.bank, toAccountId: null, categoryId: held, toCategoryId: null, counterparty: '合成出展者', memo: '合成の保証金', department: '' },
    });
    expect(bankTx.status).toBe(201);
    s = await d.screen();
    expect(s.held).toEqual([
      { accountId: held, accountTitle: '預り金', counterparty: '合成出展者', balanceYen: 20_000, lastDate: '2026-09-10' },
      { accountId: held, accountTitle: '預り金', counterparty: '合成商店', balanceYen: 12_000, lastDate: '2026-09-03' },
      { accountId: held, accountTitle: '預り金', counterparty: '', balanceYen: 700, lastDate: '2026-09-06' },
    ]);
    // The same total as the balance sheet's 預り (ledger/read.ts heldBalances).
    const total = s.held.reduce((n: number, r: { balanceYen: number }) => n + r.balanceYen, 0);
    expect(total).toBe(heldBalances(d.ledger, TODAY).reduce((n, r) => n + r.balanceYen, 0));
    // 仮払金 is handed out, not held: never on the list.
    expect((await d.entry({ kind: 'expense', amountYen: 4_000, categoryId: advance, counterparty: '合成の買い出し' })).status).toBe(201);
    expect((await d.screen()).held.map((r: { counterparty: string }) => r.counterparty)).toEqual(['合成出展者', '合成商店', '']);
  });
});
