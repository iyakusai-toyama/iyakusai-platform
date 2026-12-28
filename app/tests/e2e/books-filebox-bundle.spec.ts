import type { APIRequestContext, Page } from '@playwright/test';
import { expect, loginAs, openBooksSection, openTab, test } from './fixtures.js';

// まとめて記帳 (2026-12-19): in 証憑, 編集担当C chooses several receipts of one shopping run, sees their sum, and makes
// them one journal (or one claim of 閲覧担当B's); every file ends up on it. Each test puts in files of its own with
// amounts and memos of its own (the e2e data stays between runs). Synthetic names and amounts only.

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
const RUN = Date.now().toString(36);
let seq = 0;

async function as(playwright: { request: { newContext: (o: { baseURL: string }) => Promise<APIRequestContext> } }, baseURL: string, userId: string): Promise<APIRequestContext> {
  const ctx = await playwright.request.newContext({ baseURL });
  expect((await ctx.post('/api/session', { data: { userId } })).ok()).toBe(true);
  return ctx;
}

interface Put {
  id: string;
  no: number;
  amount: number | null;
}

/** The part on, 証憑を入れる for 編集担当C, and files of its own (an amount each, or none). */
async function putFiles(playwright: Parameters<typeof as>[0], baseURL: string, amounts: (number | null)[]): Promise<{ api: APIRequestContext; files: Put[] }> {
  const api = await as(playwright, baseURL, 'u-editor-c');
  const admin = await as(playwright, baseURL, 'u-admin');
  const f = await (await api.get('/api/books/features')).json();
  if (!f.features.find((x: { key: string; enabled: boolean }) => x.key === 'filebox')?.enabled) {
    expect((await api.put('/api/books/features', { data: { expectedVersion: f.version, key: 'filebox', enabled: true } })).ok()).toBe(true);
  }
  const access = await (await admin.get('/api/payments/admin/access')).json();
  expect((await admin.put('/api/payments/admin/access', { data: { expectedRevision: access.revision, userId: 'u-editor-c', permission: 'accounting.filebox', on: true } })).ok()).toBe(true);
  await admin.dispose();
  const files: Put[] = [];
  for (const amount of amounts) {
    seq += 1;
    const up = await api.post('/api/books/filebox', { multipart: { file: { name: `IMG_${RUN}_b${seq}.png`, mimeType: 'image/png', buffer: PNG } } });
    expect(up.ok()).toBe(true);
    const item = (await up.json()).item as { id: string; no: number; version: number };
    const put = await api.put(`/api/books/filebox/${item.id}`, { data: { expectedVersion: item.version, fields: { kind: 'receipt', docDate: `2026-07-${String(10 + seq).padStart(2, '0')}`, amountYen: amount, partner: '合成スーパー', memo: `まとめの証憑 ${RUN}-${seq}` } } });
    expect(put.ok()).toBe(true);
    files.push({ id: item.id, no: item.no, amount });
  }
  return { api, files };
}

const attachedTo = async (api: APIRequestContext, f: Put) => ((await (await api.get(`/api/books/filebox/${f.id}?state=all`)).json()).item as { state: string; attached: { kind: string; id: string; number: string } | null }).attached;

async function choose(page: Page, files: Put[]) {
  await loginAs(page, 'u-editor-c');
  await openTab(page, 'books');
  await openBooksSection(page, 'filebox');
  await page.getByTestId('filebox-pick-start').click();
  for (const f of files) await page.getByTestId('filebox-grid').getByRole('button', { name: new RegExp(`^No\\.${f.no} `) }).click();
}

test('まとめて記帳: several receipts become one journal with every file on it', async ({ page, playwright, baseURL }) => {
  const { api, files } = await putFiles(playwright, baseURL!, [1_100, 2_200, null]);
  await choose(page, files);
  const bar = page.getByTestId('filebox-pick-bar');
  await expect(bar).toContainText('3 件を選んでいます');
  await expect(bar).toContainText('3,300');
  await expect(bar).toContainText('金額が未入力の 1 件を除く');
  await bar.getByTestId('filebox-bundle-new').click();

  const bundle = page.getByTestId('filebox-bundle');
  await expect(bundle.getByTestId('filebox-bundle-sum')).toContainText('3,300');
  await expect(bundle.getByTestId('filebox-bundle-missing')).toBeVisible();
  await expect(bundle.getByTestId('entry-amount')).toHaveValue('3,300');
  await bundle.getByTestId('entry-amount').fill('3500');
  await bundle.getByTestId('entry-money').selectOption({ label: '普通預金' });
  await bundle.getByTestId('entry-account').selectOption({ label: '消耗品費' });
  await bundle.getByTestId('entry-submit').click();
  await expect(page.getByRole('status').filter({ hasText: `（3 件）を J-` })).toBeVisible();
  await expect(page.getByTestId('filebox-bundle')).toHaveCount(0);

  const on = await Promise.all(files.map((f) => attachedTo(api, f)));
  expect(on.every((a) => a?.kind === 'journal' && a.id === on[0]!.id)).toBe(true);
});

test('a file changed meanwhile: nothing is made, and once read again the journal is made with every file', async ({ page, playwright, baseURL }) => {
  const { api, files } = await putFiles(playwright, baseURL!, [310, 320]);
  await choose(page, files);
  await page.getByTestId('filebox-pick-bar').getByTestId('filebox-bundle-new').click();
  const bundle = page.getByTestId('filebox-bundle');
  await bundle.getByTestId('entry-money').selectOption({ label: '普通預金' });
  await bundle.getByTestId('entry-account').selectOption({ label: '消耗品費' });
  // Someone writes in the second file meanwhile.
  const now = (await (await api.get(`/api/books/filebox/${files[1]!.id}?state=all`)).json()).item as { version: number };
  expect((await api.put(`/api/books/filebox/${files[1]!.id}`, { data: { expectedVersion: now.version, fields: { kind: 'receipt', docDate: '2026-07-20', amountYen: 320, partner: '合成スーパー', memo: `書き換えた ${RUN}` } } })).ok()).toBe(true);
  const madeOf = async () => ((await (await api.get(`/api/books/journals?fiscalYear=2026&q=${encodeURIComponent(`まとめの証憑 ${RUN}`)}`)).json()) as { total: number }).total;
  const journalsBefore = await madeOf();
  await bundle.getByTestId('entry-submit').click();
  await expect(bundle.getByRole('alert')).toContainText('ほかの人がこの証憑を先に変えました');
  expect(await madeOf()).toBe(journalsBefore);
  expect((await attachedTo(api, files[0]!)) ?? null).toBeNull();
  // Read again: what was typed stays, and the journal is made with both files.
  await bundle.getByTestId('filebox-bundle-reread').click();
  await expect(bundle.getByText(`書き換えた ${RUN}`)).toBeVisible();
  await bundle.getByTestId('entry-submit').click();
  await expect(page.getByRole('status').filter({ hasText: '（2 件）を J-' })).toBeVisible();
  const on = await Promise.all(files.map((f) => attachedTo(api, f)));
  expect(on.every((x) => x?.kind === 'journal' && x.id === on[0]!.id)).toBe(true);
});

test('まとめて立替として登録: several receipts become one claim of the member who spent', async ({ page, playwright, baseURL }) => {
  const { api, files } = await putFiles(playwright, baseURL!, [1_234, 4_321]);
  await choose(page, files);
  await page.getByTestId('filebox-pick-bar').getByTestId('filebox-bundle-claim').click();

  const form = page.getByTestId('claim-onbehalf-form');
  await expect(form.getByTestId('claim-onbehalf-file')).toContainText('（2 件）');
  await expect(form.getByTestId('claim-onbehalf-amount')).toHaveValue('5,555');
  await form.getByTestId('claim-onbehalf-claimant').selectOption('u-viewer-b');
  await form.getByTestId('claim-onbehalf-submit').click();
  await expect(page.getByRole('status').filter({ hasText: 'さんの立替 TK-' })).toBeVisible();

  const on = await Promise.all(files.map((f) => attachedTo(api, f)));
  expect(on.every((a) => a?.kind === 'claim' && a.id === on[0]!.id)).toBe(true);
});

test('既存にまとめて添付: the chosen receipts go on a claim already filed without them', async ({ page, playwright, baseURL }) => {
  const amounts = [2_000 + (Date.now() % 500), 3_000 + (Date.now() % 700)];
  const { api, files } = await putFiles(playwright, baseURL!, amounts);
  // 閲覧担当B's claim of the sum, filed without its receipts.
  const purpose = `e2e ${RUN} レシートの無い申請`;
  const member = await as(playwright, baseURL!, 'u-viewer-b');
  const filed = await member.post('/api/books/claims', { data: { clientToken: `e2e-bundle-${RUN}`, claim: { spentOn: '2026-07-20', amountYen: amounts[0]! + amounts[1]!, payee: '合成スーパー', purpose, department: '', accountId: null, preapproval: '' } } });
  expect(filed.ok(), await filed.text()).toBe(true);
  const claim = (await filed.json()).claim as { id: string; number: string };
  await member.dispose();

  await choose(page, files);
  await page.getByTestId('filebox-pick-bar').getByTestId('filebox-bundle-existing').click();
  const bundle = page.getByTestId('filebox-bundle');
  await expect(bundle.getByText('合計と同じ金額')).toBeVisible();
  await bundle.getByRole('button', { name: `${claim.number} にまとめて 2 件を添付` }).click();
  await expect(page.getByRole('status').filter({ hasText: `（2 件）を ${claim.number} に添付しました` })).toBeVisible();
  const on = await Promise.all(files.map((f) => attachedTo(api, f)));
  expect(on.every((a) => a?.kind === 'claim' && a.id === claim.id)).toBe(true);
});

test.describe('after the switch (版 2, the ledger demo)', () => {
  test.use({ server: 'ledger' });

  test('まとめて記帳 makes one transaction with every file on it', async ({ page, playwright, baseURL }) => {
    const { api, files } = await putFiles(playwright, baseURL!, [700, 800]);
    await choose(page, files);
    await page.getByTestId('filebox-pick-bar').getByTestId('filebox-bundle-new').click();
    const form = page.getByTestId('tx-form');
    await expect(form.getByRole('heading', { name: '記帳して、選んだ証憑 2 件を添付する' })).toBeVisible();
    await expect(form.getByTestId('tx-amount')).toHaveValue('1,500');
    await form.getByTestId('tx-account').selectOption({ label: '現金' });
    await form.getByTestId('tx-category').selectOption({ label: '消耗品費' });
    await form.getByTestId('tx-submit').click();
    await expect(page.getByRole('status').filter({ hasText: '（2 件）を ' })).toBeVisible();
    const on = await Promise.all(files.map((f) => attachedTo(api, f)));
    expect(on.every((a) => a?.kind === 'tx' && a.id === on[0]!.id)).toBe(true);
  });
});

test.describe('on a phone (375px, touch)', () => {
  test.use({ viewport: { width: 375, height: 812 }, hasTouch: true, isMobile: true });

  test('the bar and the screen of the chosen files fit the width', async ({ page, playwright, baseURL }) => {
    const { files } = await putFiles(playwright, baseURL!, [500, 600]);
    await choose(page, files);
    const bar = page.getByTestId('filebox-pick-bar');
    await expect(bar).toContainText('2 件を選んでいます');
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
    if (process.env.E2E_SHOTS) await page.screenshot({ path: `${process.env.E2E_SHOTS}/bundle-bar-375.png` });
    await bar.getByTestId('filebox-bundle-new').click();
    await expect(page.getByTestId('filebox-bundle')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
    if (process.env.E2E_SHOTS) await page.screenshot({ path: `${process.env.E2E_SHOTS}/bundle-screen-375.png`, fullPage: true });
    // 既存にまとめて添付: the candidates fit too.
    await page.getByTestId('filebox-bundle-how-existing').click();
    await expect(page.getByTestId('filebox-candidate-query')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
    if (process.env.E2E_SHOTS) await page.getByTestId('filebox-bundle').screenshot({ path: `${process.env.E2E_SHOTS}/bundle-existing-375.png` });
  });
});
