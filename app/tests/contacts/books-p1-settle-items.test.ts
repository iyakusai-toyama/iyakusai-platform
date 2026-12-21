import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ItemOwner } from '../../src/shared/books-ledger.js';
import type { LedgerOpenItems, OpenItemLine } from '../../src/shared/books-ledger-reports.js';
import type { TxDetailResponse } from '../../src/shared/books-ledger-tx.js';
import { categoryTotals, LEDGER_REFUSALS, LedgerStore, openItem } from '../../src/server/books/ledger/index.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp, SESSION_COOKIE } from '../../src/server/http/app.js';
import { openDemoBooks } from '../../src/server/payments/demo.js';
import { EDITOR_C, NOACCESS_D, seedState, TEST_HOST, TEST_PORT, VIEWER_B } from '../helpers.js';

// 未収・未払の項目を片付ける (版 '2', P1-9, 2026-12-07): POST /api/books/ledger/items/:itemId/settle (清算済にする: the
// transaction of the whole rest, on the day and account chosen) and …/void (取り消す, with a reason; only the rest of an
// item something was paid on). Only 会計の確定, only after the switch, only the items of 移行 and 弥生 (the features with
// a screen of their own are named instead). The demo's synthetic book (ledger/demo.ts) and synthetic items only.

vi.setConfig({ testTimeout: 60_000 });

const ORIGIN = `http://${TEST_HOST}`;
const NOW = '2026-12-01T00:00:00.000Z';
const YEAR = 2026;

let dir: string;
let app: FastifyInstance | null = null;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-books-p1settle-'));
});
afterEach(async () => {
  await app?.close();
  app = null;
  rmSync(dir, { recursive: true, force: true });
});

async function demoApp(version: '1' | '2' = '2') {
  const seed = await seedState();
  const demo = openDemoBooks(path.join(dir, 'demo'), seed.users, NOW, { bookVersion: version })!;
  expect(demo).not.toBeNull();
  const books = demo.ledger;
  let tick = 0;
  app = await buildApp({ store: new StateStore(seed, null), listenPort: TEST_PORT, clock: () => new Date(Date.parse(NOW) + ++tick * 1000).toISOString(), demoBooks: demo });
  const call = async (persona: string, method: 'GET' | 'POST', url: string, body?: unknown) => {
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
  const ledger = LedgerStore.of(books);
  const id = (name: string) => books.accounts().find((a) => a.name === name && a.sub === '')!.id;
  const txCount = () => Number((books.db.prepare('SELECT count(*) AS n FROM ledger_tx').get() as { n: number }).n);
  let token = 0;
  const nextToken = () => `synthetic-settle-${String(++token).padStart(6, '0')}`;
  const open = async (date?: string) => (await call(VIEWER_B, 'GET', `/api/books/ledger/open-items?fiscalYear=${YEAR}${date ? `&date=${date}` : ''}`)).json as LedgerOpenItems;
  const lineOf = (o: LedgerOpenItems, itemId: string): OpenItemLine | undefined => [...o.receivable, ...o.payable].find((l) => l.via === 'item' && l.id === itemId);
  /** The demo's items of 移行: 未払 2,400 (nothing paid) and 未収 100,000 (60,000 received). */
  const demoItem = (ref: 'demo-payable-1' | 'demo-receivable-1') => ledger.items({ owner: 'migration' }).find((i) => i.ownerRef === ref)!;
  const settle = (itemId: string, body: Record<string, unknown>, persona = EDITOR_C) => call(persona, 'POST', `/api/books/ledger/items/${itemId}/settle`, body);
  const withdraw = (itemId: string, body: Record<string, unknown>, persona = EDITOR_C) => call(persona, 'POST', `/api/books/ledger/items/${itemId}/void`, body);
  /** A synthetic item of an owner, put on the list directly (the screens of 立替精算 and the others make theirs). */
  const itemOf = (owner: ItemOwner, ref: string, amountYen = 3_300) =>
    openItem(ledger, { kind: 'payable', owner, ownerRef: ref, accrualDate: `${YEAR}-11-02`, dueDate: null, amountYen, categoryId: id('消耗品費'), counterparty: '合成の相手先', memo: '合成の項目', department: '企画課' }, { actor: EDITOR_C, now: NOW });
  return { books, ledger, call, id, txCount, nextToken, open, lineOf, demoItem, settle, withdraw, itemOf };
}

describe('before the switch (版 1)', () => {
  it('answers 409 ledger_inactive to 清算済にする and 取り消す, after the permission, and writes nothing', async () => {
    const d = await demoApp('1');
    const fake = 'it_0123456789abcdef';
    for (const res of [
      await d.settle(fake, { expectedVersion: 1, clientToken: d.nextToken(), date: `${YEAR}-11-30`, accountId: d.id('普通預金') }),
      await d.withdraw(fake, { expectedVersion: 1, reason: '試験（合成）' }),
    ]) {
      expect(res.status).toBe(409);
      expect(res.json.message).toBe(LEDGER_REFUSALS.ledger_inactive.message);
    }
    expect((await d.settle(fake, { expectedVersion: 1, clientToken: d.nextToken(), date: `${YEAR}-11-30`, accountId: d.id('普通預金') }, VIEWER_B)).status).toBe(403);
    expect((await d.withdraw(fake, { expectedVersion: 1, reason: '試験（合成）' }, NOACCESS_D)).status).toBe(403);
    expect(d.txCount()).toBe(0);
  });
});

describe('after the switch (版 2)', () => {
  it('lets only 会計の確定 settle or withdraw, and answers 404 for an item that is not there', async () => {
    const d = await demoApp();
    const item = d.demoItem('demo-payable-1');
    const before = d.txCount();
    for (const persona of [VIEWER_B, NOACCESS_D]) {
      expect((await d.settle(item.id, { expectedVersion: item.version, clientToken: d.nextToken(), date: `${YEAR}-11-30`, accountId: d.id('普通預金') }, persona)).status).toBe(403);
      expect((await d.withdraw(item.id, { expectedVersion: item.version, reason: '試験（合成）' }, persona)).status).toBe(403);
    }
    expect((await d.settle('it_0123456789abcdef', { expectedVersion: 1, clientToken: d.nextToken(), date: `${YEAR}-11-30`, accountId: d.id('普通預金') })).status).toBe(404);
    expect((await d.withdraw('it_0123456789abcdef', { expectedVersion: 1, reason: '試験（合成）' })).status).toBe(404);
    expect((await d.settle('not-an-item', { expectedVersion: 1, clientToken: d.nextToken(), date: `${YEAR}-11-30`, accountId: d.id('普通預金') })).status).toBe(400);
    expect(d.txCount()).toBe(before);
    expect(d.ledger.item(item.id)!.version).toBe(item.version);
  });

  it('shows each item as it is now, and which ones are settled here', async () => {
    const d = await demoApp();
    const claim = d.itemOf('claim', 'cl-synthetic-0001');
    const o = await d.open();
    const payable = d.lineOf(o, d.demoItem('demo-payable-1').id)!;
    expect(payable.now).toMatchObject({ state: 'open', openYen: 2_400, settledYen: 0, here: true, elsewhere: null, lastTx: null });
    const receivable = d.lineOf(o, d.demoItem('demo-receivable-1').id)!;
    expect(receivable.now).toMatchObject({ state: 'open', openYen: 40_000, settledYen: 60_000, here: true });
    expect(receivable.now!.lastTx!.date).toBe(`${YEAR}-09-20`);
    expect(d.lineOf(o, claim.id)!.now).toMatchObject({ here: false, elsewhere: '「立替の確認・返金」の画面で返金してください。' });
    expect(o.moneyAccounts.map((a) => a.title)).toEqual(expect.arrayContaining(['普通預金', '現金']));
    expect(o.closed).toEqual(expect.any(Array));
  });

  it('清算済にする: one transaction of the whole rest with the item’s 科目・発生日・相手先, off the list, in the record, and back by withdrawing it', async () => {
    const d = await demoApp();
    const item = d.demoItem('demo-payable-1');
    const before = d.txCount();
    const res = await d.settle(item.id, { expectedVersion: item.version, clientToken: d.nextToken(), date: `${YEAR}-11-30`, accountId: d.id('普通預金') });
    expect(res.status).toBe(200);
    expect(d.txCount()).toBe(before + 1);
    const tx = d.ledger.tx(res.json.tx.id)!;
    expect(tx).toMatchObject({ kind: 'expense', date: `${YEAR}-11-30`, accrualDate: item.accrualDate, amountYen: 2_400, accountId: d.id('普通預金'), categoryId: item.categoryId, counterparty: item.counterparty, department: item.department, source: 'manual', itemId: item.id, voided: false });
    expect(res.json.tx.number).toBe(tx.number);
    expect(res.json.notice).toBe(`「${item.counterparty}」の未払 2,400円 を清算済にしました（${YEAR}-11-30・普通預金・取引 ${tx.number}）。間違えたときは、帳簿でこの取引を取り消すと未払に戻ります。`);
    expect(res.json.notice).not.toContain('返金');
    expect(d.ledger.item(item.id)).toMatchObject({ state: 'settled', openYen: 0, settledYen: 2_400 });

    // Off the list of today; on the list of a day before the money moved, said 清算済 with its transaction.
    expect(d.lineOf(await d.open(), item.id)).toBeUndefined();
    const earlier = d.lineOf(await d.open(`${YEAR}-11-29`), item.id)!;
    expect(earlier.now).toMatchObject({ state: 'settled', openYen: 0, lastTx: { number: tx.number, date: `${YEAR}-11-30` } });

    // The record: on 未収・未払 (it stays once the item is off the list) and on the transaction.
    const closed = (await d.open()).closed;
    expect(closed[0]).toMatchObject({ itemId: item.id, kindLabel: '未払', amountYen: 2_400, text: `清算済にしました（${YEAR}-11-30・普通預金・取引 ${tx.number}）`, reason: '' });
    const detail = (await d.call(VIEWER_B, 'GET', `/api/books/ledger/tx/${tx.id}`)).json as TxDetailResponse;
    expect(detail.revisions.map((r) => r.actionLabel)).toEqual(['清算済にしました（未収・未払の項目から記帳）']);
    expect(detail.item).toMatchObject({ id: item.id, state: 'settled' });
    expect(detail.tx.editableHere).toBe(true);

    // The way back: withdrawing the transaction on 帳簿 makes the item owed again (and the record says so).
    const back = await d.call(EDITOR_C, 'POST', `/api/books/ledger/tx/${tx.id}/void`, { expectedVersion: tx.version, reason: '日付の誤り（合成）' });
    expect(back.status).toBe(200);
    expect(d.lineOf(await d.open(), item.id)!.now).toMatchObject({ state: 'open', openYen: 2_400, lastTx: null });
    expect((await d.open()).closed[0]!.text).toBe(`清算済にしました（${YEAR}-11-30・普通預金・取引 ${tx.number}）。あとで帳簿でこの取引を取り消したので、未払に戻っています`);
  });

  it('清算済にする of a 未収 partly received: a 収入 of the rest', async () => {
    const d = await demoApp();
    const item = d.demoItem('demo-receivable-1');
    const res = await d.settle(item.id, { expectedVersion: item.version, clientToken: d.nextToken(), date: `${YEAR}-11-15`, accountId: d.id('現金') });
    expect(res.status).toBe(200);
    expect(d.ledger.tx(res.json.tx.id)).toMatchObject({ kind: 'income', amountYen: 40_000, accountId: d.id('現金'), categoryId: item.categoryId, accrualDate: item.accrualDate, source: 'manual' });
    expect(res.json.notice).toContain('の未収 40,000円 を清算済にしました');
    expect(d.ledger.item(item.id)).toMatchObject({ state: 'settled', settledYen: 100_000 });
  });

  it('makes one transaction for one click sent twice, refuses an old version, and writes nothing then', async () => {
    const d = await demoApp();
    const item = d.demoItem('demo-payable-1');
    const before = d.txCount();
    const body = { expectedVersion: item.version, clientToken: d.nextToken(), date: `${YEAR}-11-30`, accountId: d.id('普通預金') };
    const first = await d.settle(item.id, body);
    const again = await d.settle(item.id, body);
    expect(first.status).toBe(200);
    expect(again.status).toBe(200);
    expect(again.json.tx.id).toBe(first.json.tx.id);
    expect(d.txCount()).toBe(before + 1);

    // Another click with the version read before: someone else changed it first.
    const other = d.itemOf('migration', 'synthetic-old-0001');
    const seen = other.version;
    expect((await d.withdraw(other.id, { expectedVersion: seen, reason: '先に別の人が直した（合成）' })).status).toBe(200);
    const stale = await d.settle(other.id, { expectedVersion: seen, clientToken: d.nextToken(), date: `${YEAR}-11-30`, accountId: d.id('普通預金') });
    expect(stale.status).toBe(409);
    expect(stale.json.message).toBe(LEDGER_REFUSALS.conflict.message);
    const live = d.itemOf('migration', 'synthetic-old-0002');
    const late = await d.withdraw(live.id, { expectedVersion: live.version + 1, reason: '古い版（合成）' });
    expect(late.status).toBe(409);
    expect(late.json.message).toBe(LEDGER_REFUSALS.conflict.message);
    expect(d.txCount()).toBe(before + 1);
    expect(d.ledger.item(live.id)).toMatchObject({ state: 'open', version: live.version });
  });

  it('says a wrong day or account next to its field (422), and settles nothing', async () => {
    const d = await demoApp();
    const item = d.demoItem('demo-payable-1');
    const before = d.txCount();
    const base = { expectedVersion: item.version, date: `${YEAR}-11-30`, accountId: d.id('普通預金') };
    const cases: [Record<string, unknown>, string, string][] = [
      [{ date: `${YEAR}/11/30` }, 'date', '2026-11-30 の形'],
      [{ date: `${YEAR - 1}-12-31` }, 'date', LEDGER_REFUSALS.before_opening.message],
      [{ accountId: '' }, 'accountId', '口座を選んでください'],
      [{ accountId: d.id('消耗品費') }, 'accountId', LEDGER_REFUSALS.account_not_money.message],
    ];
    for (const [change, field, words] of cases) {
      const res = await d.settle(item.id, { ...base, ...change, clientToken: d.nextToken() });
      expect(res.status, JSON.stringify(change)).toBe(422);
      expect(res.json.details?.field).toBe(field);
      expect(res.json.message).toContain(words);
    }
    expect(d.txCount()).toBe(before);
    expect(d.ledger.item(item.id)).toMatchObject({ state: 'open', version: item.version });
  });

  it('refuses the items of 立替精算・入金確認・届いた請求書・現金・購入申請, saying where they are settled; takes 弥生’s', async () => {
    const d = await demoApp();
    const where: [ItemOwner, string, string][] = [
      ['claim', '立替精算の項目は、ここでは清算済にできません。「立替の確認・返金」の画面で返金してください。', '立替精算の項目は、ここでは取り消せません。「立替の確認・返金」の画面で承認を取り消してください。'],
      ['payments', '入金確認（請求）の項目は、ここでは清算済にできません。入金確認で入金を確認し、「入金から記帳」で帳簿に登録してください。', '入金確認（請求）の項目は、ここでは取り消せません。入金確認の画面で請求を取り消してください。'],
      ['bill', '届いた請求書の項目は、ここでは清算済にできません。届いた請求書の機能で払ってください。', '届いた請求書の項目は、ここでは取り消せません。届いた請求書の機能で取り消してください。'],
      ['cash', '現金の項目は、ここでは清算済にできません。現金の画面で片付けてください。', '現金の項目は、ここでは取り消せません。現金の画面で片付けてください。'],
      ['purchase', '購入申請の項目は、ここでは清算済にできません。購入申請の機能で片付けてください。', '購入申請の項目は、ここでは取り消せません。購入申請の機能で片付けてください。'],
    ];
    const before = d.txCount();
    for (const [owner, settleWords, voidWords] of where) {
      const item = d.itemOf(owner, `synthetic-${owner}-0001`);
      const s = await d.settle(item.id, { expectedVersion: item.version, clientToken: d.nextToken(), date: `${YEAR}-11-30`, accountId: d.id('普通預金') });
      expect(s.status, owner).toBe(409);
      expect(s.json.message).toBe(settleWords);
      const v = await d.withdraw(item.id, { expectedVersion: item.version, reason: '試験（合成）' });
      expect(v.status, owner).toBe(409);
      expect(v.json.message).toBe(voidWords);
      expect(d.ledger.item(item.id)).toMatchObject({ state: 'open', version: item.version });
      expect(d.lineOf(await d.open(), item.id)!.now).toMatchObject({ here: false });
    }
    expect(d.txCount()).toBe(before);

    // 弥生's (取り込んだ発生) have no screen of their own: settled here.
    const yayoi = d.itemOf('yayoi', 'synthetic-yayoi-0001', 5_500);
    const ok = await d.settle(yayoi.id, { expectedVersion: yayoi.version, clientToken: d.nextToken(), date: `${YEAR}-11-30`, accountId: d.id('普通預金') });
    expect(ok.status).toBe(200);
    expect(d.ledger.item(yayoi.id)!.state).toBe('settled');
  });

  it('取り消す: a reason is required; the item leaves the list and the 科目’s total, and the record keeps the reason', async () => {
    const d = await demoApp();
    const item = d.demoItem('demo-payable-1');
    const totalOf = () => categoryTotals(d.ledger, YEAR).find((c) => c.categoryId === item.categoryId)?.actualYen ?? 0;
    const before = totalOf();
    const txs = d.txCount();

    const blank = await d.withdraw(item.id, { expectedVersion: item.version, reason: '  ' });
    expect(blank.status).toBe(422);
    expect(blank.json.details?.field).toBe('reason');
    expect(d.ledger.item(item.id)!.state).toBe('open');

    const res = await d.withdraw(item.id, { expectedVersion: item.version, reason: '請求が取り下げられた（合成）' });
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ tx: null });
    expect(res.json.notice).toBe(`「${item.counterparty}」の未払 2,400円 を取り消し、一覧と科目の実績から除外しました（理由とともに記録されます）。`);
    expect(d.ledger.item(item.id)).toMatchObject({ voided: true, voidReason: '請求が取り下げられた（合成）' });
    expect(d.txCount()).toBe(txs);
    expect(totalOf()).toBe(before - 2_400);
    expect(d.lineOf(await d.open(), item.id)).toBeUndefined();
    expect((await d.open()).closed[0]).toMatchObject({ itemId: item.id, amountYen: 2_400, text: '取り消しました', reason: '請求が取り下げられた（合成）' });

    // Withdrawn: neither again nor 清算済.
    expect((await d.withdraw(item.id, { expectedVersion: item.version + 1, reason: 'もう一度（合成）' })).json.message).toBe(LEDGER_REFUSALS.voided.message);
    expect((await d.settle(item.id, { expectedVersion: item.version + 1, clientToken: d.nextToken(), date: `${YEAR}-11-30`, accountId: d.id('普通預金') })).json.message).toBe(LEDGER_REFUSALS.voided.message);
    expect(d.txCount()).toBe(txs);
  });

  it('取り消す of an item partly received withdraws only its rest; of an item already 清算済 it says how to go back', async () => {
    const d = await demoApp();
    const item = d.demoItem('demo-receivable-1');
    const res = await d.withdraw(item.id, { expectedVersion: item.version, reason: '残りは協賛を辞退された（合成）' });
    expect(res.status).toBe(200);
    expect(res.json.notice).toBe(`「${item.counterparty}」の未収の残り 40,000円 を取り消しました（受け取った 60,000円 はそのままです）。`);
    expect(d.ledger.item(item.id)).toMatchObject({ voided: false, amountYen: 60_000, settledYen: 60_000, state: 'settled' });
    expect((await d.open()).closed[0]).toMatchObject({ itemId: item.id, amountYen: 40_000, text: '残りを取り消しました（受け取った 60,000円 はそのまま）' });

    const done = d.ledger.item(item.id)!;
    const again = await d.withdraw(item.id, { expectedVersion: done.version, reason: 'もう一度（合成）' });
    expect(again.status).toBe(409);
    expect(again.json.message).toBe('この項目はもう清算済です。間違えて清算済にしたときは、帳簿でその取引を取り消してください。');
    expect(d.ledger.item(item.id)!.version).toBe(done.version);
  });
});
