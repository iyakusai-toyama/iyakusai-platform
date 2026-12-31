import type { Page } from '@playwright/test';
import type { BatchDetail } from '../../src/shared/connect.js';
import type { BroadcastOptionsResponse } from '../../src/shared/line.js';
import { expect, loginAs, openTab, resetSample, test } from './fixtures.js';

// The full demo uses synthetic sheets, mail, and LINE conversations. The fixture blocks external requests.
test.use({ server: 'bank' });
test.beforeEach(async ({ page }) => resetSample(page));

async function submitBatch(page: Page, kind: 'mail' | 'line', button: string): Promise<BatchDetail> {
  const response = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith(`/api/connect/batches/${kind}`));
  await page.getByTestId(button).click();
  const result = await response;
  expect(result.status()).toBe(201);
  const batch = (await result.json()) as BatchDetail;
  await expect.poll(async () => {
    const detail = await page.request.get(`/api/connect/batches/${batch.id}`);
    expect(detail.ok()).toBe(true);
    return (await detail.json() as BatchDetail).counts.sent;
  }, { timeout: 15_000 }).toBe(1);
  return batch;
}

test('mail merge can leave an empty sheet tab, and sends only the selected previewed row', async ({ page }) => {
  await loginAs(page, 'u-full');
  await page.route('**/api/connect/sheet', (route) => {
    const { url, tab } = route.request().postDataJSON() as { url: string; tab?: number };
    if (!url.endsWith('#gid=7') || tab !== undefined) return route.fallback();
    return route.fulfill({
      json: { title: '合成の宛先', tabs: [{ id: 7, title: '空のシート' }, { id: 0, title: '出展団体' }], tab: { id: 7, title: '空のシート' }, rows: [] },
    });
  });
  await page.getByTestId('compose-new').click();
  const compose = page.getByTestId('mail-compose');
  await compose.getByText('シートから選ぶ', { exact: true }).press('Enter');
  const address = compose.getByTestId('sheet-url');
  await address.fill('https://docs.google.com/spreadsheets/d/synthetic-sheet-for-connect/edit#gid=7');
  await address.press('Enter');
  await expect(compose.getByTestId('sheet-error')).toContainText('読み取れる行がありません');
  await compose.getByTestId('sheet-tab').selectOption('0');
  await expect(compose.getByTestId('sheet-count')).toContainText('5 行を選択中');

  await compose.getByTestId('sheet-none').click();
  await compose.getByTestId('sheet-row').first().check();
  await compose.getByTestId('sheet-merge').click();
  // The sheet folds away, and opens again for other rows.
  await expect(compose.getByTestId('sheet-url')).toBeHidden();
  await compose.getByTestId('merge-rows-change').click();
  await expect(compose.getByTestId('sheet-count')).toContainText('1 行を選択中');
  await compose.getByTestId('sheet-merge').click();

  // A column goes where the cursor is, and what is typed right after it goes behind it.
  const column = (name: string) => compose.getByTestId('merge-column').filter({ hasText: name });
  await compose.getByTestId('compose-subject').click();
  await column('団体名').click();
  await page.keyboard.type('へのご案内');
  await expect(compose.getByTestId('compose-subject')).toHaveValue('{団体名}へのご案内');
  await compose.getByTestId('compose-body').fill(' 様\nブースは  です。');
  await compose.getByTestId('compose-body').press('Control+Home');
  await column('代表者').click();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Home');
  await page.keyboard.type('お使いいただく');
  for (let i = 0; i < 'ブースは '.length; i += 1) await page.keyboard.press('ArrowRight');
  await column('ブース番号').click();
  await page.keyboard.type('番');
  await expect(compose.getByTestId('compose-body')).toHaveValue('{代表者} 様\nお使いいただくブースは {ブース番号}番 です。');
  await compose.getByTestId('compose-check').click();
  await expect(compose.getByRole('heading', { name: '送信内容の確認' })).toBeInViewport();
  await expect(compose.getByTestId('merge-subject')).toHaveText('合成研究会「サンプル」へのご案内');
  await expect(compose.getByTestId('merge-body')).toContainText('ブースは A-1番 です。');
  await page.screenshot({ path: '.tmp/connect-mail-preview.png' });
  await compose.getByTestId('compose-confirm').check();
  await submitBatch(page, 'mail', 'compose-send');
  await page.getByRole('button', { name: '進み具合を見る' }).click();
  await expect(page.getByTestId('batch-progress-text')).toContainText('送信済み');
});

test('a merge that needs an approval is returned, asked for again, and goes out only once it is approved', async ({ page }) => {
  await loginAs(page, 'u-editor-a');
  await page.getByTestId('compose-new').click();
  const compose = page.getByTestId('mail-compose');
  await compose.getByText('シートから選ぶ', { exact: true }).click();
  await compose.getByTestId('sheet-how-paste').check();
  await compose.getByTestId('sheet-paste').fill('団体名\tメール\t金額\n合成商店\tshop@partner.example\t3,000\n合成書店\t\t5,000');
  await compose.getByTestId('sheet-read-pasted').click();
  await compose.getByTestId('sheet-merge').click();
  await compose.getByTestId('compose-subject').fill('{団体名} 様へのご案内');
  await compose.getByTestId('compose-body').fill('金額は {金額} 円です。');
  await compose.getByTestId('compose-check').click();
  await compose.getByTestId('compose-confirm').check();
  const asked = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith('/api/connect/batches/mail'));
  await compose.getByTestId('compose-send').click();
  const { id } = (await (await asked).json()) as BatchDetail;
  const detail = async () => (await (await page.request.get(`/api/connect/batches/${id}`)).json()) as BatchDetail;
  expect(await detail()).toMatchObject({ state: 'pending', count: 1, counts: { sent: 0 } });
  await page.getByRole('button', { name: '依頼を開く' }).click();
  await expect(page.getByTestId('batch-detail')).toContainText('校閲者の承認を待っています');
  const address = page.url();

  const as = async (persona: string) => {
    await loginAs(page, persona);
    await page.goto('about:blank');
    await page.goto(address);
    await expect(page.getByTestId('batch-detail')).toBeVisible();
  };
  await as('u-full');
  await page.getByTestId('batch-return-open').click();
  await page.getByTestId('batch-return-text').fill('期限も書いてください。');
  await page.getByTestId('batch-return-send').click();
  await expect(page.getByTestId('batch-message')).toHaveText('差し戻しました。');

  await as('u-editor-a');
  await expect(page.getByTestId('batch-return-comment')).toContainText('期限も書いてください。');
  await page.getByTestId('batch-resubmit').click();
  await expect(compose.getByTestId('compose-body')).toHaveValue(/金額は \{金額\} 円です。/);
  await compose.getByTestId('compose-body').fill('金額は {金額} 円、期限は 1 月 15 日です。');
  await compose.getByTestId('compose-check').click();
  await compose.getByTestId('compose-confirm').check();
  await compose.getByTestId('compose-send').click();
  await expect.poll(async () => (await detail()).state).toBe('pending');

  await as('u-full');
  await page.getByTestId('batch-item-show').click();
  await expect(page.getByTestId('batch-item-body')).toContainText('金額は 3,000 円、期限は 1 月 15 日です。');
  await page.getByTestId('batch-confirm').check();
  await page.getByTestId('batch-approve').click();
  await expect(page.getByTestId('batch-message')).toBeInViewport();
  await expect.poll(async () => (await detail()).counts.sent, { timeout: 15_000 }).toBe(1);
});

test('at 375 pixels a LINE row with several possible conversations needs an explicit choice', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await loginAs(page, 'u-full');
  await page.route('**/api/line/accounts/*/broadcast', async (route) => {
    const response = await route.fetch();
    const data = await response.json() as BroadcastOptionsResponse;
    expect(data.recipients.length).toBeGreaterThanOrEqual(2);
    data.recipients = data.recipients.map((recipient, at) => at < 2 ? { ...recipient, labels: ['同じ連絡先'] } : recipient);
    return route.fulfill({ response, json: data });
  });
  await openTab(page, 'line');
  await page.getByTestId('line-broadcast-open').click();
  const form = page.getByTestId('line-broadcast');
  const sheet = form.getByTestId('line-sheet');
  await sheet.getByText('シートから選ぶ', { exact: true }).click();
  await expect(sheet.getByTestId('sheet-how-url')).toBeChecked();
  await sheet.getByTestId('sheet-how-paste').check();
  const pasted = sheet.getByTestId('sheet-paste');
  await pasted.fill('お名前\t時間帯\n同じ連絡先\t9:00');
  await sheet.getByTestId('sheet-read-pasted').click();
  await expect(sheet.getByTestId('sheet-row')).toBeDisabled();
  await expect(sheet.getByTestId('sheet-merge')).toBeDisabled();
  await expect(sheet.getByTestId('sheet-near')).toHaveCount(2);
  await sheet.getByTestId('sheet-near').first().click();

  // A fresh import can have the same row number and label with entirely different data.
  await pasted.fill('お名前\t時間帯\n同じ連絡先\t10:00');
  await sheet.getByTestId('sheet-read-pasted').click();
  await expect(sheet.getByTestId('sheet-merge')).toBeDisabled();
  await sheet.getByTestId('sheet-everyone').click();
  await expect(sheet.getByTestId('sheet-merge')).toContainText('1 行（2 人）');
  await sheet.getByTestId('sheet-who-open').click();
  await sheet.getByTestId('sheet-who').selectOption({ index: 3 });
  await expect(sheet.getByTestId('sheet-merge')).not.toContainText('2 人');
  await sheet.getByTestId('sheet-merge').click();
  await form.getByTestId('line-send-body').fill('集合は {時間帯} です。');
  await form.getByTestId('broadcast-prepare').click();
  await expect(form.getByTestId('merge-body')).toHaveText('集合は 10:00 です。');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  await page.screenshot({ path: '.tmp/connect-line-preview-375.png' });
  await form.getByTestId('broadcast-confirm').check();
  await submitBatch(page, 'line', 'broadcast-send');
});
