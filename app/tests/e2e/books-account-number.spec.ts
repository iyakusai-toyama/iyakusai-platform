import type { APIRequestContext } from '@playwright/test';
import { expect, loginAs, openTab, test } from './fixtures.js';

// 口座番号 (2026-12-12, 委員長「GMOあおぞらに口座番号も表示してほしい」) on the ledger demo (server: 'ledger'): written in
// 設定 › 科目 for a money account (full-width digits read as half-width), shown on its card in 口座 on a PC and on a
// phone (375px, no page wider than the screen). The demo's book is shared with the other specs of this port: the
// number is cleared again at the end. Synthetic numbers only.

test.use({ server: 'ledger' });

interface Account {
  id: string;
  name: string;
  sub: string;
  kind: string;
  group: string;
  money: boolean;
  label: string;
  taxClass: string;
  active: boolean;
  version: number;
  accountNumber?: string;
}

async function as(playwright: { request: { newContext: (o: { baseURL: string }) => Promise<APIRequestContext> } }, baseURL: string, userId: string): Promise<APIRequestContext> {
  const ctx = await playwright.request.newContext({ baseURL });
  expect((await ctx.post('/api/session', { data: { userId } })).ok()).toBe(true);
  return ctx;
}

test('口座番号: written in 設定 › 科目, shown on the account’s card in 口座 on a PC and on a phone', async ({ page, playwright, baseURL }) => {
  await loginAs(page, 'u-editor-c');
  await page.setViewportSize({ width: 1280, height: 900 });
  await openTab(page, 'books');
  await page.getByTestId('books-section-settings').click();
  await page.getByRole('button', { name: '普通預金を編集' }).click();
  const form = page.getByTestId('account-form');
  // Full-width digits, as an IME may type them.
  await form.getByTestId('account-number-input').fill('１２３４５６７');
  await form.getByTestId('account-save').click();
  await expect(page.getByRole('status').filter({ hasText: '科目「普通預金」を変更しました' })).toBeVisible();

  await page.getByTestId('books-section-accounts').click();
  const card = page.getByTestId('money-accounts-card').filter({ hasText: '口座番号' });
  await expect(card).toHaveCount(1);
  await expect(card.getByTestId('money-accounts-number')).toHaveText('口座番号 1234567');
  await expect(card).toContainText('普通預金');

  await page.setViewportSize({ width: 375, height: 800 });
  await expect(card.getByTestId('money-accounts-number')).toBeVisible();
  const size = await page.evaluate(() => ({ content: document.documentElement.scrollWidth, viewport: innerWidth }));
  expect(size.content).toBeLessThanOrEqual(size.viewport);

  // Back as it was (the demo's book is shared): the number cleared.
  const editor = await as(playwright, baseURL!, 'u-editor-c');
  const accounts = (await (await editor.get('/api/books/settings')).json()).accounts as Account[];
  const bank = accounts.find((a) => a.name === '普通預金' && a.accountNumber === '1234567')!;
  const account = { name: bank.name, sub: bank.sub, kind: bank.kind, group: bank.group, money: bank.money, label: bank.label, taxClass: bank.taxClass, active: bank.active };
  expect((await editor.put(`/api/books/accounts/${bank.id}`, { data: { expectedVersion: bank.version, account, accountNumber: '' } })).ok()).toBe(true);
  await editor.dispose();
});
