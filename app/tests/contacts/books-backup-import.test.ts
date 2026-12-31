import { describe, expect, it, vi } from 'vitest';
import { claimsStore } from '../../src/server/books/claims/store.js';
import { createTx, setOpening, voidTx } from '../../src/server/books/ledger/index.js';
import { txList } from '../../src/server/books/ledger/read.js';
import { NOTHING_WRITTEN } from '../../src/server/books/backup-import/sheet.js';
import { saveBackupRow } from '../../src/server/books/backup-import/store.js';
import type { BackupImportResult } from '../../src/shared/books-backup.js';
import { backupApp, EDITOR, FILE, spending, useDemoDir, VIEWER, type Backup } from './books-backup-import-app.js';
import { valuesOf } from './books-master-google.js';

// 控えの取り込み (2026-12-26), on the demo's books: what each row of 「記帳」 comes to, and what taking it in writes.

vi.setConfig({ testTimeout: 60_000 });
useDemoDir();

const W = { actor: EDITOR, now: '2026-12-19T01:00:00.000Z', by: 'manual' as const };
const counts = (b: Backup) => ({
  txs: b.ledger.txs().length,
  entries: Number((b.books.db.prepare('SELECT count(*) AS n FROM cash_entries').get() as { n: number }).n),
  rows: Number((b.books.db.prepare('SELECT count(*) AS n FROM backup_rows').get() as { n: number }).n),
  history: Number((b.books.db.prepare('SELECT count(*) AS n FROM history').get() as { n: number }).n),
});
const planned = (b: Backup, over: Partial<Parameters<typeof createTx>[1]> = {}) =>
  createTx(b.ledger, { kind: 'expense', date: '2026-12-25', accrualDate: '2026-12-25', amountYen: 8_000, accountId: b.id('普通預金'), toAccountId: null, categoryId: b.id('賃借料'), toCategoryId: null, counterparty: '合成リース', memo: '机の賃借', department: '総務課', source: 'manual', sourceRef: null, ...over }, { ...W, now: '2026-12-01T01:00:00.000Z' });
const ok = (res: { status: number; json: BackupImportResult & { message?: string } }) => {
  expect(res.status, res.json?.message).toBe(200);
  return res.json;
};

describe('reading', () => {
  it('writes nothing in the book, and finds nothing on a sheet nobody wrote on', async () => {
    const b = await backupApp();
    const before = counts(b);
    expect((await b.read()).rows).toEqual([]);
    b.type(1, spending());
    b.type(2, spending({ way: '入金', account: '普通預金', category: '協賛金', amount: 30_000, memo: '合成の協賛金' }));
    const plan = await b.read();
    expect(plan.rows.map((r) => [r.number, r.state, r.selected])).toEqual([['H-001', 'ready', true], ['H-002', 'ready', true]]);
    expect(b.row(plan, 1).written).toEqual({ date: '2026-12-10', way: '出金', account: '現金', category: '消耗品費', amount: 1_200, memo: '合成の養生テープ', counterparty: '合成商店', settles: '', accrualDate: '', receipt: '', writer: '合成 記帳' });
    expect(counts(b)).toEqual(before);
    // The same sheet and the same book come to the same token.
    expect((await b.read()).token).toBe(plan.token);
  });

  it('says of each row what the sheet’s 「確認」 says, and what only the book knows', async () => {
    const b = await backupApp();
    const cases: [Parameters<Backup['type']>[1], string][] = [
      [spending({ date: null }), '日付を書いてください'],
      [spending({ date: '12月10日ごろ' }), '日付を書いてください'],
      [spending({ way: null }), '入金・出金・振替を選んでください'],
      [spending({ account: null }), '口座を選んでください'],
      [spending({ account: '合成の無い口座' }), '口座を一覧から選んでください'],
      [spending({ account: '消耗品費' }), '口座を一覧から選んでください'],
      [spending({ category: '合成の無い科目' }), '科目を一覧から選んでください'],
      [spending({ amount: 0 }), '金額を 1 以上の整数で書いてください'],
      [spending({ amount: 1_200.5 }), '金額を 1 以上の整数で書いてください'],
      [spending({ amount: '千二百円' }), '金額を 1 以上の整数で書いてください'],
      [spending({ way: '振替' }), '移した先の口座を選んでください'],
      [spending({ way: '振替', category: '現金' }), '移した先が同じ口座です'],
      [spending({ way: '振替', category: '普通預金', settles: 'T-2026-000001' }), '振替に番号は付けません'],
      [spending({ category: '普通預金' }), '口座どうしの移動は「振替」です'],
      [spending({ category: null }), '科目か番号を選んでください'],
      [spending({ category: null, settles: 'ZZ-999' }), 'この番号は帳簿にありません。番号を確認してください'],
      [spending({ accrualDate: '先月' }), '発生日を日付で書いてください'],
      [spending({ category: '預り金', accrualDate: '2026-11-01' }), '預り金・仮受金・仮払金に発生日は付けません'],
      [spending({ memo: null }), '摘要と書いた人を書いてください'],
      [spending({ writer: null }), '摘要と書いた人を書いてください'],
      [spending({ date: '2026-12-21' }), '日付が今日より後です。日付を確認してください'],
    ];
    cases.forEach(([entry], i) => b.type(i + 1, entry));
    const plan = await b.read();
    cases.forEach(([, message], i) => expect(b.row(plan, i + 1), `H-${i + 1}`).toMatchObject({ state: 'fix', message, selected: false, choices: ['same', 'skip'] }));
    // None of them goes in, whatever is asked for.
    const res = await b.take(plan, [{ number: 'H-001', choice: 'import' }]);
    expect(res.status).toBe(422);
    expect(res.json.message).toContain('H-001');
  });

  it('says what is odd about the sheet: a number taken out, one there twice, another order', async () => {
    const b = await backupApp();
    b.type(1, spending());
    b.type(2, spending({ amount: 2_000 }));
    b.type(3, spending({ amount: 3_000 }));
    const sheet = b.google.files.get(FILE)!.sheets.find((s) => s.title === '記帳')!;
    // The file's owner may: H-002 twice (H-001 is gone), H-004 and H-005 in the other order, one with no number.
    sheet.cells[2]![0] = { stringValue: 'H-002' };
    [sheet.cells[5], sheet.cells[6]] = [sheet.cells[6]!, sheet.cells[5]!];
    b.type(8, spending({ amount: 8_000 }));
    sheet.cells[9]![0] = null;
    const plan = await b.read();
    expect(plan.notes.join('\n')).toMatch(/控え番号が抜けています（H-001・H-008）.*\n同じ控え番号の行が 2 つ以上あります（H-002）.*\n行の並びが、控え番号の順と違います/);
    expect(plan.rows.map((r) => [r.number, r.state, r.choices])).toEqual([
      ['H-002', 'fix', []],
      ['H-002', 'fix', []],
      ['H-003', 'ready', ['import', 'same', 'skip']],
      ['', 'fix', []],
    ]);
  });
});

describe('each kind of row', () => {
  it('a spending, an income with a 発生日 and a move become transactions with their 控え番号', async () => {
    const b = await backupApp();
    b.type(1, spending());
    b.type(2, spending({ date: '2026-12-11', way: '入金', account: '普通預金', category: '出展料', amount: 5_000, memo: '合成の出展料', accrualDate: '2026-11-30' }));
    b.type(3, spending({ date: '2026-12-12', way: '振替', account: '普通預金', category: '現金', amount: 10_000, memo: '小口現金の補充' }));
    const plan = await b.read();
    const res = ok(await b.take(plan, [1, 2, 3].map((n) => ({ number: `H-00${n}`, choice: 'import' }))));
    expect(res.notice).toContain('3 行を帳簿に取り込みました');
    expect(res.plan.rows.map((r) => r.state)).toEqual(['taken', 'taken', 'taken']);
    const txs = res.plan.rows.map((r) => b.ledger.tx(r.done!.tx!.id)!);
    expect(txs[0]).toMatchObject({ kind: 'expense', date: '2026-12-10', accrualDate: '2026-12-10', amountYen: 1_200, accountId: b.id('現金'), categoryId: b.id('消耗品費'), memo: '合成の養生テープ', counterparty: '合成商店', department: '', source: 'manual', createdBy: EDITOR });
    expect(txs[1]).toMatchObject({ kind: 'income', date: '2026-12-11', accrualDate: '2026-11-30', amountYen: 5_000 });
    expect(txs[2]).toMatchObject({ kind: 'move', accountId: b.id('普通預金'), toAccountId: b.id('現金'), categoryId: null, amountYen: 10_000 });
    expect(txs.map((t) => t.sourceRef)).toEqual([1, 2, 3].map((n) => expect.stringMatching(new RegExp(`^backup-2026-[0-9a-f]{6}:H-00${n}$`))));
    // The history says which row became which transaction.
    const history = b.books.db.prepare("SELECT detail_json AS detail FROM history WHERE action='backup_imported'").all() as { detail: string }[];
    expect(history).toHaveLength(1);
    expect(JSON.parse(history[0]!.detail)).toMatchObject({ imported: 3, rows: txs.map((t, i) => `H-00${i + 1}→${t.number}`).join('、') });
  });

  it('a long 摘要 comes in whole; one too long for the book is said on its row, never cut (2026-12-31)', async () => {
    const b = await backupApp();
    const long = '合成の長い摘要'.repeat(200);
    b.type(1, spending({ memo: long }));
    const res = ok(await b.take(await b.read(), [{ number: 'H-001', choice: 'import' }]));
    expect(b.ledger.tx(res.plan.rows[0]!.done!.tx!.id)!.memo).toBe(long);
    b.type(2, spending({ amount: 3_400, memo: 'あ'.repeat(2_001) }));
    const plan = await b.read();
    expect(b.row(plan, 2).written.memo).toHaveLength(2_001);
    expect(b.row(plan, 2)).toMatchObject({ state: 'fix', selected: false, message: expect.stringMatching(/摘要は 2,?000 ?文字/) });
    expect((await b.take(plan, [{ number: 'H-002', choice: 'import' }])).status).toBe(422);
  });

  it('an account with a 表示名 is chosen with its bank in front; a row that still has the name before that is said, not guessed', async () => {
    const b = await backupApp();
    const main = b.books.createAccount({ name: '普通預金', sub: 'ごうせい銀行 本店営業部 _01', kind: 'asset', group: '現金及び預金', money: true, label: 'メインの口座', taxClass: '対象外', active: true }, EDITOR, W.now).id;
    setOpening(b.ledger, main, '2026-01-01', 100_000, 0, '', W);
    await b.write();
    b.type(1, spending({ account: 'ごうせい銀行 メインの口座' }));
    b.type(2, spending({ date: '2026-12-12', way: '振替', account: '現金', category: 'ごうせい銀行 メインの口座', amount: 10_000, memo: '合成の預け入れ' }));
    b.type(3, spending({ account: 'メインの口座', memo: '合成の封筒' }));
    const plan = await b.read();
    expect(plan.rows.map((r) => r.state)).toEqual(['ready', 'ready', 'fix']);
    expect(b.row(plan, 3).message).toContain('口座を一覧から選んでください');
    const res = ok(await b.take(plan, [1, 2].map((n) => ({ number: `H-00${n}`, choice: 'import' }))));
    const txs = [1, 2].map((n) => b.ledger.tx(b.row(res.plan, n).done!.tx!.id)!);
    expect(txs[0]).toMatchObject({ kind: 'expense', accountId: main, amountYen: 1_200 });
    expect(txs[1]).toMatchObject({ kind: 'move', accountId: b.id('現金'), toAccountId: main, amountYen: 10_000 });
  });

  it('cash goes through 現金（金庫） and keeps the second check without a named witness', async () => {
    const b = await backupApp({ features: { cash: true } });
    b.books.setSetting('cash.checkYen', 10_000);
    b.type(1, spending());
    b.type(2, spending({ amount: 12_000, memo: '合成の大きい出金', accrualDate: '2026-11-30' }));
    const plan = await b.read();
    expect(plan.checkYen).toBe(10_000);
    expect(plan.people.map((p) => p.id)).toContain(VIEWER);
    expect(plan.people.map((p) => p.id)).not.toContain(EDITOR);
    expect([b.row(plan, 1).witness, b.row(plan, 2).witness]).toEqual(['optional', 'optional']);
    const rows = [{ number: 'H-001', choice: 'import' }, { number: 'H-002', choice: 'import' }];
    const before = counts(b);
    expect((await b.take(plan, [{ ...rows[1]!, witnessId: EDITOR }])).json.message).toBe('H-002：立ち会った人に自分は選べません。');
    expect((await b.take(plan, [{ ...rows[1]!, witnessId: 'u-editor-a' }])).status).toBe(422);
    expect(counts(b)).toEqual(before);
    const res = ok(await b.take(plan, rows));
    const tx = b.ledger.tx(b.row(res.plan, 2).done!.tx!.id)!;
    expect(tx).toMatchObject({ source: 'cash', amountYen: 12_000, accrualDate: '2026-11-30' });
    const entry = b.books.db.prepare('SELECT * FROM cash_entries WHERE tx_id=?').get(tx.id) as { witness_id: string | null; needs_check: number };
    expect(entry).toMatchObject({ witness_id: null, needs_check: 1 });
    expect((b.books.db.prepare("SELECT detail_json AS detail FROM history WHERE action='cash_entered' ORDER BY id DESC LIMIT 1").get() as { detail: string }).detail).toContain('"backup":"H-002"');
  });

  it('a claim is paid back whole, by another than its member', async () => {
    const b = await backupApp();
    const other = b.claim({ id: VIEWER, name: '合成 太郎' }, 3_400);
    const own = b.claim({ id: EDITOR, name: '合成 会計' }, 5_600);
    const waiting = b.claim({ id: VIEWER, name: '合成 太郎' }, 7_800, false);
    const refund = (n: number, settles: string, amount: number) => b.type(n, spending({ account: '普通預金', category: null, memo: '立替の返金', settles, amount }));
    refund(1, other.number, 3_400);
    refund(2, own.number, 5_600);
    refund(3, waiting.number, 7_800);
    refund(4, other.number, 3_400);
    const plan = await b.read();
    expect(b.row(plan, 1)).toMatchObject({ state: 'ready', what: `立替 ${other.number}（合成 太郎さん・合成の参考書）の返金として登録します。` });
    expect(b.row(plan, 2)).toMatchObject({ state: 'other', selected: false, choices: ['same', 'skip'] });
    expect(b.row(plan, 2).message).toContain('ご自身の申請は取り込めません');
    expect(b.row(plan, 3)).toMatchObject({ state: 'screen', go: { section: 'claims-review' } });
    expect(b.row(plan, 4)).toMatchObject({ state: 'fix', message: '番号の残高より多い金額です（H-001 でも同じ番号を使っています）' });
    const res = ok(await b.take(plan, [{ number: 'H-001', choice: 'import' }]));
    expect(claimsStore(b.books).claim(other.row.id)).toMatchObject({ state: 'paid', paid_on: '2026-12-10' });
    expect(b.ledger.tx(b.row(res.plan, 1).done!.tx!.id)).toMatchObject({ source: 'claim', amountYen: 3_400, accountId: b.id('普通預金') });
    // Its number is settled now: the second row can only be the same money.
    expect(b.row(res.plan, 4)).toMatchObject({ state: 'similar', message: 'この未払は、もう清算済みです。同じお金なら、その取引と結び付けてください。', choices: ['same', 'skip'] });
    // The other member with 会計の確定 takes in the claim this one may not.
    const access = await b.call('u-admin', 'GET', '/api/payments/admin/access');
    expect((await b.call('u-admin', 'PUT', '/api/payments/admin/access', { expectedRevision: access.json.revision, userId: VIEWER, permission: 'accounting.confirm', on: true })).status).toBe(200);
    const theirs = await b.read(VIEWER);
    expect(b.row(theirs, 2)).toMatchObject({ state: 'ready' });
    ok(await b.take(theirs, [{ number: 'H-002', choice: 'import' }], VIEWER));
    expect(claimsStore(b.books).claim(own.row.id)).toMatchObject({ state: 'paid' });
  });

  it('a part of a claim is for its screen; 未収・未払 of the book’s own are settled, in part too', async () => {
    const b = await backupApp();
    const c = b.claim({ id: VIEWER, name: '合成 太郎' }, 3_400);
    const due = b.ledger.items().find((i) => i.ownerRef === 'demo-receivable-1')!;
    const owed = b.ledger.items().find((i) => i.ownerRef === 'demo-payable-1')!;
    // The numbers people pick are those the sheet offers.
    const offered = valuesOf(b.google.files.get(FILE)!, '未収・未払帳').flat().filter((v): v is string => typeof v === 'string');
    const numberOf = (tail: string) => offered.find((v) => v.toUpperCase().includes(tail.toUpperCase()))!;
    const dueNumber = numberOf(due.id.slice(-6)) ?? offered.find((v) => v.startsWith('未収-'))!;
    const owedNumber = numberOf(owed.id.slice(-6)) ?? offered.find((v) => v.startsWith('未払-'))!;
    b.type(1, spending({ account: '普通預金', category: null, memo: '立替の返金', settles: c.number, amount: 1_000 }));
    b.type(2, spending({ account: '普通預金', way: '入金', category: null, memo: '協賛金の残り', settles: dueNumber, amount: 15_000 }));
    b.type(3, spending({ category: '消耗品費', memo: '合成文具店への支払い', settles: owedNumber, amount: 2_400, accrualDate: '2026-12-10' }));
    b.type(4, spending({ way: '入金', category: null, settles: owedNumber }));
    b.type(5, spending({ way: '入金', account: '普通預金', category: null, settles: dueNumber, amount: 30_000 }));
    const plan = await b.read();
    expect(b.row(plan, 1)).toMatchObject({ state: 'screen', message: '立替の返金は、申請の全額（3,400円）でだけ登録できます。控えの金額を確認してください。' });
    expect(b.row(plan, 2)).toMatchObject({ state: 'ready' });
    expect(b.row(plan, 2).what).toContain('の一部（残り 40,000円 のうち 15,000円）を清算済みにします。');
    expect(b.row(plan, 3)).toMatchObject({ state: 'ready', notes: [expect.stringContaining('発生日は、番号の記録の')] });
    expect(b.row(plan, 4)).toMatchObject({ state: 'fix', message: '番号と入金・出金が合いません' });
    expect(b.row(plan, 5)).toMatchObject({ state: 'fix', message: '番号の残高より多い金額です（H-002 でも同じ番号を使っています）' });
    const res = ok(await b.take(plan, [{ number: 'H-002', choice: 'import' }, { number: 'H-003', choice: 'import' }]));
    expect(b.ledger.item(due.id)).toMatchObject({ openYen: 25_000 });
    expect(b.ledger.item(owed.id)).toMatchObject({ openYen: 0 });
    expect(b.ledger.tx(b.row(res.plan, 3).done!.tx!.id)).toMatchObject({ memo: '合成文具店への支払い', itemId: owed.id });
  });

  it('a payment planned is moved to the day and the account it was paid on', async () => {
    const b = await backupApp();
    const other = planned(b);
    const same = planned(b, { date: '2026-12-15', accrualDate: '2026-11-30', amountYen: 9_000, memo: '椅子の賃借' });
    b.type(1, spending({ date: '2026-12-18', account: '現金', category: null, memo: '机の賃借', settles: other.number, amount: 8_000 }));
    b.type(2, spending({ date: '2026-12-15', account: '普通預金', category: null, memo: '椅子の賃借', settles: same.number, amount: 9_000 }));
    b.type(3, spending({ date: '2026-12-18', account: '普通預金', category: null, settles: other.number, amount: 8_000 }));
    const plan = await b.read();
    expect(b.row(plan, 1)).toMatchObject({ state: 'ready', what: `予定の取引 ${other.number}（合成リース・机の賃借）を変更します：日付 2026/12/25 → 2026/12/18、口座 普通預金 → 現金、発生日 2026/12/25 → 2026/12/18` });
    expect(b.row(plan, 2)).toMatchObject({ state: 'ready', what: `予定の取引 ${same.number}（合成リース・椅子の賃借）のとおりなので、帳簿は変えずに結び付けます。` });
    expect(b.row(plan, 3)).toMatchObject({ state: 'fix', message: 'H-001 でも同じ番号を使っています' });
    const txs = b.ledger.txs().length;
    const res = ok(await b.take(plan, [{ number: 'H-001', choice: 'import' }, { number: 'H-002', choice: 'import' }]));
    expect(b.ledger.txs()).toHaveLength(txs);
    expect(b.ledger.tx(other.id)).toMatchObject({ date: '2026-12-18', accrualDate: '2026-12-18', accountId: b.id('現金'), amountYen: 8_000, categoryId: b.id('賃借料') });
    expect(b.ledger.tx(same.id)).toMatchObject({ date: '2026-12-15', accrualDate: '2026-11-30', version: same.version });
    expect(b.row(res.plan, 2)).toMatchObject({ state: 'taken', done: { result: 'same' } });
    // It is one row's for good, though its new day is still after the day it was put in.
    expect(b.row(res.plan, 3)).toMatchObject({ state: 'fix', message: `${other.number} は、控えの H-001 で取り込み済みです。番号を確認してください`, choices: ['same', 'skip'] });
    // Another amount than planned is for 取引の記帳・修正.
    const third = planned(b, { amountYen: 7_000, memo: '幕の賃借' });
    b.type(4, spending({ date: '2026-12-18', account: '普通預金', category: null, settles: third.number, amount: 6_500 }));
    expect(b.row(await b.read(), 4)).toMatchObject({ state: 'screen', go: { section: 'ledger' }, choices: ['same', 'skip'] });
  });

  it('an invoice is for the screen that ties the money to it, and the transaction made there is then the row’s', async () => {
    const b = await backupApp();
    const invoice = b.demo.payments.openInvoices().find((i) => i.org_name === '合成サークル「テスト」')!;
    b.type(1, spending({ way: '入金', account: '普通預金', category: null, memo: '出展料', settles: invoice.number, amount: 5_000 }));
    expect(b.row(await b.read(), 1)).toMatchObject({ state: 'screen', go: { section: 'payments' }, choices: ['same', 'skip'] });
    b.switches({ statements: true });
    const plan = await b.read();
    expect(b.row(plan, 1)).toMatchObject({ state: 'screen', go: { section: 'accounts' } });
    const tx = createTx(b.ledger, { kind: 'income', date: '2026-12-10', accrualDate: '2026-12-10', amountYen: 5_000, accountId: b.id('普通預金'), toAccountId: null, categoryId: b.id('出展料'), toCategoryId: null, counterparty: '合成サークル「テスト」', memo: '出展料', department: '', source: 'manual', sourceRef: null }, W);
    const again = await b.read();
    expect(b.row(again, 1).similar.map((t) => t.number)).toEqual([tx.number]);
    expect(b.row(ok(await b.take(again, [{ number: 'H-001', choice: 'same', tx: tx.number }])).plan, 1)).toMatchObject({ state: 'taken', done: { result: 'same', tx: { number: tx.number } } });
  });
});

describe('days the book does not take', () => {
  it('a closed month, a 発生日 in one, and a day before the account begins are said, with the way out', async () => {
    const b = await backupApp({ features: { 'month-close': true } });
    const { setClosedThrough } = await import('../../src/server/books/ledger/index.js');
    setClosedThrough(b.ledger, '2026-11-30', '合成の締め', { actor: EDITOR, now: W.now });
    b.type(1, spending({ date: '2026-11-20' }));
    b.type(2, spending({ accrualDate: '2026-11-20' }));
    b.type(3, spending({ date: '2025-12-20' }));
    b.type(4, spending({ amount: 1_300 }));
    const plan = await b.read();
    expect(b.row(plan, 1)).toMatchObject({ state: 'fix', go: { section: 'month-close' }, message: expect.stringContaining('締めた月の日付です（2026/11/30 まで締めています）') });
    expect(b.row(plan, 2)).toMatchObject({ state: 'fix', message: expect.stringContaining('発生日が締めた月の日付です') });
    expect(b.row(plan, 3).state).toBe('fix');
    expect(b.row(plan, 4).state).toBe('ready');
  });
});

describe('a row that may be in the book already', () => {
  it('is not chosen, and is taken in as another or told to be the same', async () => {
    const b = await backupApp();
    const tx = createTx(b.ledger, { kind: 'expense', date: '2026-12-08', accrualDate: '2026-12-08', amountYen: 1_200, accountId: b.id('現金'), toAccountId: null, categoryId: b.id('雑費'), toCategoryId: null, counterparty: '', memo: '合成の先に入れた分', department: '', source: 'manual', sourceRef: null }, W);
    b.type(1, spending());
    b.type(2, spending({ date: '2026-12-12' }));
    b.type(3, spending({ date: '2026-12-11' }));
    b.type(4, spending({ way: '入金', category: '雑収入', memo: '向きが違う' }));
    const plan = await b.read();
    expect(b.row(plan, 1)).toMatchObject({ state: 'similar', selected: false, similar: [{ number: tx.number }], choices: ['import', 'same', 'skip'] });
    // Four days off, and the other way: not the same money.
    expect(b.row(plan, 2)).toMatchObject({ state: 'ready', similar: [] });
    expect(b.row(plan, 4)).toMatchObject({ state: 'ready', similar: [] });
    // One transaction is one row's.
    const both = await b.take(plan, [{ number: 'H-001', choice: 'same', tx: tx.number }, { number: 'H-003', choice: 'same', tx: tx.number }]);
    expect(both.status).toBe(422);
    expect(both.json.message).toContain(`H-003：${tx.number} は、控えの H-001 と結び付いています。`);
    expect(counts(b).rows).toBe(0);
    for (const [number, why] of [['', '選ぶか、入力'], ['T-2026-999999', '帳簿にありません'], ['なし', '帳簿にありません']] as const) expect((await b.take(plan, [{ number: 'H-001', choice: 'same', tx: number }])).json.message).toContain(why);
    expect((await b.take(plan, [{ number: 'H-004', choice: 'same', tx: tx.number }])).json.message).toContain('この行の口座の入金・出金と合いません');
    const other = createTx(b.ledger, { kind: 'expense', date: '2026-10-08', accrualDate: '2026-10-08', amountYen: 900, accountId: b.id('現金'), toAccountId: null, categoryId: b.id('雑費'), toCategoryId: null, counterparty: '', memo: '合成の別の出金', department: '', source: 'manual', sourceRef: null }, W);
    expect((await b.take(plan, [{ number: 'H-001', choice: 'same', tx: other.number }])).json.message).toContain(`${other.number} の金額（900円）が、控えの金額（1,200円）と違います`);
    ok(await b.take(plan, [{ number: 'H-001', choice: 'same', tx: tx.number }]));
    const next = await b.read();
    expect(b.row(next, 1).state).toBe('taken');
    expect(b.row(next, 3)).toMatchObject({ state: 'ready', similar: [] });
  });
});

describe('the same money written twice on the sheet', () => {
  it('the same words wait for a choice, before and after the first is in the book; other words are only said', async () => {
    const b = await backupApp();
    b.type(1, spending({ receipt: '有' }));
    b.type(2, spending({ writer: '合成 別の人' }));
    b.type(3, spending({ memo: '合成の別の買い物' }));
    b.type(4, spending({ way: '振替', category: '普通預金' }));
    b.type(5, spending({ way: '振替', category: '普通預金', memo: '合成の二度目の預け入れ' }));
    let plan = await b.read();
    expect(b.row(plan, 1)).toMatchObject({ state: 'ready', selected: true, notes: [] });
    const twin = { state: 'similar', selected: false, choices: ['import', 'same', 'skip'], message: expect.stringContaining('控えの H-001 と同じ内容です。同じお金を 2 回書いたのなら、「取り込まない」') };
    expect(b.row(plan, 2)).toMatchObject(twin);
    expect(b.row(plan, 3)).toMatchObject({ state: 'ready', selected: true, notes: [expect.stringContaining('同じ日付・口座・金額の行が、控えにほかにもあります（H-001・H-002）')] });
    expect(b.row(plan, 4)).toMatchObject({ notes: [] });
    expect(b.row(plan, 5)).toMatchObject({ notes: [expect.stringContaining('（H-004）')] });
    plan = ok(await b.take(plan, [{ number: 'H-001', choice: 'import' }])).plan;
    expect(b.row(plan, 2)).toMatchObject(twin);
    // Another purchase after all: a choice puts it in.
    plan = ok(await b.take(plan, [{ number: 'H-002', choice: 'import' }])).plan;
    expect(b.row(plan, 2).state).toBe('taken');
    // Of a row that was left out nothing is held against the others.
    b.type(6, spending({ memo: '合成の消す行' }));
    ok(await b.take(await b.read(), [{ number: 'H-006', choice: 'skip', reason: '合成の練習' }]));
    b.type(7, spending({ memo: '合成の消す行' }));
    expect(b.row(await b.read(), 7)).toMatchObject({ state: 'ready' });
  });

  it('a row that lacks a word is still held against the transaction it is said to be', async () => {
    const b = await backupApp();
    const made = (over: object) => createTx(b.ledger, { kind: 'expense', date: '2026-12-10', accrualDate: '2026-12-10', amountYen: 1_200, accountId: b.id('現金'), toAccountId: null, categoryId: b.id('雑費'), toCategoryId: null, counterparty: '', memo: '合成の先に入れた分', department: '', source: 'manual', sourceRef: null, ...over }, W);
    const [right, otherYen, otherWay] = [made({}), made({ amountYen: 900 }), made({ kind: 'income', categoryId: b.id('雑収入') })];
    b.type(1, spending({ writer: null }));
    b.type(2, spending({ date: null }));
    b.type(3, spending({ account: '合成の無い口座' }));
    const plan = await b.read();
    expect(b.row(plan, 1)).toMatchObject({ state: 'fix', similar: [{ number: right.number }] });
    const told = async (n: string, tx: string) => (await b.take(plan, [{ number: n, choice: 'same', tx }])).json.message;
    for (const n of ['H-001', 'H-002']) {
      expect(await told(n, otherYen.number)).toContain('控えの金額（1,200円）と違います');
      expect(await told(n, otherWay.number)).toContain('入金・出金と合いません');
    }
    expect(await told('H-003', otherYen.number)).toContain('控えの金額（1,200円）と違います');
    ok(await b.take(plan, [{ number: 'H-001', choice: 'same', tx: right.number }]));
  });

  it('what is in the book from another year’s 控え is said on this one', async () => {
    const b = await backupApp();
    const tx = createTx(b.ledger, { kind: 'expense', date: '2026-12-09', accrualDate: '2026-12-09', amountYen: 1_200, accountId: b.id('現金'), toAccountId: null, categoryId: b.id('雑費'), toCategoryId: null, counterparty: '', memo: '合成の別の控えの分', department: '', source: 'manual', sourceRef: null }, W);
    saveBackupRow(b.books, { file: 'synthetic_spreadsheet_id_backup_2027', number: 'H-004', content: NOTHING_WRITTEN, result: 'imported', txId: tx.id, reason: '', at: W.now, actorId: EDITOR });
    b.type(1, spending());
    expect(b.row(await b.read(), 1)).toMatchObject({ state: 'similar', selected: false, message: expect.stringContaining(`ほかの控えの H-004（帳簿の ${tx.number}）として取り込み済みのお金と、同じに見えます`) });
  });
});

describe('again', () => {
  it('the same sheet taken in twice adds nothing, and a row written over since is said', async () => {
    const b = await backupApp();
    b.type(1, spending());
    b.type(2, spending({ amount: 2_000, memo: '合成の二つ目' }));
    const plan = await b.read();
    const rows = [{ number: 'H-001', choice: 'import' }, { number: 'H-002', choice: 'import' }];
    const first = ok(await b.take(plan, rows));
    const after = counts(b);
    // The same click again: the sheet and the book are not those of that reading.
    expect((await b.take(plan, rows)).status).toBe(409);
    expect((await b.take(first.plan, rows)).status).toBe(422);
    expect(counts(b)).toEqual(after);
    const tx = first.plan.rows[0]!.done!.tx!;
    b.type(1, { amount: 1_500 });
    const changed = await b.read();
    expect(b.row(changed, 1)).toMatchObject({ state: 'changed', choices: ['keep'], selected: false, done: { before: { amount: 1_200 } } });
    ok(await b.take(changed, [{ number: 'H-001', choice: 'keep' }]));
    expect(b.row(await b.read(), 1)).toMatchObject({ state: 'taken', written: { amount: 1_500 } });
    expect(b.ledger.tx(tx.id)!.amountYen).toBe(1_200);
    // Emptied: still said, the book as it is.
    b.type(2, Object.fromEntries(Object.keys(spending()).map((k) => [k, null])));
    expect(b.row(await b.read(), 2)).toMatchObject({ state: 'changed', message: expect.stringContaining('中身が消されています') });
  });

  it('a row cut and pasted at another number after it was taken in does not come in twice by itself', async () => {
    const b = await backupApp();
    b.type(1, spending());
    ok(await b.take(await b.read(), [{ number: 'H-001', choice: 'import' }]));
    const { number } = b.ledger.liveTxs().at(-1)!;
    b.type(2, spending());
    b.type(1, Object.fromEntries(Object.keys(spending()).map((k) => [k, null])));
    let plan = await b.read();
    const said = { state: 'similar', selected: false, message: expect.stringContaining(`H-001（帳簿の ${number}）として取り込み済みのお金と、同じに見えます。行を移しただけか、2 回書いたのなら、「取り込まない」`) };
    expect(b.row(plan, 2)).toMatchObject(said);
    // Still so when the emptied row was seen first, and when a word was put right on the way.
    ok(await b.take(plan, [{ number: 'H-001', choice: 'keep' }]));
    b.type(2, { memo: '合成の養生テープ 2 本' });
    plan = await b.read();
    expect(b.row(plan, 2)).toMatchObject(said);
    ok(await b.take(plan, [{ number: 'H-002', choice: 'skip', reason: 'H-001 から移した行' }]));
    expect(b.ledger.liveTxs().at(-1)!.number).toBe(number);
    expect(b.row(await b.read(), 2)).toMatchObject({ state: 'skipped' });
  });

  it('a transaction withdrawn since: taken in again, or left out', async () => {
    const b = await backupApp();
    b.type(1, spending());
    const first = ok(await b.take(await b.read(), [{ number: 'H-001', choice: 'import' }]));
    const tx = b.ledger.tx(first.plan.rows[0]!.done!.tx!.id)!;
    voidTx(b.ledger, tx.id, tx.version, '入力の誤り（合成）', W);
    const plan = await b.read();
    expect(b.row(plan, 1)).toMatchObject({ state: 'voided', selected: false, choices: ['import', 'same', 'skip'] });
    const again = ok(await b.take(plan, [{ number: 'H-001', choice: 'import' }]));
    const second = b.row(again.plan, 1).done!.tx!;
    expect(second.id).not.toBe(tx.id);
    expect(txList(b.ledger, { from: '2026-12-10', to: '2026-12-10', accountId: b.id('現金') }).map((t) => t.id)).toEqual([second.id]);
  });

  it('a row left out keeps its reason, and can be taken in after all', async () => {
    const b = await backupApp();
    b.type(1, spending());
    b.type(2, spending({ memo: '理由を残さない合成の行' }));
    const plan = await b.read();
    const res = ok(await b.take(plan, [{ number: 'H-001', choice: 'skip', reason: '練習で書いた行' }, { number: 'H-002', choice: 'skip' }]));
    expect(b.row(res.plan, 1)).toMatchObject({ state: 'skipped', selected: false, done: { reason: '練習で書いた行', tx: null } });
    expect(b.row(res.plan, 2)).toMatchObject({ state: 'skipped', selected: false, done: { reason: '', tx: null } });
    b.type(1, { amount: 1_500 });
    const next = await b.read();
    expect(b.row(next, 1)).toMatchObject({ state: 'ready', selected: false, notes: [expect.stringContaining('前は「取り込まない」にしていました（練習で書いた行）')] });
    ok(await b.take(next, [{ number: 'H-001', choice: 'import' }]));
    expect(b.row(await b.read(), 1).state).toBe('taken');
  });
});

describe('all or none', () => {
  it('one row that does not go in leaves every row out', async () => {
    const b = await backupApp({ features: { cash: true } });
    b.books.setSetting('cash.checkYen', 10_000);
    b.type(1, spending());
    b.type(2, spending({ amount: 20_000 }));
    b.type(3, spending({ amount: 3_000, memo: '合成の三つ目' }));
    const plan = await b.read();
    const before = counts(b);
    const res = await b.take(plan, [{ number: 'H-001', choice: 'import' }, { number: 'H-003', choice: 'import' }, { number: 'H-002', choice: 'import', witnessId: EDITOR }]);
    expect(res.status).toBe(422);
    expect(counts(b)).toEqual(before);
    expect((await b.read()).rows.map((r) => r.state)).toEqual(['ready', 'ready', 'ready']);
  });

  it('stops when the sheet or the book changed after the reading', async () => {
    const b = await backupApp();
    b.type(1, spending());
    const plan = await b.read();
    b.type(1, { amount: 1_300 });
    expect((await b.take(plan, [{ number: 'H-001', choice: 'import' }])).status).toBe(409);
    const second = await b.read();
    createTx(b.ledger, { kind: 'expense', date: '2026-12-10', accrualDate: '2026-12-10', amountYen: 1_300, accountId: b.id('現金'), toAccountId: null, categoryId: b.id('雑費'), toCategoryId: null, counterparty: '', memo: '合成', department: '', source: 'manual', sourceRef: null }, W);
    const res = await b.take(second, [{ number: 'H-001', choice: 'import' }]);
    expect([res.status, res.json.message]).toEqual([409, '読み込んだあとに、控えか帳簿が変わりました。何も取り込んでいません。再読み込みして、内容を確認してください。']);
    expect(counts(b).rows).toBe(0);
  });
});
