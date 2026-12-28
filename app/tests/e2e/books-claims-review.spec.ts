import type { APIRequestContext } from '@playwright/test';
import { expect, loginAs, openBooksSection, openTab, test } from './fixtures.js';

// 立替の確認 (記帳テストの直し, 2026-12-20, N7・U2): the days from the day paid on the row and in the claim, the committee's
// rule of days and of receipts (会計設定 › 記帳・照合ルール), the next claim's 承認・差し戻す held a moment after one is
// decided, and the count on the 立替精算 switch. The single-entry book (版 '2', as in production); the rules are put back
// to their defaults after the file. Every name and amount is synthetic.

test.use({ server: 'ledger' });

const RUN = Date.now().toString(36);
const dayInJapan = (msAgo = 0) => new Date(Date.now() - msAgo).toLocaleDateString('sv-SE', { timeZone: 'Asia/Tokyo' });
const DAY = 86_400_000;

async function as(playwright: { request: { newContext: (o: { baseURL: string }) => Promise<APIRequestContext> } }, baseURL: string, userId: string): Promise<APIRequestContext> {
  const ctx = await playwright.request.newContext({ baseURL });
  expect((await ctx.post('/api/session', { data: { userId } })).ok()).toBe(true);
  return ctx;
}

async function putRules(ctx: APIRequestContext, rules: { deadlineDays: number; noReceipt: string }) {
  const now = (await (await ctx.get('/api/books/claims/rules')).json()).rules as { version: number; deadlineDays: number; noReceipt: string };
  if (now.deadlineDays === rules.deadlineDays && now.noReceipt === rules.noReceipt) return;
  expect((await ctx.put('/api/books/claims/rules', { data: { expectedVersion: now.version, rules } })).ok()).toBe(true);
}

let tokens = 0;
async function fileClaim(ctx: APIRequestContext, purpose: string, spentOn: string) {
  tokens += 1;
  const res = await ctx.post('/api/books/claims', { data: { clientToken: `e2e-review-${RUN}-${String(tokens).padStart(3, '0')}`, claim: { spentOn, amountYen: 700 + tokens, payee: '合成文具店', purpose, department: '', accountId: null, preapproval: '' } } });
  expect(res.ok()).toBe(true);
  return (await res.json()).claim as { id: string; number: string };
}

test.afterAll(async ({ playwright, servers }) => {
  // Back to the defaults (no rule): the other specs of the worker see what a new committee sees.
  const ctx = await as(playwright, await servers.url('ledger'), 'u-editor-c');
  await putRules(ctx, { deadlineDays: 0, noReceipt: 'unset' });
  await ctx.dispose();
});

test('checking claims: the days from the day paid and the committee’s rule, and the next claim’s buttons wait a moment', async ({ page, playwright, baseURL }) => {
  const editor = await as(playwright, baseURL!, 'u-editor-c');
  await putRules(editor, { deadlineDays: 30, noReceipt: 'unset' });
  await editor.dispose();
  const member = await as(playwright, baseURL!, 'u-noaccess-d');
  const late = `合成の古いレシート ${RUN}`;
  const recent = `合成の新しいレシート ${RUN}`;
  await fileClaim(member, late, dayInJapan(45 * DAY));
  await fileClaim(member, recent, dayInJapan());
  await member.dispose();

  await loginAs(page, 'u-editor-c');
  await openTab(page, 'books');
  await openBooksSection(page, 'claims-review');
  const lateRow = page.locator('.pay-list li', { hasText: late });
  await expect(lateRow.getByTestId('claim-row-late')).toHaveText('払った日から 45 日');
  await expect(page.locator('.pay-list li', { hasText: recent }).getByTestId('claim-row-late')).toHaveCount(0);
  await lateRow.getByRole('button').click();
  const pane = page.getByTestId('claim-pane');
  await expect(pane.getByTestId('claim-days')).toHaveText('払った日から 45 日後に申請');
  await expect(pane.getByTestId('claim-late')).toContainText('払った日から 30 日を過ぎた申請です（委員会の決まり）。');
  await expect(pane.getByTestId('claim-no-receipt')).toHaveText('領収書が付いていません。付けてもらうなら差し戻してください。');

  // Approved: the next claim opens by itself, and its 承認・差し戻す can be pressed only after a moment.
  await pane.getByTestId('claim-approve-account').selectOption({ label: '消耗品費' });
  await pane.getByTestId('claim-approve').click();
  await expect(page.locator('.books-advanced')).toContainText('次の確認待ちを開きました');
  const reject = page.getByTestId('claim-pane').getByTestId('claim-reject');
  await expect.poll(async () => (await reject.count()) === 1 && (await reject.isDisabled()), { intervals: [20], timeout: 5_000 }).toBe(true);
  await expect(reject).toBeEnabled();
});

test('差し戻しを取り消す: a claim sent back by mistake goes back to 確認待ち and is approved there', async ({ page, playwright, baseURL }) => {
  const member = await as(playwright, baseURL!, 'u-noaccess-d');
  const wrong = `合成の押し間違い ${RUN}`;
  const claim = await fileClaim(member, wrong, dayInJapan());
  // Another one waits: after 差し戻す the next claim opens in its place, with the way back above it.
  const second = `合成の次の申請 ${RUN}`;
  await fileClaim(member, second, dayInJapan());

  await loginAs(page, 'u-editor-c');
  await openTab(page, 'books');
  await openBooksSection(page, 'claims-review');
  await page.locator('.pay-list li', { hasText: wrong }).getByRole('button').click();
  const pane = page.getByTestId('claim-pane');
  await expect(pane.getByTestId('claim-unreject')).toHaveCount(0);
  await pane.getByTestId('claim-reject').click();
  await pane.getByLabel('差し戻しの理由（申請した人に見えます）').fill('合成の理由');
  await pane.getByRole('button', { name: '差し戻す', exact: true }).click();
  await page.getByRole('button', { name: '前の申請に戻る' }).click();
  await expect(pane.locator('h2')).toHaveText(wrong);
  await expect(pane.getByText('差し戻しの理由: 合成の理由')).toBeVisible();

  await pane.getByTestId('claim-unreject').click();
  await expect(page.getByTestId('claims-notice')).toHaveText(`${claim.number} の差し戻しを取り消し、確認待ちに戻しました。`);
  await expect(page.locator('.pay-list li', { hasText: wrong })).toContainText('確認待ち');
  await expect(pane.getByTestId('claim-unreject')).toHaveCount(0);
  await expect(pane.getByText('差し戻しの理由: 合成の理由')).toHaveCount(0);
  // Its member has nothing to send again.
  expect((await (await member.get(`/api/books/claims/${claim.id}`)).json()).claim).toMatchObject({ state: 'submitted', note: '' });
  await member.dispose();

  await pane.getByTestId('claim-approve-account').selectOption({ label: '消耗品費' });
  await pane.getByTestId('claim-approve').click();
  await expect(page.locator('.books-advanced')).toContainText(`${claim.number} を承認して`);

  // Found later in 返金済み・差し戻し: taken back, the list goes to 確認待ち with the claim.
  await page.locator('.pay-list li', { hasText: second }).getByRole('button').click();
  await pane.getByTestId('claim-reject').click();
  await pane.getByLabel('差し戻しの理由（申請した人に見えます）').fill('合成の理由');
  await pane.getByRole('button', { name: '差し戻す', exact: true }).click();
  await expect(page.locator('.pay-list li', { hasText: second })).toHaveCount(0);
  await page.getByRole('button', { name: /^返金済み・差し戻し/ }).click();
  await page.locator('.pay-list li', { hasText: second }).getByRole('button').click();
  await pane.getByTestId('claim-unreject').click();
  await expect(page.getByRole('button', { name: /^確認待ち/ })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('.pay-list li', { hasText: second })).toContainText('確認待ち');
});

test('会計設定: 立替の確認の決まり changes the claim form’s line and what the check says of a claim without a receipt', async ({ page, playwright, baseURL }) => {
  const member = await as(playwright, baseURL!, 'u-noaccess-d');
  const bare = `合成の領収書なし ${RUN}`;
  await fileClaim(member, bare, dayInJapan());
  await member.dispose();

  await loginAs(page, 'u-editor-c');
  await openTab(page, 'books');
  await openBooksSection(page, 'settings');
  await page.getByTestId('books-settings-cat-rules').click();
  const rules = page.getByTestId('claim-rules');
  await expect(rules.getByTestId('claim-rules-days')).toHaveText('払った日から 30 日以内');
  await expect(rules.getByTestId('claim-rules-receipt')).toHaveText('決めていない');
  await rules.getByTestId('claim-rules-edit').click();
  await rules.getByTestId('claim-rules-days-input').fill('400');
  await rules.getByTestId('claim-rules-save').click();
  await expect(rules.locator('.field-error')).toContainText('0〜365');
  await rules.getByTestId('claim-rules-days-input').fill('10');
  await rules.getByTestId('claim-rules-receipt-reject').check();
  await rules.getByTestId('claim-rules-save').click();
  await expect(rules.getByTestId('claim-rules-days')).toHaveText('払った日から 10 日以内');
  await expect(rules.getByTestId('claim-rules-receipt')).toHaveText('差し戻す');

  await openBooksSection(page, 'claims-review');
  await page.locator('.pay-list li', { hasText: bare }).getByRole('button').click();
  await expect(page.getByTestId('claim-pane').getByTestId('claim-no-receipt')).toHaveText('領収書が付いていません。委員会の決まりでは、領収書の無い申請は差し戻します。');
  // 申請する is on 立替の申請 (申請), not on 会計課's screen (2026-12-21).
  await expect(page.getByTestId('claim-new')).toHaveCount(0);
  await openBooksSection(page, 'claims');
  await page.getByTestId('claim-new').click();
  await expect(page.getByTestId('claim-rule')).toContainText('払った日から 10 日以内に申請してください。');
});

test('the 立替の確認・返金 switch counts 確認待ち and the claims paid back on the spot that wait for 承認, as やること says', async ({ page, playwright, baseURL }) => {
  const editor = await as(playwright, baseURL!, 'u-editor-c');
  const year = (await (await editor.get('/api/books/me')).json()).fiscalYear as number;
  const summary = await (await editor.get(`/api/books/summary?fiscalYear=${year}`)).json();
  await editor.dispose();
  const n = summary.claimsWaiting + (summary.sectionCounts.claimsSpot ?? 0);
  expect(n).toBeGreaterThan(0);
  await loginAs(page, 'u-editor-c');
  await openTab(page, 'books');
  // The switch shows the number; its words are read out (and said in やること).
  await expect(page.getByTestId('books-section-claims-review')).toContainText(`（確認待ちの立替精算（その場で返金した未承認を含む） ${n} 件）`);
  await expect(page.getByTestId('books-todo-claims-review')).toContainText('確認待ちの立替精算（その場で返金した未承認を含む）');
  // 立替の申請 (one's own claims) carries no count.
  await expect(page.getByTestId('books-section-claims')).toHaveText('立替の申請');
});
