import type { Page } from '@playwright/test';
import { expect, loginAs, openBooksSection, openTab, resetSample, test } from './fixtures.js';
import { installWorld } from './redesign-world.js';

// 書きかけを残す (2026-12-26, 会計とUIの見直し §5): 取引の記帳・立替の申請・新しいタスク・公式LINE の返信 left for another screen
// used to lose what was typed, without a word. It is kept while the page is open (src/client/heldForms.ts): the list
// says there is one, the form opens with it, 破棄 and キャンセル can be taken back, and what was sent or saved is not
// offered again. Synthetic data only.

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
const RUN = Date.now().toString(36);

const left = (page: Page) => page.getByTestId('held-left');
const restored = (page: Page) => page.getByTestId('held-restored');
const undo = (page: Page) => page.getByTestId('held-undo');

async function noSidewaysScroll(page: Page) {
  const size = await page.evaluate(() => ({ content: document.documentElement.scrollWidth, viewport: innerWidth }));
  expect(size.content, 'no sideways scroll').toBeLessThanOrEqual(size.viewport);
}

test.describe('会計', () => {
  test.use({ server: 'ledger' });
  test.beforeEach(async ({ page }) => {
    await resetSample(page);
  });

  test('取引の記帳: left for another transaction and another tab, gone on with, thrown away and taken back, recorded once', async ({ page }) => {
    await loginAs(page, 'u-editor-c');
    await openTab(page, 'books');
    await openBooksSection(page, 'ledger');
    const form = page.getByTestId('tx-form');
    const amount = form.getByRole('textbox', { name: '金額' });
    const memo = `合成の書きかけ ${RUN}`;

    // Opened and left as it was: nothing to say.
    await page.getByTestId('ledger-tx-new').click();
    await expect(form).toBeVisible();
    await page.getByTestId('ledger-tx-row').first().click();
    await expect(form).toHaveCount(0);
    await expect(left(page)).toHaveCount(0);

    await page.getByTestId('ledger-tx-new').click();
    await amount.fill('4,321');
    await form.getByLabel('摘要').fill(memo);
    await form.getByTestId('tx-account').selectOption({ label: '現金' });
    await form.getByTestId('tx-category').selectOption({ label: '消耗品費' });
    await form.getByTestId('tx-files').setInputFiles({ name: 'receipt.png', mimeType: 'image/png', buffer: PNG });
    // A row of the list opened over the form: the form goes, what was typed stays.
    await page.getByTestId('ledger-tx-row').first().click();
    await expect(form).toHaveCount(0);
    await expect(left(page)).toHaveText(`書きかけの取引があります（支出・${memo}・4,321円）。続きを書く破棄`);

    // Another tab and back.
    await openTab(page, 'home');
    await expect(left(page)).toHaveCount(0);
    await openTab(page, 'books');
    await openBooksSection(page, 'ledger');
    await left(page).getByRole('button', { name: '続きを書く' }).click();
    await expect(amount).toHaveValue('4,321');
    await expect(form.getByLabel('摘要')).toHaveValue(memo);
    await expect(form.getByTestId('tx-account').locator('option:checked')).toHaveText('現金');
    await expect(form.getByTestId('tx-category').locator('option:checked')).toHaveText('消耗品費');
    await expect(form).toContainText('receipt.png');
    await expect(restored(page)).toContainText('書きかけの内容を戻しました。');
    await expect(left(page)).toHaveCount(0);

    // 破棄 in the form: empty, and 元に戻す opens it again with what it had.
    await restored(page).getByRole('button', { name: '書きかけを破棄' }).click();
    await expect(amount).toHaveValue('');
    await expect(restored(page)).toHaveCount(0);
    await undo(page).getByRole('button', { name: '元に戻す' }).click();
    await expect(amount).toHaveValue('4,321');
    await expect(undo(page)).toHaveCount(0);

    // キャンセル throws it away too, and it can be taken back from the list.
    await form.getByRole('button', { name: 'キャンセル' }).click();
    await expect(left(page)).toHaveCount(0);
    await undo(page).getByRole('button', { name: '元に戻す' }).click();
    await expect(left(page)).toHaveCount(1);
    await left(page).getByRole('button', { name: '続きを書く' }).click();
    await form.getByRole('button', { name: '記帳する' }).click();
    await expect(page.getByTestId('ledger-tx')).toContainText('を記帳しました（4,321円）。');
    await expect(left(page)).toHaveCount(0);
    await page.getByTestId('ledger-tx-new').click();
    await expect(amount).toHaveValue('');
    await expect(restored(page)).toHaveCount(0);
  });

  test('取引の記帳: left while it is being sent, it is recorded once and not offered again', async ({ page }) => {
    await loginAs(page, 'u-editor-c');
    await openTab(page, 'books');
    await openBooksSection(page, 'ledger');
    const memo = `合成の送信中 ${RUN}`;
    const sent: { clientToken: string }[] = [];
    let release = () => {};
    const held = new Promise<void>((done) => (release = done));
    await page.route('**/api/books/ledger/tx', async (route) => {
      if (route.request().method() !== 'POST') return route.fallback();
      sent.push(route.request().postDataJSON() as { clientToken: string });
      if (sent.length === 1) return route.abort();
      await held;
      return route.fallback();
    });
    await page.getByTestId('ledger-tx-new').click();
    const form = page.getByTestId('tx-form');
    await form.getByRole('textbox', { name: '金額' }).fill('987');
    await form.getByLabel('摘要').fill(memo);
    await form.getByTestId('tx-account').selectOption({ label: '現金' });
    await form.getByTestId('tx-category').selectOption({ label: '消耗品費' });
    // Not answered: kept with the number the server knows a second sending by.
    await form.getByRole('button', { name: '記帳する' }).click();
    await expect(form.getByRole('alert')).toBeVisible();
    await page.getByTestId('ledger-tx-row').first().click();
    await left(page).getByRole('button', { name: '続きを書く' }).click();
    await form.getByRole('button', { name: '記帳する' }).click();
    await expect(form.getByRole('button', { name: '保存中…' })).toBeVisible();
    await openTab(page, 'home');
    const answered = page.waitForResponse((r) => r.url().endsWith('/api/books/ledger/tx') && r.request().method() === 'POST');
    release();
    expect((await answered).ok()).toBe(true);
    await expect.poll(() => sent.length).toBe(2);
    expect(sent[1]!.clientToken).toBe(sent[0]!.clientToken);
    await openTab(page, 'books');
    await openBooksSection(page, 'ledger');
    await expect(page.getByTestId('ledger-tx-row').filter({ hasText: memo })).toHaveCount(1);
    await expect(left(page)).toHaveCount(0);
  });

  test('立替の申請 on a phone: left and gone on with, the receipt too; another person does not see it', async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    await loginAs(page, 'u-noaccess-d');
    // A member has 立替の申請 alone: no menu of sections.
    await openTab(page, 'books');
    await page.getByTestId('claim-new').click();
    const form = page.getByTestId('claim-form');
    await form.getByTestId('claim-amount').fill('1,280');
    await form.getByTestId('claim-payee').fill('合成文具店');
    await form.getByTestId('claim-purpose').fill('受付のペン');
    await form.locator('input[type="file"]').last().setInputFiles({ name: 'receipt.png', mimeType: 'image/png', buffer: PNG });
    await openTab(page, 'home');
    await openTab(page, 'books');
    await expect(left(page)).toContainText('書きかけの立替の申請があります（合成文具店・1,280円）。');
    await noSidewaysScroll(page);
    await left(page).getByRole('button', { name: '続きを書く' }).click();
    await expect(form.getByTestId('claim-amount')).toHaveValue('1,280');
    await expect(form.getByTestId('claim-purpose')).toHaveValue('受付のペン');
    await expect(form.locator('.books-picked-name')).toHaveText(['receipt.png']);
    await noSidewaysScroll(page);

    // Another person signs in on the same page.
    await page.getByRole('button', { name: 'ペルソナを切り替える' }).click();
    await page.locator('button[data-persona="u-viewer-b"]').click();
    await expect(page.getByTestId('current-user')).toBeVisible();
    await openTab(page, 'books');
    await openBooksSection(page, 'claims');
    await expect(page.getByTestId('claim-new')).toBeVisible();
    await expect(left(page)).toHaveCount(0);
    await page.getByTestId('claim-new').click();
    await expect(form.getByTestId('claim-amount')).toHaveValue('');
  });
});

test.describe('公式LINE', () => {
  test('the reply stays with its conversation; the signature alone and a draft on the server are nothing to keep', async ({ page }) => {
    await resetSample(page);
    await loginAs(page, 'u-editor-c');
    await openTab(page, 'line');
    const support = () => page.locator('button[data-line-account-id="line-oa-support"]').click();
    const rows = page.locator('button.thread[data-conversation-id]');
    const open = async (id: string) => {
      await page.locator(`button.thread[data-conversation-id="${id}"]`).click();
      await expect(page.locator(`button.thread[data-conversation-id="${id}"]`)).toHaveAttribute('aria-current', 'true');
      await expect(page.getByRole('region', { name: /^LINE で返信/ })).toBeVisible();
    };
    await support();
    await expect(page.getByTestId('thread-count')).toBeVisible();
    const first = await rows.filter({ has: page.locator('.subject', { hasText: /^顧客サンプルL1$/ }) }).getAttribute('data-conversation-id');
    const second = await rows.filter({ hasNot: page.locator('.subject', { hasText: /^顧客サンプルL1$/ }) }).first().getAttribute('data-conversation-id');
    const box = page.getByTestId('line-reply-body');
    await open(first!);
    await box.fill('搬入は 9 時からです（合成）。');
    await open(second!);
    await expect(restored(page)).toHaveCount(0);
    await open(first!);
    await expect(box).toHaveValue('搬入は 9 時からです（合成）。');
    await expect(restored(page)).toBeVisible();

    // From 送信内容を確認 on the server has it: nothing more is said of it.
    await page.getByTestId('line-reply-prepare').click();
    await expect(page.getByTestId('line-reply-preview')).toBeVisible();
    await openTab(page, 'home');
    await openTab(page, 'line');
    await support();
    await open(first!);
    await expect(box).toHaveValue('搬入は 9 時からです（合成）。');
    await expect(restored(page)).toHaveCount(0);
    // Changed after that, and thrown away: the server's draft is shown again.
    await box.fill('搬入は 10 時からです（合成）。');
    await open(second!);
    await open(first!);
    await expect(box).toHaveValue('搬入は 10 時からです（合成）。');
    await restored(page).getByRole('button', { name: '書きかけを破棄' }).click();
    await expect(box).toHaveValue('搬入は 9 時からです（合成）。');
  });
});

test.describe('タスク', () => {
  test.use({ server: 'demo' });
  test('a new task left for another task and tab is gone on with; made, it is not offered again', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await installWorld(page, { persona: 'officer' });
    await page.goto('/#/tasks');
    const list = page.getByRole('region', { name: 'タスク一覧', exact: true });
    const form = page.getByRole('form', { name: '新しいタスク' });
    await list.getByRole('button', { name: '＋ 新しいタスク' }).click();
    await form.getByLabel(/^タイトル/).fill('テントの返却（合成）');
    await form.getByLabel('期限（任意）').fill('2027-01-20');
    await list.locator('[data-task-id]').first().click();
    await expect(form).toHaveCount(0);
    await expect(left(page)).toContainText('書きかけのタスクがあります（テントの返却（合成））。');
    await openTab(page, 'home');
    await openTab(page, 'tasks');
    await left(page).getByRole('button', { name: '続きを書く' }).click();
    await expect(form.getByLabel(/^タイトル/)).toHaveValue('テントの返却（合成）');
    await expect(form.getByLabel('期限（任意）')).toHaveValue('2027-01-20');
    await expect(restored(page)).toBeVisible();
    await expect(left(page)).toHaveCount(0);
    await form.getByRole('button', { name: 'キャンセル' }).click();
    await expect(left(page)).toHaveCount(0);
    await expect(undo(page)).toContainText('書きかけのタスクを破棄しました。');
  });
});
