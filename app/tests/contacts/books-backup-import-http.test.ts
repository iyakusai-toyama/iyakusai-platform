import { describe, expect, it, vi } from 'vitest';
import { RefundAccountsStore } from '../../src/server/books/claims/refund-store.js';
import { createTx } from '../../src/server/books/ledger/index.js';
import { saveLastRead } from '../../src/server/books/backup-import/store.js';
import { saveMasterFiles } from '../../src/server/books/master/files.js';
import { BACKUP_IMPORT_FEATURE, type BackupImportView } from '../../src/shared/books-backup.js';
import { MASTER_FEATURE } from '../../src/shared/books-master.js';
import { T0 } from '../helpers.js';
import { backupApp, EDITOR, FILE, IMPORT, MEMBER, spending, useDemoDir, VIEWER, type Backup } from './books-backup-import-app.js';
import { addFakeSheet, valuesOf } from './books-master-google.js';

// 控えの取り込み (2026-12-26) on its routes: who may, what it needs, what Google may answer, and what shows elsewhere
// after it (the count, 月次締め, the 控え itself).

vi.setConfig({ testTimeout: 60_000 });
useDemoDir();

const ENTRIES = '記帳';
const read = (b: Backup, persona = EDITOR, fiscalYear = 2026) => b.call(persona, 'POST', `${IMPORT}/read`, { fiscalYear });
const view = async (b: Backup) => (await b.call(EDITOR, 'GET', IMPORT)).json as BackupImportView;
const count = async (b: Backup, persona = EDITOR) => (await b.call(persona, 'GET', '/api/books/summary?fiscalYear=2026')).json.sectionCounts?.['backup-import'];
const W = { actor: EDITOR, now: '2026-12-19T01:00:00.000Z', by: 'manual' as const };

describe('who may, and what it needs', () => {
  it('does not exist while its switch is off, and is for 会計の確定 only', async () => {
    const b = await backupApp({ features: { [BACKUP_IMPORT_FEATURE]: false } });
    const body = { fiscalYear: 2026, token: '0'.repeat(64), rows: [{ number: 'H-001', choice: 'import' }] };
    const all = (persona: string) => Promise.all([b.call(persona, 'GET', IMPORT), b.call(persona, 'POST', `${IMPORT}/read`, { fiscalYear: 2026 }), b.call(persona, 'POST', IMPORT, body)]).then((r) => r.map((x) => x.status));
    expect(await all(EDITOR)).toEqual([404, 404, 404]);
    expect(b.google.reads).toEqual([]);
    b.switches({ [BACKUP_IMPORT_FEATURE]: true });
    expect(await all(VIEWER)).toEqual([403, 403, 403]);
    expect(await all(MEMBER)).toEqual([403, 403, 403]);
    expect(b.google.reads).toEqual([]);
    expect((await b.call(EDITOR, 'POST', IMPORT, { ...body, rows: [body.rows[0], body.rows[0]] })).status).toBe(422);
    expect((await b.call(EDITOR, 'POST', IMPORT, { ...body, rows: [] })).status).toBe(400);
    expect((await b.call(EDITOR, 'POST', IMPORT, { ...body, more: 1 })).status).toBe(400);
  });

  it('says what is missing: the key, the switch of the files, the file, the year', async () => {
    const noKey = await backupApp({ key: false });
    expect((await view(noKey)).unready).toContain('books-sheets.json');
    expect((await read(noKey)).json.message).toContain('books-sheets.json');
  });

  it('needs the files’ own switch and a 控え of a year that has begun', async () => {
    const b = await backupApp({ file: false });
    expect(await view(b)).toEqual({ unready: '会計設定 › 外部連携で、控えのスプレッドシートを指定してください。', files: [], defaultYear: null });
    saveMasterFiles(b.books, [2026, 2027].map((fiscalYear) => ({ kind: 'backup' as const, fiscalYear, spreadsheetId: fiscalYear === 2026 ? FILE : 'synthetic_spreadsheet_id_backup_2027', setAt: T0, setBy: EDITOR })), 2);
    expect(await view(b)).toMatchObject({ unready: null, defaultYear: 2026, files: [{ fiscalYear: 2026, lastRead: null }, { fiscalYear: 2027 }] });
    expect((await read(b, EDITOR, 2027)).json.message).toBe('2027年度はまだ始まっていません。');
    expect((await read(b, EDITOR, 2025)).json.message).toContain('2025年度の控えのファイルが指定されていません');
    // Never written by the app: there is no 「記帳」 of it.
    expect((await read(b)).json.message).toContain('まだ「記帳」のシートがありません');
    b.switches({ [MASTER_FEATURE]: false });
    expect((await view(b)).unready).toContain('「会計帳簿（原本・控え）」を有効に');
  });

  it('is for the single-entry book', async () => {
    const b = await backupApp({ version: '1' });
    expect((await view(b)).unready).toBe('単式の帳簿に切り替えたあとに使えます。');
  });
});

describe('what Google may answer', () => {
  it('a file not shared, too many calls, an error, a cut line: said for a reading, nothing kept', async () => {
    const b = await backupApp();
    b.type(1, spending());
    b.google.closed.add(FILE);
    expect((await read(b)).json.message).toBe('控えを読み込めませんでした：控えのスプレッドシートを開く権限がありません（サービスアカウントのアドレスを編集者として共有してください）。');
    b.google.closed.clear();
    for (const [answer, words] of [[429, '回数の上限'], [500, 'Google 側のエラー'], ['drop', 'Google に接続できませんでした']] as const) {
      b.google.failReads.push(answer, answer, answer, answer, answer);
      const res = await read(b);
      expect([res.status, res.json.message]).toEqual([422, expect.stringContaining(words)]);
      b.google.failReads.length = 0;
    }
    expect((await view(b)).files[0]!.lastRead).toBeNull();
    // Between the reading and the taking in: nothing goes in.
    const plan = await b.read();
    const txs = b.ledger.txs().length;
    b.google.failReads.push(500, 500, 500, 500, 500);
    expect((await b.take(plan, [{ number: 'H-001', choice: 'import' }])).status).toBe(422);
    expect(b.ledger.txs()).toHaveLength(txs);
  });

  it('a file given up, or the part turned off, while Google was asked: nothing goes in', async () => {
    const b = await backupApp();
    b.type(1, spending());
    const plan = await b.read();
    const txs = b.ledger.txs().length;
    b.google.atRead = () => b.switches({ [BACKUP_IMPORT_FEATURE]: false });
    expect((await b.take(plan, [{ number: 'H-001', choice: 'import' }])).status).toBe(404);
    b.switches({ [BACKUP_IMPORT_FEATURE]: true });
    b.google.atRead = () => saveMasterFiles(b.books, [{ kind: 'backup', fiscalYear: 2026, spreadsheetId: 'synthetic_spreadsheet_id_backup_other', setAt: T0, setBy: EDITOR }], 3);
    expect((await b.take(plan, [{ number: 'H-001', choice: 'import' }])).status).toBe(409);
    expect(b.ledger.txs()).toHaveLength(txs);
  });

  it('two people at once: the row goes in once', async () => {
    const b = await backupApp();
    b.type(1, spending());
    const plan = await b.read();
    const txs = b.ledger.txs().length;
    const both = await Promise.all([1, 2].map(() => b.take(plan, [{ number: 'H-001', choice: 'import' }])));
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(b.ledger.txs()).toHaveLength(txs + 1);
  });

  it('a sheet people named 「記帳」 in its place is not read', async () => {
    const b = await backupApp();
    const file = b.google.files.get(FILE)!;
    file.sheets.find((s) => s.title === ENTRIES)!.title = '前の記帳';
    addFakeSheet(file, ENTRIES);
    expect((await read(b)).json.message).toContain('基盤が作っていないシートがあります');
  });
});

describe('a member’s 返金先 saved for them', () => {
  it('the one who saved it does not take their refund in', async () => {
    const b = await backupApp({ features: { 'claims-refund': true } });
    const c = b.claim({ id: VIEWER, name: '合成 太郎' }, 3_400);
    b.type(1, spending({ account: '普通預金', category: null, memo: '立替の返金', settles: c.number, amount: 3_400 }));
    expect(b.row(await b.read(), 1).state).toBe('ready');
    const spy = vi.spyOn(RefundAccountsStore.prototype, 'proxiesOf').mockImplementation((id) => (id === VIEWER ? [EDITOR] : []));
    try {
      expect(b.row(await b.read(), 1)).toMatchObject({ state: 'other', message: expect.stringContaining('あなたが返金先を代わりに登録した人（合成 太郎さん）の申請です'), choices: ['same', 'skip'] });
    } finally {
      spy.mockRestore();
    }
  });
});

describe('a 立替 paid back while the app was down', () => {
  it('is told to its member once it is taken in, not when it is only read or left out', async () => {
    const b = await backupApp();
    const c = b.claim({ id: VIEWER, name: '合成 太郎' }, 3_400);
    const other = b.claim({ id: VIEWER, name: '合成 太郎' }, 2_200);
    b.type(1, spending({ account: '普通預金', category: null, memo: '立替の返金', settles: c.number, amount: 3_400 }));
    b.type(2, spending({ account: '普通預金', category: null, memo: '立替の返金', settles: other.number, amount: 2_200 }));
    const plan = await b.read();
    expect(b.told).toEqual([]);
    expect((await b.take(plan, [{ number: 'H-001', choice: 'import' }, { number: 'H-002', choice: 'skip', reason: '合成の理由' }])).status).toBe(200);
    expect(b.told.map((t) => [t.userIds, t.message.title, t.message.url])).toEqual([[[VIEWER], '立替が返金されました', `/#/books/claims?c=${c.row.id}`]]);
  });
});

describe('after it', () => {
  it('the count, the last reading and 「証憑」 say what is left', async () => {
    const b = await backupApp();
    expect(await count(b)).toBe(0);
    b.type(1, spending({ receipt: '有' }));
    b.type(2, spending({ amount: null }));
    b.type(3, spending({ amount: 3_000, receipt: '無' }));
    const plan = await b.read();
    expect(await count(b)).toBe(3);
    const res = await b.take(plan, [{ number: 'H-001', choice: 'import' }, { number: 'H-003', choice: 'import' }]);
    expect(res.status).toBe(200);
    expect(await count(b)).toBe(1);
    expect(res.json.view.files[0]).toMatchObject({ lastRead: { left: 1, rows: 3 }, receipts: [{ number: 'H-001', tx: { amountYen: 1_200, title: '現金・消耗品費' } }] });
    // Turned off, nothing of it shows.
    b.switches({ [BACKUP_IMPORT_FEATURE]: false });
    expect((await count(b)) ?? 0).toBe(0);
  });

  it('the 控え says what became of each row, and the figures of its next writing hold what went in once', async () => {
    const b = await backupApp();
    b.type(1, spending());
    b.type(2, spending({ amount: 2_000, memo: '合成の二つ目' }));
    const plan = await b.read();
    const res = await b.take(plan, [{ number: 'H-001', choice: 'import' }, { number: 'H-002', choice: 'skip', reason: '練習で書いた行' }]);
    await b.write();
    const results = JSON.stringify(valuesOf(b.google.files.get(FILE)!, '取り込み結果'));
    expect(results).toContain('H-001');
    expect(results).toContain(res.json.plan.rows[0]!.done!.tx!.number);
    expect(results).toContain('H-002');
    // What people wrote stays on 「記帳」.
    expect(valuesOf(b.google.files.get(FILE)!, ENTRIES).flat()).toContain('合成の二つ目');
    expect((await b.read()).rows.map((r) => r.state)).toEqual(['taken', 'skipped']);
  });

  it('月次締め says what is left, and closes all the same', async () => {
    const b = await backupApp({ features: { 'month-close': true, [BACKUP_IMPORT_FEATURE]: false } });
    const check = async (month: string) => {
      const res = await b.call(EDITOR, 'GET', `/api/books/ledger/month-close?month=${month}`);
      return (res.json.target.checks as { key: string; state: string; text: string; section: string | null }[]).find((c) => c.key === 'backup');
    };
    expect(await check('2026-11')).toBeUndefined();
    b.switches({ [BACKUP_IMPORT_FEATURE]: true });
    expect(await check('2026-11')).toMatchObject({ state: 'unknown', text: expect.stringContaining('2026年度の控えは、まだ読み込んでいません'), section: 'backup-import' });
    b.type(1, spending({ date: '2026-11-20' }));
    b.type(2, spending({ date: '2026-12-10', amount: 2_000 }));
    b.type(3, spending({ date: null, amount: 3_000 }));
    const plan = await b.read();
    expect(await check('2026-11')).toMatchObject({ state: 'unknown', text: expect.stringContaining('まだ取り込まれていません'), parts: [{ text: expect.stringMatching(/^2 件/) }] });
    expect((await b.take(plan, [{ number: 'H-001', choice: 'import' }, { number: 'H-003', choice: 'skip', reason: '日付の無い練習' }])).status).toBe(200);
    expect(await check('2026-11')).toMatchObject({ state: 'ok' });
    // The row of December waits: the month it is in is said, and a reading before a month's end is not the last word.
    b.setToday('2027-01-05T01:00:00.000Z');
    expect(await check('2026-12')).toMatchObject({ state: 'unknown', parts: [{ text: expect.stringMatching(/^1 件/) }] });
    expect((await b.take(await b.read(), [{ number: 'H-002', choice: 'import' }])).status).toBe(200);
    expect(await check('2026-12')).toMatchObject({ state: 'ok' });
    // The end of a year written on the next year's 控え; a row of it without a day is that year's.
    const next = 'synthetic_spreadsheet_id_backup_2027';
    saveMasterFiles(b.books, [2026, 2027].map((fiscalYear) => ({ kind: 'backup' as const, fiscalYear, spreadsheetId: fiscalYear === 2026 ? FILE : next, setAt: T0, setBy: EDITOR })), 4);
    saveLastRead(b.books, 2027, { spreadsheetId: next, at: '2027-01-04T01:00:00.000Z', by: EDITOR, rows: 3, left: ['2026-12-31', '2027-01-03', null] });
    expect(await check('2026-12')).toMatchObject({ state: 'unknown', parts: [{ name: '2027年度の控え', text: expect.stringMatching(/^1 件/) }] });
  });

  it('a payment planned is still planned before its day, and is in the book on it', async () => {
    const b = await backupApp();
    const tx = createTx(b.ledger, { kind: 'expense', date: '2026-12-25', accrualDate: '2026-12-25', amountYen: 8_000, accountId: b.id('普通預金'), toAccountId: null, categoryId: b.id('賃借料'), toCategoryId: null, counterparty: '合成リース', memo: '机の賃借', department: '', source: 'manual', sourceRef: null }, { ...W, now: '2026-12-01T01:00:00.000Z' });
    b.type(1, spending({ date: '2026-12-25', account: '普通預金', category: null, memo: '机の賃借', settles: tx.number, amount: 8_000 }));
    expect(b.row(await b.read(), 1)).toMatchObject({ state: 'fix', message: '日付が今日より後です。日付を確認してください' });
    b.setToday('2026-12-26T01:00:00.000Z');
    const plan = await b.read();
    expect(b.row(plan, 1)).toMatchObject({ state: 'ready', what: expect.stringContaining('帳簿は変えずに結び付けます') });
    expect((await b.take(plan, [{ number: 'H-001', choice: 'import' }])).status).toBe(200);
    expect(b.ledger.tx(tx.id)!.version).toBe(tx.version);
  });
});
