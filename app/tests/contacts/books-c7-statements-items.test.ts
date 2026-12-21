import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ItemOwner } from '../../src/shared/books-ledger.js';
import { createTx, LedgerStore, moneyBalance, openItem, setClosedThrough } from '../../src/server/books/ledger/index.js';
import { StatementsStore, type StatementLineRow } from '../../src/server/books/statements/store.js';
import type { BooksStore } from '../../src/server/books/store.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp, SESSION_COOKIE } from '../../src/server/http/app.js';
import { openDemoBooks } from '../../src/server/payments/demo.js';
import { seedState, T0, TEST_HOST, TEST_PORT } from '../helpers.js';

// K1 (2026-12-19, 記帳テストの指摘_v1 §3 K1): a statement line settles a 未払 (money out) or a 未収 (money in) of 移行・弥生
// of its amount — the candidate, then 清算済にして照合 (the book's own settlement on the line's day and account, tied to
// the line in the same write), and the way back (結び付けを解除 withdraws it and the item is owed again). Refused: the
// other way, another amount, a version read before someone's change, an item another screen keeps (立替精算), a closed
// period, 会計を見る only. Not offered: when a transaction of the books moves the money already, or before it arose.
// On the demo's books after the switch (版 '2'). Synthetic names, amounts and days only.

vi.setConfig({ testTimeout: 60_000 });

const ORIGIN = `http://${TEST_HOST}`;
const EDITOR = 'u-editor-c';
const VIEWER = 'u-viewer-b';
const MEMBER = 'u-editor-a';
const BASE = '/api/books/ledger/statements';

let dir: string;
let app: FastifyInstance | null = null;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-books-c7-'));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await app?.close();
  app = null;
  rmSync(dir, { recursive: true, force: true });
});

const idOf = (books: BooksStore, name: string) => {
  const a = books.accounts().find((x) => x.name === name && x.sub === '');
  if (!a) throw new Error(`no account ${name}`);
  return a.id;
};

const n = (yen: number) => yen.toLocaleString('en-US');

async function demoApp() {
  const seed = await seedState();
  const demo = openDemoBooks(path.join(dir, 'demo2'), seed.users, T0, { bookVersion: '2' })!;
  const books = demo.ledger;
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
  const features = await call(EDITOR, 'GET', '/api/books/features');
  expect((await call(EDITOR, 'PUT', '/api/books/features', { expectedVersion: features.json.version, key: 'statements', enabled: true })).status).toBe(200);
  const statements = new StatementsStore(books);
  const ledger = LedgerStore.of(books);
  const bank = idOf(books, '普通預金');
  /** Lines of the bank account after its balance on the day before the first (each [day, 摘要, signed yen]). */
  const importLines = async (lines: [date: string, description: string, signedYen: number][]) => {
    let balance = moneyBalance(ledger, bank, '2026-09-01');
    const rows = lines.map(([date, description, signed], i) => {
      balance += signed;
      return { line: i + 2, date, description, deposit: signed > 0 ? n(signed) : '', withdrawal: signed < 0 ? n(-signed) : '', balance: n(balance) };
    });
    const preview = await call(EDITOR, 'POST', `${BASE}/import`, { accountId: bank, dryRun: true, rows });
    expect((await call(EDITOR, 'POST', `${BASE}/import`, { accountId: bank, dryRun: false, rows, planToken: preview.json.planToken })).status).toBe(200);
    return statements.linesOf(bank);
  };
  const lineOf = (lines: StatementLineRow[], amountYen: number, direction: 'in' | 'out') => lines.find((l) => l.amountYen === amountYen && l.direction === direction)!;
  const candidatesOf = async (line: StatementLineRow) => {
    const res = await call(EDITOR, 'GET', `${BASE}/candidates?accountId=${line.accountId}&lineId=${line.id}`);
    expect(res.status).toBe(200);
    return res.json.lines[0].candidates as { kind: string; itemId?: string; itemKind?: string; openYen?: number; source: string }[];
  };
  const stateOfLine = async (line: StatementLineRow) => (await call(VIEWER, 'GET', `${BASE}/lines?accountId=${bank}`)).json.lines.find((l: { id: string }) => l.id === line.id).state as string;
  const fresh = (line: StatementLineRow) => statements.line(line.id)!;
  let ref = 0;
  const item = (kind: 'payable' | 'receivable', amountYen: number, accrualDate: string, owner: ItemOwner = 'migration') => {
    ref += 1;
    return openItem(
      ledger,
      {
        kind,
        owner,
        ownerRef: `synthetic-k1-${ref}`,
        accrualDate,
        dueDate: null,
        amountYen,
        categoryId: idOf(books, kind === 'payable' ? '賃借料' : '協賛金'),
        counterparty: kind === 'payable' ? '合成音響サービス（例）' : '合成商事（例）',
        memo: kind === 'payable' ? '音響機材の利用料（後払い）' : '協賛金の残り',
        department: '企画部',
      },
      { actor: 'test', now: T0 },
    );
  };
  return { books, demo, call, statements, ledger, bank, importLines, lineOf, candidatesOf, stateOfLine, fresh, item };
}

describe('明細の行から未収・未払を清算して照合する (K1)', () => {
  it('offers a 未払 of 移行 of the line’s amount on money out, settles it tied to the line, and gives it back on 結び付けを解除', async () => {
    const d = await demoApp();
    const payable = d.item('payable', 55_555, '2026-09-01');
    const before = moneyBalance(d.ledger, d.bank, '2026-09-03');
    const line = d.lineOf(await d.importLines([['2026/09/03', 'ｺﾞｳｾｲｵﾝｷｮｳｻｰﾋﾞｽ', -55_555]]), 55_555, 'out');
    const cands = await d.candidatesOf(line);
    expect(cands[0]).toMatchObject({ kind: 'item', source: 'match', itemId: payable.id, itemKind: 'payable', openYen: 55_555 });

    const res = await d.call(EDITOR, 'POST', `${BASE}/match-item`, { lineId: line.id, expectedVersion: line.version, itemId: payable.id, itemVersion: payable.version });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json).toMatchObject({ kindLabel: '未払', name: '合成音響サービス（例）', number: expect.any(String) });
    // The book's own settlement: the item's 科目・発生日・相手先, the line's day and account, the line's record.
    expect(d.ledger.tx(res.json.txId)).toMatchObject({ kind: 'expense', source: 'statement', sourceRef: line.id, date: '2026-09-03', accrualDate: '2026-09-01', accountId: d.bank, categoryId: idOf(d.books, '賃借料'), amountYen: 55_555, itemId: payable.id });
    expect(d.ledger.item(payable.id)).toMatchObject({ state: 'settled', openYen: 0 });
    expect(await d.stateOfLine(line)).toBe('booked');
    expect(moneyBalance(d.ledger, d.bank, '2026-09-03')).toBe(before - 55_555);

    // The way back: 結び付けを解除 withdraws the settlement, the 未払 is owed again and offered again.
    const back = await d.call(EDITOR, 'POST', `${BASE}/unlink`, { lineId: line.id, expectedVersion: d.fresh(line).version, reason: '合成の取り消し' });
    expect(back.status, JSON.stringify(back.json)).toBe(200);
    expect(back.json).toMatchObject({ voided: 1 });
    expect(d.ledger.item(payable.id)).toMatchObject({ state: 'open', openYen: 55_555 });
    expect(await d.stateOfLine(line)).toBe('open');
    expect((await d.candidatesOf(d.fresh(line)))[0]).toMatchObject({ kind: 'item', itemId: payable.id });
  });

  it('offers a 未収 of 弥生 on money in; refuses the other way, another amount, an older version and 会計を見る only', async () => {
    const d = await demoApp();
    const receivable = d.item('receivable', 33_333, '2026-09-01', 'yayoi');
    const lines = await d.importLines([
      ['2026/09/04', 'ﾌﾘｺﾐ ｺﾞｳｾｲｼｮｳｼﾞ', 33_333],
      ['2026/09/05', 'ｺﾞｳｾｲｼｮｳｼﾞ ﾍﾝｷﾝ', -33_333],
      ['2026/09/06', 'ﾌﾘｺﾐ ｺﾞｳｾｲｼｮｳｼﾞ', 33_334],
    ]);
    const money = d.lineOf(lines, 33_333, 'in');
    const out = d.lineOf(lines, 33_333, 'out');
    const other = d.lineOf(lines, 33_334, 'in');
    expect((await d.candidatesOf(money)).find((c) => c.kind === 'item')).toMatchObject({ itemId: receivable.id, itemKind: 'receivable' });
    expect((await d.candidatesOf(out)).some((c) => c.kind === 'item')).toBe(false);
    expect((await d.candidatesOf(other)).some((c) => c.kind === 'item')).toBe(false);

    const send = (line: StatementLineRow, itemVersion = receivable.version, persona = EDITOR) => d.call(persona, 'POST', `${BASE}/match-item`, { lineId: line.id, expectedVersion: d.fresh(line).version, itemId: receivable.id, itemVersion });
    const wrongWay = await send(out);
    expect(wrongWay.status).toBe(422);
    expect(wrongWay.json.message).toContain('未収と結び付けられるのは、入金の行だけです');
    const wrongAmount = await send(other);
    expect(wrongAmount.status).toBe(422);
    expect(wrongAmount.json.message).toContain('「未収・未払」で清算済にしてから');
    expect((await send(money, receivable.version + 1)).status).toBe(409);
    expect((await send(money, receivable.version, VIEWER)).status).toBe(403);
    // Nothing was written by the refusals.
    expect(d.ledger.item(receivable.id)).toMatchObject({ state: 'open', openYen: 33_333 });

    const ok = await send(money);
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
    expect(d.ledger.tx(ok.json.txId)).toMatchObject({ kind: 'income', amountYen: 33_333, date: '2026-09-04', accrualDate: '2026-09-01', categoryId: idOf(d.books, '協賛金') });
    // Settled: offered no more, and refused when sent again.
    expect((await send(other, d.ledger.item(receivable.id)!.version)).status).toBe(409);
  });

  it('leaves an item of 立替精算 to its own candidates, and offers none when the books move the money already or before it arose', async () => {
    const d = await demoApp();
    // An approved claim keeps its 未払 (owner 立替精算): its refund is the claims' candidate, never an item's.
    const filed = await d.call(MEMBER, 'POST', '/api/books/claims', { clientToken: 'synthetic-c7-token-0001', claim: { spentOn: '2026-09-01', amountYen: 4_321, payee: '合成商店', purpose: '合成の買い物', department: '', accountId: null, preapproval: '' } });
    expect(filed.status).toBe(201);
    expect((await d.call(EDITOR, 'POST', `/api/books/claims/${filed.json.claim.id}/approve`, { expectedVersion: filed.json.claim.version, accountId: idOf(d.books, '消耗品費') })).status).toBe(200);
    const claimItem = d.ledger.items({ owner: 'claim' }).find((i) => i.amountYen === 4_321)!;
    expect(claimItem).toBeTruthy();
    // A 未払 of the same amount as a transaction of the books on the line's day, and one that arose after the line.
    const paidAlready = d.item('payable', 11_111, '2026-09-01');
    createTx(
      d.ledger,
      { kind: 'expense', date: '2026-09-06', accrualDate: '2026-09-06', amountYen: 11_111, accountId: d.bank, toAccountId: null, categoryId: idOf(d.books, '消耗品費'), toCategoryId: null, counterparty: '合成商店', memo: '手で記帳した支払い', department: '', source: 'manual', sourceRef: null },
      { actor: 'test', now: T0, by: 'manual' },
    );
    const later = d.item('payable', 22_222, '2026-09-20');
    // The refund's line after the approval (T0): a claim is offered only once approved.
    const lines = await d.importLines([
      ['2026/09/06', 'ｺﾞｳｾｲｼｮｳﾃﾝ', -11_111],
      ['2026/09/07', 'ｺﾞｳｾｲｶﾝﾊﾞﾝ', -22_222],
      ['2026/10/02', 'ｿｳｺﾞｳﾌﾘｺﾐ', -4_321],
    ]);
    const refund = await d.candidatesOf(d.lineOf(lines, 4_321, 'out'));
    expect(refund.some((c) => c.kind === 'claims')).toBe(true);
    expect(refund.some((c) => c.kind === 'item')).toBe(false);
    const claimLine = d.lineOf(lines, 4_321, 'out');
    const elsewhere = await d.call(EDITOR, 'POST', `${BASE}/match-item`, { lineId: claimLine.id, expectedVersion: claimLine.version, itemId: claimItem.id, itemVersion: claimItem.version });
    expect(elsewhere.status).toBe(409);
    expect(elsewhere.json.message).toContain('「立替の確認・返金」の画面で返金してください');

    const sameMoney = await d.candidatesOf(d.lineOf(lines, 11_111, 'out'));
    expect(sameMoney[0]).toMatchObject({ kind: 'tx' });
    expect(sameMoney.some((c) => c.kind === 'item' && c.itemId === paidAlready.id)).toBe(false);
    expect((await d.candidatesOf(d.lineOf(lines, 22_222, 'out'))).some((c) => c.kind === 'item' && c.itemId === later.id)).toBe(false);
  });

  it('offers a payment planned on another day (まだ払っていない), moves its day to the line’s and ties it', async () => {
    const d = await demoApp();
    const tx = (date: string, accrualDate: string, amountYen: number, memo: string) =>
      createTx(
        d.ledger,
        { kind: 'expense', date, accrualDate, amountYen, accountId: d.bank, toAccountId: null, categoryId: idOf(d.books, '広告宣伝費'), toCategoryId: null, counterparty: '合成看板工房（例）', memo, department: '広報課', source: 'manual', sourceRef: null },
        { actor: 'test', now: T0, by: 'manual' },
      );
    // 請求書が 9/05 に届き、9/20 に払う予定 → 実際は 9/12 に払った。同じ金額でも発生日が日付と同じものは出さない。
    const planned = tx('2026-09-20', '2026-09-05', 33_000, '案内看板 制作費');
    const ordinary = tx('2026-09-22', '2026-09-22', 27_000, 'ふつうの支出');
    const lines = await d.importLines([
      ['2026/09/12', 'ｺﾞｳｾｲｶﾝﾊﾞﾝｺｳﾎﾞｳ', -33_000],
      ['2026/09/13', 'ｺﾞｳｾｲｼｮｳﾃﾝ', -27_000],
    ]);
    const line = d.lineOf(lines, 33_000, 'out');
    const cands = await d.candidatesOf(line);
    expect(cands[0]).toMatchObject({ kind: 'planned', source: 'match' });
    expect((cands[0] as unknown as { tx: { id: string } }).tx.id).toBe(planned.id);
    expect((await d.candidatesOf(d.lineOf(lines, 27_000, 'out'))).some((c) => c.kind === 'planned' || (c.kind === 'tx' && (c as unknown as { txs: { id: string }[] }).txs[0]?.id === ordinary.id))).toBe(false);

    const send = (txVersion: number, txId = planned.id, l = line) => d.call(EDITOR, 'POST', `${BASE}/match-planned`, { lineId: l.id, expectedVersion: d.fresh(l).version, txId, txVersion });
    expect((await send(planned.version + 1)).status).toBe(409);
    const wrong = await send(ordinary.version, ordinary.id);
    expect(wrong.status).toBe(422);
    const res = await send(planned.version);
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json).toMatchObject({ from: '2026-09-20', to: '2026-09-12' });
    // Its day is the bank's; its 発生日, amount and 科目 stay; the change is in its record with the reason.
    expect(d.ledger.tx(planned.id)).toMatchObject({ date: '2026-09-12', accrualDate: '2026-09-05', amountYen: 33_000, categoryId: idOf(d.books, '広告宣伝費') });
    expect(d.ledger.revisions('tx', planned.id).some((r) => r.action === 'updated' && r.reason.includes('2026-09-20'))).toBe(true);
    expect(await d.stateOfLine(line)).toBe('booked');
    // 結び付けを解除 leaves it (a transaction the line did not make), on the bank's day.
    const back = await d.call(EDITOR, 'POST', `${BASE}/unlink`, { lineId: line.id, expectedVersion: d.fresh(line).version, reason: '合成の取り消し' });
    expect(back.json).toMatchObject({ voided: 0 });
    expect(d.ledger.tx(planned.id)).toMatchObject({ voided: false, date: '2026-09-12' });
  });

  it('a bill of December planned for January and paid on 1/10 (across the year, not closed): offered and matched', async () => {
    const d = await demoApp();
    const planned = createTx(
      d.ledger,
      { kind: 'expense', date: '2027-01-15', accrualDate: '2026-12-12', amountYen: 33_000, accountId: d.bank, toAccountId: null, categoryId: idOf(d.books, '広告宣伝費'), toCategoryId: null, counterparty: '合成看板工房（例）', memo: '案内看板 制作費', department: '広報課', source: 'manual', sourceRef: null },
      { actor: 'test', now: T0, by: 'manual' },
    );
    const line = d.lineOf(await d.importLines([['2027/01/10', 'ｺﾞｳｾｲｶﾝﾊﾞﾝｺｳﾎﾞｳ', -33_000]]), 33_000, 'out');
    expect((await d.candidatesOf(line))[0]).toMatchObject({ kind: 'planned' });
    // The route checks the candidate's own terms: an ordinary transaction of the amount (発生日 = 日付) is refused.
    const ordinary = createTx(
      d.ledger,
      { kind: 'expense', date: '2027-01-20', accrualDate: '2027-01-20', amountYen: 33_000, accountId: d.bank, toAccountId: null, categoryId: idOf(d.books, '広告宣伝費'), toCategoryId: null, counterparty: '合成商店', memo: 'ふつうの支出', department: '', source: 'manual', sourceRef: null },
      { actor: 'test', now: T0, by: 'manual' },
    );
    const refused = await d.call(EDITOR, 'POST', `${BASE}/match-planned`, { lineId: line.id, expectedVersion: line.version, txId: ordinary.id, txVersion: ordinary.version });
    expect(refused.status).toBe(422);
    expect(d.ledger.tx(ordinary.id)).toMatchObject({ date: '2027-01-20' });
    const res = await d.call(EDITOR, 'POST', `${BASE}/match-planned`, { lineId: line.id, expectedVersion: line.version, txId: planned.id, txVersion: planned.version });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(d.ledger.tx(planned.id)).toMatchObject({ date: '2027-01-10', accrualDate: '2026-12-12' });
  });

  it('the year closed through 12/31: the December bill planned for 1/15 and paid on 1/10 is matched, and its day can be edited in 帳簿; a day in the closed period is not', async () => {
    const d = await demoApp();
    const bill = (memo: string) =>
      createTx(
        d.ledger,
        { kind: 'expense', date: '2027-01-15', accrualDate: '2026-12-12', amountYen: 33_000, accountId: d.bank, toAccountId: null, categoryId: idOf(d.books, '広告宣伝費'), toCategoryId: null, counterparty: '合成看板工房（例）', memo, department: '広報課', source: 'manual', sourceRef: null },
        { actor: 'test', now: T0, by: 'manual' },
      );
    const viaLine = bill('案内看板 制作費');
    const viaBook = bill('のぼり 制作費');
    setClosedThrough(d.ledger, '2026-12-31', '合成の年末の締め', { actor: 'test', now: T0 });

    // 銀行明細：1/10 の出金の行から、日付を 1/10 に直して照合（12 月の費用も 12/31 の未払も変わらない）。
    const line = d.lineOf(await d.importLines([['2027/01/10', 'ｺﾞｳｾｲｶﾝﾊﾞﾝｺｳﾎﾞｳ', -33_000]]), 33_000, 'out');
    const res = await d.call(EDITOR, 'POST', `${BASE}/match-planned`, { lineId: line.id, expectedVersion: line.version, txId: viaLine.id, txVersion: viaLine.version });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(d.ledger.tx(viaLine.id)).toMatchObject({ date: '2027-01-10', accrualDate: '2026-12-12' });

    // 帳簿：払った日だけを直す（銀行明細を使っていないとき）。
    const edit = (tx: typeof viaBook, change: Partial<typeof viaBook>) => {
      const now = d.ledger.tx(tx.id)!;
      const draft = { kind: now.kind, date: now.date, accrualDate: now.accrualDate, amountYen: now.amountYen, accountId: now.accountId, toAccountId: now.toAccountId, categoryId: now.categoryId, toCategoryId: now.toCategoryId, counterparty: now.counterparty, memo: now.memo, department: now.department, ...change };
      return d.call(EDITOR, 'PUT', `/api/books/ledger/tx/${tx.id}`, { expectedVersion: now.version, reason: '払った日に直す', tx: draft });
    };
    const moved = await edit(viaBook, { date: '2027-01-08' });
    expect(moved.status, JSON.stringify(moved.json)).toBe(200);
    expect(d.ledger.tx(viaBook.id)).toMatchObject({ date: '2027-01-08', accrualDate: '2026-12-12' });
    // Still refused: a day in the closed period (December's balances would change), or more than the day.
    expect((await edit(viaBook, { date: '2026-12-28' })).status).toBe(409);
    expect((await edit(viaBook, { date: '2027-01-09', memo: 'のぼり 制作費（直した）' })).status).toBe(409);
    expect((await edit(viaBook, { amountYen: 33_330 })).status).toBe(409);
    expect(d.ledger.tx(viaBook.id)).toMatchObject({ date: '2027-01-08', amountYen: 33_000, memo: 'のぼり 制作費' });
  });

  it('refuses a line of a closed period', async () => {
    const d = await demoApp();
    const payable = d.item('payable', 44_444, '2026-09-01');
    const line = d.lineOf(await d.importLines([['2026/09/08', 'ｺﾞｳｾｲｵﾝｷｮｳ', -44_444]]), 44_444, 'out');
    setClosedThrough(d.ledger, '2026-09-30', '合成の締め', { actor: 'test', now: T0 });
    const res = await d.call(EDITOR, 'POST', `${BASE}/match-item`, { lineId: line.id, expectedVersion: line.version, itemId: payable.id, itemVersion: payable.version });
    expect(res.status).toBe(409);
    expect(d.ledger.item(payable.id)).toMatchObject({ state: 'open', openYen: 44_444 });
    expect(await d.stateOfLine(line)).toBe('open');
  });
});
