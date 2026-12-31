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
  await compose.getByTestId('compose-subject').fill('{団体名}へのご案内');
  await compose.getByTestId('compose-body').fill('{代表者} 様\nブースは {ブース番号} です。');
  await compose.getByTestId('compose-check').click();
  await expect(compose.getByTestId('merge-subject')).toHaveText('合成研究会「サンプル」へのご案内');
  await expect(compose.getByTestId('merge-body')).toContainText('ブースは A-1 です。');
  await page.screenshot({ path: '.tmp/connect-mail-preview.png' });
  await compose.getByTestId('compose-confirm').check();
  await submitBatch(page, 'mail', 'compose-send');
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
  await sheet.getByTestId('sheet-near').last().click();
  await sheet.getByTestId('sheet-merge').click();
  await form.getByTestId('line-send-body').fill('集合は {時間帯} です。');
  await form.getByTestId('broadcast-prepare').click();
  await expect(form.getByTestId('merge-body')).toHaveText('集合は 10:00 です。');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  await page.screenshot({ path: '.tmp/connect-line-preview-375.png' });
  await form.getByTestId('broadcast-confirm').check();
  await submitBatch(page, 'line', 'broadcast-send');
});
