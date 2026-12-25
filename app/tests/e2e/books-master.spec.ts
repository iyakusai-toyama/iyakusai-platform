import { mkdirSync } from 'node:fs';
import type { APIRequestContext, Page } from '@playwright/test';
import type { MasterFilesView, MasterFileView, MasterKind, MissingMasterFile } from '../../src/shared/books-master.js';
import { expect, loginAs, openBooksSection, openTab, test } from './fixtures.js';

// 会計帳簿（原本・控え） in 会計設定 › 外部連携 (2026-12-25) on the demo after the switch to the single-entry book (版 '2'). The demo
// has no key for spreadsheets, so its own answer is 「サーバーの準備がまだです」; the rest is shown with an answer made here
// that keeps what the screen sends. The book is not written, and the switch is put back as it was.

test.use({ server: 'ledger' });

const SWITCH = 'books-master-sheet';
const SHOTS = '.tmp/books-master';
const EDITOR = 'u-editor-c';
const ACCOUNT = 'books-writer@synthetic-project.iam.gserviceaccount.com';
const ID = 'synthetic_spreadsheet_id_2026_a00000';

async function setSwitch(playwright: { request: { newContext: (o: { baseURL: string }) => Promise<APIRequestContext> } }, baseURL: string, enabled: boolean) {
  const ctx = await playwright.request.newContext({ baseURL });
  expect((await ctx.post('/api/session', { data: { userId: EDITOR } })).ok()).toBe(true);
  const f = await (await ctx.get('/api/books/features')).json();
  if (f.features.find((x: { key: string; enabled: boolean }) => x.key === SWITCH)?.enabled !== enabled) {
    expect((await ctx.put('/api/books/features', { data: { expectedVersion: f.version, key: SWITCH, enabled } })).ok()).toBe(true);
  }
  await ctx.dispose();
}
test.beforeEach(async ({ playwright, baseURL }) => setSwitch(playwright, baseURL!, true));
test.afterEach(async ({ playwright, baseURL }) => setSwitch(playwright, baseURL!, false));

const file = (fiscalYear: number, more: Partial<MasterFileView> = {}): MasterFileView => ({
  kind: 'original',
  fiscalYear,
  url: `https://docs.google.com/spreadsheets/d/${ID}/edit`,
  state: 'ok',
  startsOn: `${fiscalYear}-01-01`,
  lastOkAt: '2026-12-25T05:03:00.000Z',
  lastError: null,
  failingSince: null,
  setAt: '2026-12-20T01:00:00.000Z',
  setByName: '合成 会計',
  ...more,
});

/** The answers of the files' routes from here on; `sent` is what the screen sent. */
async function answer(page: Page, start: Partial<MasterFilesView>, put?: (body: { kind: MasterKind; fiscalYear: number; file: string | null }) => { status: number; json: unknown } | null) {
  const view: MasterFilesView = { configured: true, ready: true, account: ACCOUNT, years: [2026, 2027], files: [], missing: [], version: 1, ...start };
  const sent: unknown[] = [];
  await page.route('**/api/books/master-files**', async (route) => {
    const request = route.request();
    if (request.method() === 'GET') return route.fulfill({ json: view });
    const body = request.postDataJSON() as { expectedVersion: number; kind: MasterKind; fiscalYear: number; file: string | null };
    sent.push(body);
    if (request.url().endsWith('/sync')) view.files = view.files.map((f) => ({ ...f, state: 'ok', lastError: null, failingSince: null, lastOkAt: '2026-12-25T06:00:00.000Z' }));
    else {
      const other = put?.(body);
      if (other) return route.fulfill(other);
      view.files = view.files.filter((f) => f.fiscalYear !== body.fiscalYear || f.kind !== body.kind);
      if (body.file) view.files = [...view.files, file(body.fiscalYear, { kind: body.kind, state: 'pending', lastOkAt: null })];
      view.version += 1;
    }
    return route.fulfill({ json: view });
  });
  return { sent, view };
}

async function openExternal(page: Page) {
  await loginAs(page, EDITOR);
  await openTab(page, 'books');
  await openBooksSection(page, 'settings');
  await page.getByTestId('books-settings-cat-external').click();
  await expect(page.getByTestId('master-files')).toBeVisible();
}
const shot = async (page: Page, name: string) => {
  mkdirSync(SHOTS, { recursive: true });
  await page.getByTestId('master-files').screenshot({ path: `${SHOTS}/${name}.png` });
};
const smallControls = (page: Page) =>
  page.getByTestId('master-files').evaluate((root) =>
    [...root.querySelectorAll('button, a.button, input')]
      .filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && r.height < 44;
      })
      .map((el) => el.outerHTML.slice(0, 100)),
  );

test('says that the server is not set up yet, and shows the one spreadsheet of before no more', async ({ page }) => {
  await openExternal(page);
  await expect(page.getByTestId('master-files')).toContainText('サーバーの準備がまだです');
  await expect(page.getByTestId('master-sync')).toHaveCount(0);
  await expect(page.getByTestId('sheets-panel')).toHaveCount(0);
  await shot(page, 'not-configured');
});

test('a file is chosen for a year: the steps, the address to share with, and what was wrong with it by the field', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  let refuse = true;
  const { sent } = await answer(page, {}, () => (refuse ? { status: 422, json: { error: 'validation', message: 'このスプレッドシートは使えません：共有されていません（合成）', details: { field: 'file' } } } : null));
  await openExternal(page);
  // The newest year first.
  await expect(page.locator('[data-testid^="master-year-"]')).toHaveCount(2);
  await expect(page.locator('[data-testid^="master-year-"]').first()).toContainText('2027年度');
  await page.getByTestId('master-edit-original-2026').click();
  await expect(page.getByTestId('master-account')).toHaveText(ACCOUNT);
  await page.getByRole('button', { name: 'アドレスをコピー' }).click();
  await expect(page.getByRole('button', { name: 'コピーしました' })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(ACCOUNT);
  await page.getByTestId('master-file-save').click();
  await expect(page.getByRole('alert')).toContainText('URL を入力してください');
  await page.getByTestId('master-file-input').fill(`https://docs.google.com/spreadsheets/d/${ID}/edit`);
  await page.getByTestId('master-file-save').click();
  await expect(page.getByRole('alert')).toContainText('使えません');
  // What was typed stays.
  await expect(page.getByTestId('master-file-input')).toHaveValue(new RegExp(ID));
  await shot(page, 'form-refused');
  refuse = false;
  await page.getByTestId('master-file-input').press('Enter');
  await expect(page.getByTestId('master-file-form')).toHaveCount(0);
  await expect(page.getByTestId('master-original-2026')).toContainText('書き込み待ち');
  await expect(page.getByTestId('master-backup-2026')).toContainText('ファイル未指定');
  await expect(page.getByTestId('master-files')).toContainText('2026年度の原本のファイルを保存しました');
  expect(sent.at(-1)).toEqual({ expectedVersion: 1, kind: 'original', fiscalYear: 2026, file: `https://docs.google.com/spreadsheets/d/${ID}/edit` });
});

test('shows how each year went, writes now, and takes a file off its year', async ({ page }) => {
  await answer(page, { files: [file(2026, { state: 'failed', lastError: '書き込む権限がありません（合成）', failingSince: '2026-12-24T01:00:00.000Z' }), file(2027, { state: 'waiting', lastOkAt: null })] });
  await openExternal(page);
  await expect(page.getByTestId('master-year-2027')).toContainText('2027/01/01 から書き込みます');
  await expect(page.getByTestId('master-year-2026')).toContainText('書き込めませんでした');
  await expect(page.getByTestId('master-year-2026').getByRole('link', { name: '2026年度の会計帳簿（原本）を開く' })).toHaveAttribute('href', new RegExp(ID));
  await shot(page, 'failed');
  await page.getByTestId('master-sync').click();
  await expect(page.getByTestId('master-files')).toContainText('会計帳簿に書き込みました。');
  await expect(page.getByTestId('master-original-2026')).toContainText('最新');
  await shot(page, 'ok');
  await page.getByTestId('master-edit-original-2026').click();
  await page.getByTestId('master-file-remove').click();
  await expect(page.getByTestId('master-files')).toContainText('指定を解除しました');
  await expect(page.getByTestId('master-original-2026')).toContainText('ファイル未指定');
});

test('the backup is a line of its own under the year: another file, and who else it is shared with', async ({ page }) => {
  const { sent } = await answer(page, { files: [file(2026)] });
  await openExternal(page);
  await expect(page.getByTestId('master-original-2026')).toContainText('最新');
  await page.getByTestId('master-edit-original-2026').click();
  await expect(page.getByTestId('master-file-form')).not.toContainText('記帳する会計の担当者');
  // Another line's form takes the place of the first.
  await page.getByTestId('master-edit-backup-2026').click();
  await expect(page.getByTestId('master-file-form')).toHaveCount(1);
  await expect(page.getByTestId('master-backup-2026').getByTestId('master-file-form')).toContainText('記帳する会計の担当者も「編集者」として追加します');
  await shot(page, 'backup-form');
  await page.getByTestId('master-file-input').fill(`https://docs.google.com/spreadsheets/d/${ID}b/edit`);
  await page.getByTestId('master-file-save').click();
  await expect(page.getByTestId('master-files')).toContainText('2026年度の控えのファイルを保存しました');
  expect(sent).toEqual([{ expectedVersion: 1, kind: 'backup', fiscalYear: 2026, file: `https://docs.google.com/spreadsheets/d/${ID}b/edit` }]);
  await expect(page.getByTestId('master-backup-2026')).toContainText('書き込み待ち');
  await expect(page.getByTestId('master-original-2026')).toContainText('最新');
  await shot(page, 'both');
});

const toChoose = (fiscalYear: number, kinds: MasterKind[], begun: boolean): MissingMasterFile[] => kinds.map((kind) => ({ kind, fiscalYear, startsOn: `${fiscalYear}-01-01`, begun }));

test('files nobody has chosen are said on the home and on the 会計 home, and both lead to where they are chosen', async ({ page }) => {
  const missing = toChoose(2027, ['original', 'backup'], false);
  const { view } = await answer(page, { files: [file(2026), file(2026, { kind: 'backup' })], missing });
  await page.route('**/api/home/master-files', (route) => route.fulfill({ json: { missing: view.missing } }));
  await page.route('**/api/books/summary**', async (route) => {
    const response = await route.fetch();
    const json = await response.json();
    return route.fulfill({ response, json: { ...json, sectionCounts: { ...json.sectionCounts, settings: view.missing.length } } });
  });
  await loginAs(page, EDITOR);
  await openTab(page, 'home');
  const item = page.getByTestId('attention-book-files');
  await expect(item).toContainText('2027年度の会計帳簿のファイルが未指定');
  await expect(item.locator('strong')).toHaveText('2');
  mkdirSync(SHOTS, { recursive: true });
  await page.getByTestId('home-attention').screenshot({ path: `${SHOTS}/home.png` });
  await item.click();
  await expect(page.getByTestId('master-missing-2027')).toHaveText('2027/01/01 から書き込みます。それまでに、2027年度の原本と控えのファイルを指定してください。');
  await expect(page.getByTestId('master-missing-2026')).toHaveCount(0);
  await shot(page, 'missing-ahead');

  await openBooksSection(page, 'todo');
  await expect(page.getByTestId('books-todo-settings')).toContainText('ファイルが未指定か、1 日以上書き込めていない会計帳簿（原本・控え）');
  await expect(page.getByTestId('books-todo-settings')).toContainText('2 件');
  await page.getByTestId('books-todo-settings').click();
  await expect(page.getByTestId('master-files')).toBeVisible();

  // The year has begun, and one of the two is chosen: said more strongly, for the other alone.
  view.missing = toChoose(2027, ['backup'], true);
  await openTab(page, 'home');
  await expect(item.locator('strong')).toHaveText('1');
  await expect(item).toHaveClass(/tone-error/);
  await item.click();
  await expect(page.getByTestId('master-missing-2027')).toContainText('2027年度の控えのファイルが未指定のため、書き込めていません');
  await shot(page, 'missing-begun');

  view.missing = [];
  await openTab(page, 'home');
  await expect(page.getByTestId('home-attention')).toBeVisible();
  await expect(page.getByTestId('home-attention')).not.toContainText('件数を確認しています');
  await expect(item).toHaveCount(0);
});

for (const [name, width, height, touch] of [
  ['phone', 375, 812, true],
  ['zoomed', 640, 480, false],
  ['desktop', 1280, 900, false],
] as const) {
  test.describe(name, () => {
    test.use({ viewport: { width, height }, hasTouch: touch, isMobile: touch });

    test('the form fits: nothing scrolls sideways, and a finger can press every control', async ({ page }) => {
      await answer(page, { files: [file(2026, { state: 'failed', lastError: '書き込む権限がありません（合成）', failingSince: '2026-12-24T01:00:00.000Z' })], missing: [...toChoose(2026, ['backup'], true), ...toChoose(2027, ['original', 'backup'], false)] });
      await openExternal(page);
      await page.getByTestId('master-edit-original-2026').click();
      await expect(page.getByTestId('master-file-form')).toBeVisible();
      await shot(page, `form-${name}`);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
      if (touch) expect(await smallControls(page)).toEqual([]);
    });
  });
}
