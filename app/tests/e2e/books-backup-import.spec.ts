import { mkdirSync } from 'node:fs';
import type { APIRequestContext, Page } from '@playwright/test';
import type { BackupImportView, BackupPlan, BackupRowView, BackupWritten } from '../../src/shared/books-backup.js';
import { expect, loginAs, openBooksSection, openTab, test } from './fixtures.js';

// 控えの取り込み (2026-12-26) on the demo after the switch to the single-entry book (版 '2'). The demo has no key for
// spreadsheets, so its own answer says what is missing; the rest is shown with answers made here that keep what the
// screen sends. The book is not written, and the switches are put back as they were.

test.use({ server: 'ledger' });

const SWITCHES = ['books-master-sheet', 'books-backup-import'];
const SHOTS = '.tmp/books-backup-import';
const EDITOR = 'u-editor-c';

async function setSwitches(playwright: { request: { newContext: (o: { baseURL: string }) => Promise<APIRequestContext> } }, baseURL: string, enabled: boolean) {
  const ctx = await playwright.request.newContext({ baseURL });
  expect((await ctx.post('/api/session', { data: { userId: EDITOR } })).ok()).toBe(true);
  for (const key of SWITCHES) {
    const f = await (await ctx.get('/api/books/features')).json();
    if (f.features.find((x: { key: string; enabled: boolean }) => x.key === key)?.enabled !== enabled) {
      expect((await ctx.put('/api/books/features', { data: { expectedVersion: f.version, key, enabled } })).ok()).toBe(true);
    }
  }
  await ctx.dispose();
}
test.beforeEach(async ({ playwright, baseURL }) => setSwitches(playwright, baseURL!, true));
test.afterEach(async ({ playwright, baseURL }) => setSwitches(playwright, baseURL!, false));

const written = (over: Partial<BackupWritten> = {}): BackupWritten => ({ date: '2026-12-10', way: '出金', account: '現金', category: '消耗品費', amount: 1_200, memo: '合成の養生テープ', counterparty: '合成商店', settles: '', accrualDate: '', receipt: '', writer: '合成 記帳', ...over });
const row = (n: number, over: Partial<BackupRowView> = {}): BackupRowView => ({
  number: `H-${String(n).padStart(3, '0')}`,
  sheetRow: n + 2,
  written: written(),
  state: 'ready',
  selected: (over.state ?? 'ready') === 'ready',
  what: '新しい取引として登録します。',
  message: null,
  notes: [],
  go: null,
  choices: ['import', 'same', 'skip'],
  similar: [],
  witness: 'none',
  done: null,
  ...over,
});
const tx = (number: string, over = {}) => ({ id: `tx-${number}`, number, date: '2026-12-09', amountYen: 2_000, title: '現金・雑費', counterparty: '', memo: '合成の先に入れた分', sourceLabel: '手で記帳', ...over });
const ROWS: BackupRowView[] = [
  row(1),
  row(2, { written: written({ way: '出金', amount: 120_000, memo: '合成の会場費', category: '賃借料' }), what: '現金の出し入れとして登録します。', witness: 'optional', notes: ['100,000円以上なので、ほかの人の確認を待つ記録になります。'] }),
  row(3, { written: written({ amount: 2_000, memo: '合成の文具' }), state: 'similar', message: '日付・口座・金額が近い取引が帳簿にあります。同じお金なら、その取引と結び付けてください。', similar: [tx('T-2026-000101')] }),
  row(4, { written: written({ category: '', memo: '', amount: '千円ぐらい' }), state: 'fix', what: null, message: '金額を 1 以上の整数で書いてください', choices: ['same', 'skip'] }),
  row(5, { written: written({ way: '入金', account: '普通預金', category: '', settles: 'S-2026-002', amount: 5_000, memo: '合成の出展料' }), state: 'screen', what: null, message: '請求 S-2026-002（合成サークル）の入金は、「請求管理」でこの請求を開いて登録します。登録したら、その取引と結び付けてください。', go: { section: 'payments', label: '請求管理' }, choices: ['same', 'skip'] }),
  row(6, { written: written({ amount: 1_500 }), state: 'changed', what: null, message: '取り込んだあとに書き換えられています。帳簿の T-2026-000090 は、取り込んだときのままです。', choices: ['keep'], done: { result: 'imported', tx: { id: 'tx-90', number: 'T-2026-000090' }, at: '2026-12-19T02:00:00.000Z', byName: '合成 会計', reason: '', before: written() } }),
  row(7, { written: written({ way: '振替', account: '普通預金', category: '現金', amount: 30_000, memo: '小口現金の補充' }), what: '口座の移動として登録します。' }),
];
const FILE_URL = 'https://docs.google.com/spreadsheets/d/synthetic_spreadsheet_id_backup_2026/edit';
const planOf = (rows: BackupRowView[], token = 'a'.repeat(64)): BackupPlan => ({ fiscalYear: 2026, url: FILE_URL, readAt: '2026-12-20T03:00:00.000Z', token, rows, notes: ['控え番号が抜けています（H-009）。行を消した可能性があります。書いてあった記帳は、スプレッドシートの［ファイル］›［変更履歴］で確認してください。'], people: [{ id: 'u-viewer-b', name: '合成 立会' }], checkYen: 100_000 });
const viewOf = (left: number | null, more: Partial<BackupImportView> = {}): BackupImportView => ({ unready: null, defaultYear: 2026, files: [{ fiscalYear: 2026, url: FILE_URL, lastRead: left === null ? null : { at: '2026-12-20T03:00:00.000Z', byName: '合成 会計', left, rows: ROWS.length }, receipts: left === 0 ? [{ number: 'H-001', tx: tx('T-2026-000110', { amountYen: 1_200 }) }] : [] }], ...more });

/** The answers from here on. `sent`: what the screen asked to be registered. */
async function answer(page: Page, register?: (body: { rows: { number: string; choice: string }[]; token: string }) => { status: number; json: unknown } | null) {
  const sent: { rows: { number: string; choice: string }[]; token: string }[] = [];
  const state = { plan: planOf(ROWS), reads: 0 };
  await page.route('**/api/books/backup-import**', async (route) => {
    const request = route.request();
    if (request.method() === 'GET') return route.fulfill({ json: viewOf(state.reads > 0 ? 6 : null) });
    if (request.url().endsWith('/read')) {
      state.reads += 1;
      return route.fulfill({ json: { plan: state.plan, view: viewOf(6) } });
    }
    const body = request.postDataJSON();
    sent.push(body);
    const other = register?.(body);
    if (other) return route.fulfill(other);
    const chosen = new Map(body.rows.map((r: { number: string; choice: string }) => [r.number, r.choice]));
    const rows = state.plan.rows.map((r) => (chosen.has(r.number) ? { ...r, state: chosen.get(r.number) === 'skip' ? ('skipped' as const) : ('taken' as const), selected: false, what: null, message: null, notes: [], go: null, choices: [], similar: [], done: { result: chosen.get(r.number) === 'skip' ? ('skipped' as const) : ('imported' as const), tx: chosen.get(r.number) === 'skip' ? null : { id: 'tx-new', number: 'T-2026-000120' }, at: '2026-12-20T03:10:00.000Z', byName: '合成 会計', reason: '練習', before: null } } : r));
    state.plan = planOf(rows, 'b'.repeat(64));
    return route.fulfill({ json: { notice: `${chosen.size} 行を帳簿に取り込みました。`, plan: state.plan, view: viewOf(0) } });
  });
  return { sent, state };
}
async function open(page: Page) {
  await loginAs(page, EDITOR);
  await openTab(page, 'books');
  await openBooksSection(page, 'backup-import');
  await expect(page.getByTestId('books-backup-import')).toBeVisible();
}
const shot = async (page: Page, name: string) => {
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true });
};

test('says what is missing, and opens the settings there', async ({ page }) => {
  await open(page);
  await expect(page.getByTestId('backup-unready')).toContainText('システム課に依頼してください');
  await expect(page.getByTestId('backup-read')).toHaveCount(0);
  await page.route('**/api/books/backup-import', (route) => route.fulfill({ json: { unready: '会計設定 › 外部連携で、控えのスプレッドシートを指定してください。', files: [], defaultYear: null } }));
  await page.reload();
  await page.getByRole('link', { name: '会計設定を開く' }).click();
  await expect(page.getByTestId('master-files')).toBeVisible();
});

test('reads, shows what needs a look first, says what is missing at its row, and registers what was chosen', async ({ page }) => {
  const { sent } = await answer(page);
  await open(page);
  await expect(page.getByTestId('backup-last')).toHaveText('まだ読み込んでいません。');
  await page.getByTestId('backup-read').click();
  await expect(page.getByTestId('backup-counts')).toHaveText('確認が必要な行 4 ・ 取り込める行 3 ・ 処理済み 0');
  // The rows that fit are chosen already; the others wait.
  await expect(page.getByTestId('backup-choice-H-001')).toHaveValue('import');
  await expect(page.getByTestId('backup-choice-H-003')).toHaveValue('');
  // What it may be is there to compare before anything is chosen.
  await expect(page.getByTestId('backup-row-H-003').getByRole('list', { name: '帳簿にある似た取引' })).toContainText('T-2026-000101');
  await expect(page.getByTestId('backup-register')).toHaveText('3 行を帳簿に取り込む');
  await expect(page.getByTestId('backup-row-H-006')).toContainText('金額：1,200円 → 1,500円');
  await shot(page, 'read');
  // The one who watched may be named, and need not be.
  await page.getByTestId('backup-witness-H-002').selectOption('u-viewer-b');
  // A row tied to a transaction needs its number: said at the row, the cursor there.
  await page.getByTestId('backup-choice-H-004').selectOption('same');
  await page.getByTestId('backup-register').click();
  await expect(page.getByTestId('backup-missing')).toContainText('確認が必要な入力：H-004');
  await expect(page.getByTestId('backup-row-H-004').getByRole('alert')).toHaveText('結び付ける取引を選ぶか、伝票番号を入力してください。');
  await shot(page, 'missing');
  expect(sent).toEqual([]);
  // Of one transaction it may be, that one is chosen at once; another number may be typed.
  await page.getByTestId('backup-choice-H-003').selectOption('same');
  await expect(page.getByRole('radio', { name: /T-2026-000101/ })).toBeChecked();
  await page.getByTestId('backup-choice-H-004').selectOption('skip');
  await expect(page.getByTestId('backup-missing')).toHaveCount(0);
  await page.getByTestId('backup-reason-H-004').fill('練習で書いた行');
  await page.getByTestId('backup-choice-H-007').selectOption('');
  await expect(page.getByTestId('backup-register')).toHaveText('選んだ 4 行を登録');
  await expect(page.locator('.backup-bar')).toContainText('取り込む 2 行・結び付ける 1 行・取り込まない 1 行');
  await shot(page, 'chosen');
  await page.getByTestId('backup-register').click();
  await expect(page.getByTestId('backup-notice')).toContainText('4 行を帳簿に取り込みました');
  expect(sent).toEqual([
    {
      fiscalYear: 2026,
      token: 'a'.repeat(64),
      rows: [
        { number: 'H-001', choice: 'import' },
        { number: 'H-002', choice: 'import', witnessId: 'u-viewer-b' },
        { number: 'H-003', choice: 'same', tx: 'T-2026-000101' },
        { number: 'H-004', choice: 'skip', reason: '練習で書いた行' },
      ],
    },
  ]);
  // The one left for later is still there and still not chosen; the ones done are folded.
  await expect(page.getByTestId('backup-counts')).toHaveText('確認が必要な行 2 ・ 取り込める行 1 ・ 処理済み 4');
  await expect(page.getByTestId('backup-choice-H-007')).toHaveValue('');
  await expect(page.getByTestId('backup-register')).toBeDisabled();
  await page.getByText('処理済みの行（4）').click();
  await expect(page.getByTestId('backup-row-H-001')).toContainText('T-2026-000120');
  await expect(page.getByTestId('backup-receipts')).toContainText('T-2026-000110');
  await shot(page, 'registered');
});

test('a 控え that changed since is read again and nothing is lost; a refused row is said at the row', async ({ page }) => {
  let turn = 0;
  const { sent, state } = await answer(page, () => {
    turn += 1;
    if (turn === 1) {
      state.plan = planOf(ROWS.map((r) => (r.number === 'H-001' ? { ...r, written: written({ amount: 1_900 }) } : r)), 'c'.repeat(64));
      return { status: 409, json: { error: 'conflict', message: '読み込んだあとに、控えか帳簿が変わりました。何も取り込んでいません。再読み込みして、内容を確認してください。' } };
    }
    return turn === 2 ? { status: 422, json: { error: 'validation', message: 'H-002：立ち会った人に自分は選べません。', details: { row: 'H-002', field: 'witnessId' } } } : null;
  });
  await open(page);
  await page.getByTestId('backup-read').click();
  await page.getByTestId('backup-witness-H-002').selectOption('u-viewer-b');
  await page.getByTestId('backup-choice-H-004').selectOption('skip');
  await page.getByTestId('backup-reason-H-004').fill('練習で書いた行');
  await page.getByTestId('backup-register').click();
  await expect(page.getByTestId('backup-error')).toContainText('再読み込みしました。内容を確認して、もう一度登録してください。');
  expect(state.reads).toBe(2);
  await expect(page.getByTestId('backup-row-H-001')).toContainText('1,900円');
  await expect(page.getByTestId('backup-witness-H-002')).toHaveValue('u-viewer-b');
  await expect(page.getByTestId('backup-reason-H-004')).toHaveValue('練習で書いた行');
  await page.getByTestId('backup-register').click();
  await expect(page.getByTestId('backup-row-H-002').getByRole('alert')).toContainText('自分は選べません');
  await expect(page.getByTestId('backup-witness-H-002')).toBeFocused();
  expect(sent.map((s) => s.token[0])).toEqual(['a', 'c']);
});

test('the keyboard alone: choose, type, register', async ({ page }) => {
  const { sent } = await answer(page);
  await open(page);
  await page.getByTestId('backup-read').focus();
  await page.keyboard.press('Enter');
  // 取り込まない, without a reason (optional).
  await page.getByTestId('backup-choice-H-004').focus();
  await page.keyboard.press('End');
  await page.getByTestId('backup-choice-H-002').focus();
  await page.keyboard.press('Home');
  await page.getByTestId('backup-register').focus();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('backup-notice')).toBeVisible();
  expect(sent[0]!.rows.map((r) => [r.number, r.choice])).toEqual([['H-001', 'import'], ['H-004', 'skip'], ['H-007', 'import']]);
});

for (const [name, width, height, touch] of [
  ['phone', 375, 812, true],
  ['zoomed', 640, 480, false],
  ['desktop', 1280, 900, false],
] as const) {
  test.describe(name, () => {
    test.use({ viewport: { width, height }, hasTouch: touch, isMobile: touch });

    test('nothing scrolls sideways, and a finger can press every control', async ({ page }) => {
      const { state } = await answer(page);
      state.plan = planOf([...ROWS, row(8, { written: written({ memo: 'とても長い摘要'.repeat(20), counterparty: 'AVeryLongNameWithNoSpaces'.repeat(6) }) })]);
      await open(page);
      await page.getByTestId('backup-read').click();
      await page.getByTestId('backup-choice-H-003').selectOption('same');
      await page.getByTestId('backup-choice-H-004').selectOption('skip');
      await shot(page, name);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
      const small = await page.getByTestId('books-backup-import').evaluate((root) =>
        [...root.querySelectorAll('button, select, input[type=text], .backup-same-tx, .backup-row-go a, .backup-file > a, summary')]
          .filter((el) => {
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0 && r.height < 44;
          })
          .map((el) => el.outerHTML.slice(0, 100)),
      );
      expect(small).toEqual([]);
    });
  });
}
