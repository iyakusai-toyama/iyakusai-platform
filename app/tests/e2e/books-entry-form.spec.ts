import type { APIRequestContext, Locator, Page } from '@playwright/test';
import { expect, loginAs, openTab, resetSample, test } from './fixtures.js';

// 記帳のフォームを短く (R5) と 科目の説明 (R12) of 会計の使いやすさ見直し (2026-12-11), on the demo of port 5183 (版 '2'):
// the kind is one row of small choices chosen with the keyboard too; the day and the amount share a row on a PC; a
// 相手先 written before fills the 口座・科目・部局 not touched yet and says so; 記帳して続ける keeps the kind, the day and
// the account and puts the cursor in the amount; Ctrl+Enter saves; 複製 opens a new entry with an opened transaction's
// values; the 科目 says what it is for, in 記帳 and in 立替精算's claim. On a phone the form fits the width with every
// tapped control at least 44px high. The demo's synthetic book only; it stays between runs, so each run writes its own
// words and reads nothing as an exact count.

test.use({ baseURL: 'http://127.0.0.1:5183' });

const RUN = Date.now().toString(36);
const today = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Tokyo' });

async function as(playwright: { request: { newContext: (o: { baseURL: string }) => Promise<APIRequestContext> } }, baseURL: string, userId: string): Promise<APIRequestContext> {
  const ctx = await playwright.request.newContext({ baseURL });
  expect((await ctx.post('/api/session', { data: { userId } })).ok()).toBe(true);
  return ctx;
}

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
  note?: string;
}

async function accountsOf(editor: APIRequestContext): Promise<Account[]> {
  return (await (await editor.get('/api/books/settings')).json()).accounts as Account[];
}

/** 科目の説明 written through the API (as 設定 › 科目 does). */
async function writeNote(editor: APIRequestContext, name: string, note: string) {
  const a = (await accountsOf(editor)).find((x) => x.name === name)!;
  const res = await editor.put(`/api/books/accounts/${a.id}`, {
    data: { expectedVersion: a.version, account: { name: a.name, sub: a.sub, kind: a.kind, group: a.group, money: a.money, label: a.label, taxClass: a.taxClass, active: a.active }, note },
  });
  expect(res.ok()).toBe(true);
}

async function openLedger(page: Page, persona = 'u-editor-c') {
  await loginAs(page, persona);
  await openTab(page, 'books');
  await page.getByTestId('books-section-ledger').click();
  await expect(page.getByTestId('ledger-tx')).toBeVisible();
}

const top = async (l: Locator) => (await l.boundingBox())!.y;

test.beforeEach(async ({ page }) => {
  await resetSample(page);
});

test('the form: the kind in one row, a 相手先 written before, 記帳して続ける, Ctrl+Enter and 複製', async ({ page, playwright, baseURL }) => {
  const editor = await as(playwright, baseURL!, 'u-editor-c');
  const accounts = await accountsOf(editor);
  const id = (name: string) => accounts.find((a) => a.name === name)!.id;
  const shop = `合成文具店 ${RUN}`;
  const note = `合成の説明 ${RUN}：文具・コピー用紙など。`;
  await writeNote(editor, '事務用品費', note);
  // A transaction of this 相手先 written before: 現金, 事務用品費, 企画課.
  const before = await editor.post('/api/books/ledger/tx', {
    data: { clientToken: `e2e-entry-form-${RUN}-0001`, tx: { kind: 'expense', date: today(), amountYen: 770, accountId: id('現金'), toAccountId: null, categoryId: id('事務用品費'), toCategoryId: null, counterparty: shop, memo: `前の文具 ${RUN}`, department: '企画課' } },
  });
  expect(before.ok()).toBe(true);

  await openLedger(page);
  await page.getByTestId('ledger-tx-new').click();
  const form = page.getByTestId('tx-form');
  await expect(form).toBeVisible();
  // One row of four, about 44px; the chosen kind's words under it; the arrow keys move along it.
  const kinds = form.locator('.ledger-tx-kind');
  await expect(kinds).toHaveCount(4);
  const heights = await kinds.evaluateAll((els) => els.map((el) => Math.round(el.getBoundingClientRect().height)));
  expect(Math.max(...heights)).toBeLessThan(60);
  expect(Math.min(...heights)).toBeGreaterThanOrEqual(44);
  expect(new Set(await kinds.evaluateAll((els) => els.map((el) => Math.round(el.getBoundingClientRect().top)))).size).toBe(1);
  await expect(form.getByTestId('tx-kind-expense')).toBeChecked();
  await expect(form.getByTestId('tx-kind-hint')).toHaveText('口座からお金を払った');
  await form.getByTestId('tx-kind-expense').focus();
  await page.keyboard.press('ArrowRight');
  await expect(form.getByTestId('tx-kind-income')).toBeChecked();
  await expect(form.getByTestId('tx-kind-hint')).toHaveText('口座にお金が入った');
  await page.keyboard.press('ArrowLeft');
  await expect(form.getByTestId('tx-kind-expense')).toBeChecked();
  // The day and the amount share a row on a PC.
  expect(Math.abs((await top(form.getByTestId('tx-date'))) - (await top(form.getByTestId('tx-amount'))))).toBeLessThan(2);

  // The 科目 chosen first is kept; the 相手先 fills the rest and says what it put in.
  await form.getByTestId('tx-category').selectOption({ label: '消耗品費' });
  await expect(form.getByTestId('tx-counterparty-choices').locator(`option[value="${shop}"]`)).toHaveCount(1);
  await form.getByTestId('tx-counterparty').fill(shop);
  await expect(form.getByTestId('tx-account')).toHaveValue(id('現金'));
  await expect(form.getByTestId('tx-category')).toHaveValue(id('消耗品費'));
  await expect(form.getByTestId('tx-department')).toHaveValue('企画課');
  await expect(form.getByTestId('tx-suggested')).toContainText('口座・部局を入力しました');
  // The 科目 back to empty and touched: not filled again. Chosen again, its 説明 shows.
  await form.getByTestId('tx-category').selectOption({ label: '事務用品費' });
  await expect(form.getByTestId('tx-category-note')).toHaveText(note);
  // Another name: what the 相手先 had put in goes with it.
  await form.getByTestId('tx-counterparty').fill(`${shop} 別`);
  await expect(form.getByTestId('tx-account')).toHaveValue('');
  await expect(form.getByTestId('tx-department')).toHaveValue('');
  await form.getByTestId('tx-counterparty').fill(shop);
  await expect(form.getByTestId('tx-account')).toHaveValue(id('現金'));

  // 記帳して続ける: saved, the form stays with the kind, the day and the account; the cursor is in the amount.
  const first = `合成のクリップ ${RUN}`;
  await form.getByTestId('tx-amount').fill('330');
  await form.getByTestId('tx-memo').fill(first);
  await form.getByTestId('tx-submit-continue').click();
  await expect(form.getByTestId('tx-continued')).toContainText('を記帳しました（330円）');
  await expect(form.getByTestId('tx-amount')).toBeFocused();
  await expect(form.getByTestId('tx-amount')).toHaveValue('');
  await expect(form.getByTestId('tx-counterparty')).toHaveValue('');
  await expect(form.getByTestId('tx-memo')).toHaveValue('');
  await expect(form.getByTestId('tx-category')).toHaveValue('');
  await expect(form.getByTestId('tx-kind-expense')).toBeChecked();
  await expect(form.getByTestId('tx-date')).toHaveValue(today());
  await expect(form.getByTestId('tx-account')).toHaveValue(id('現金'));
  await expect(page.getByTestId('ledger-tx-row').filter({ hasText: first })).toHaveCount(1);

  // Ctrl+Enter saves from a field, as 記帳する does: the saved one opens.
  const second = `合成の付箋 ${RUN}`;
  await form.getByTestId('tx-amount').fill('220');
  await form.getByTestId('tx-category').selectOption({ label: '事務用品費' });
  await form.getByTestId('tx-memo').fill(second);
  await form.getByTestId('tx-memo').press('Control+Enter');
  const pane = page.getByTestId('tx-pane');
  await expect(pane.getByRole('heading', { level: 2 })).toHaveText(second);
  await expect(page.getByTestId('ledger-tx-row').filter({ hasText: second })).toHaveCount(1);

  // 複製: a new entry with its values, today's date, no receipts.
  await pane.getByTestId('tx-duplicate').click();
  const copy = page.getByTestId('tx-form');
  await expect(copy.getByTestId('tx-copied')).toBeVisible();
  await expect(copy.getByTestId('tx-amount')).toHaveValue('220');
  await expect(copy.getByTestId('tx-memo')).toHaveValue(second);
  await expect(copy.getByTestId('tx-account')).toHaveValue(id('現金'));
  await expect(copy.getByTestId('tx-category')).toHaveValue(id('事務用品費'));
  await expect(copy.getByTestId('tx-date')).toHaveValue(today());
  const third = `合成の付箋（2 回目） ${RUN}`;
  await copy.getByTestId('tx-memo').fill(third);
  await copy.getByTestId('tx-submit').click();
  await expect(page.getByTestId('tx-pane').getByRole('heading', { level: 2 })).toHaveText(third);
  await expect(page.getByTestId('ledger-tx-row').filter({ hasText: second })).toHaveCount(1);
  await editor.dispose();
});

test('科目の説明: written in 設定 › 科目, shown in the list and under a claim’s 科目', async ({ page, playwright, baseURL }) => {
  const note = `合成の説明 ${RUN}：会議の茶菓など。`;
  await loginAs(page, 'u-editor-c');
  await openTab(page, 'books');
  await page.getByTestId('books-section-settings').click();
  await page.getByRole('button', { name: '会議費を編集' }).click();
  const form = page.getByTestId('account-form');
  await form.getByTestId('account-note-input').fill(note);
  await form.getByTestId('account-save').click();
  await expect(page.getByRole('status').filter({ hasText: '科目「会議費」を変更しました' })).toBeVisible();
  await expect(page.getByTestId('account-note').filter({ hasText: note })).toHaveCount(1);

  // A member files a claim: the 科目 chosen says what it is for.
  const member = await as(playwright, baseURL!, 'u-noaccess-d');
  await member.dispose();
  await loginAs(page, 'u-noaccess-d');
  await openTab(page, 'books');
  await page.getByTestId('claim-new').click();
  await page.getByTestId('claim-account').selectOption({ label: '会議費' });
  await expect(page.getByTestId('claim-account-note')).toHaveText(note);
});

test.describe('on a phone (375px, touch)', () => {
  test.use({ viewport: { width: 375, height: 740 }, hasTouch: true, isMobile: true });

  test('the form fits: the kind in one row, the day above the amount, every tapped control 44px or more', async ({ page }) => {
    await openLedger(page);
    await page.getByTestId('ledger-tx-new').tap();
    const form = page.getByTestId('tx-form');
    await expect(form).toBeVisible();
    const kinds = form.locator('.ledger-tx-kind');
    expect(new Set(await kinds.evaluateAll((els) => els.map((el) => Math.round(el.getBoundingClientRect().top)))).size).toBe(1);
    expect((await top(form.getByTestId('tx-amount'))) - (await top(form.getByTestId('tx-date')))).toBeGreaterThan(30);
    await form.getByTestId('tx-kind-reclass').tap();
    await expect(form.getByTestId('tx-kind-reclass')).toBeChecked();
    await expect(form.getByTestId('tx-to-category')).toBeVisible();
    await form.getByTestId('tx-kind-expense').tap();
    await expect(form.getByTestId('tx-submit-continue')).toBeVisible();
    // Ctrl+Enter is not said on a touch screen.
    await expect(form.locator('.ledger-tx-keys')).toBeHidden();
    const size = await page.evaluate(() => ({ content: document.documentElement.scrollWidth, viewport: innerWidth }));
    expect(size.content, 'no sideways scroll').toBeLessThanOrEqual(size.viewport);
    const small = await form.evaluate((root) =>
      [...root.querySelectorAll<HTMLElement>('button, select, input:not([type="checkbox"]):not([type="radio"]), .ledger-tx-kind, .ledger-tx-check')]
        .filter((el) => el.offsetParent !== null && !el.classList.contains('sr-only'))
        .map((el) => ({ what: el.dataset.testid ?? el.textContent?.trim().slice(0, 20) ?? el.tagName, h: el.getBoundingClientRect().height }))
        .filter((r) => r.h < 44),
    );
    expect(small, 'controls under 44px').toEqual([]);
  });
});
