import type { Page } from '@playwright/test';
import { expect, loginAs, resetSample, test as base } from './fixtures.js';

// AI からの確認待ち on the home screen (2027-01-01): a few are listed, many are one line until they are opened, and what
// is not wanted is put away together. The server's part is in tests/mailbox/mcp.test.ts; here its answers are synthetic
// (the demo has no connections from AI assistants).

// Putting away asks first: these tests answer the question themselves.
const test = base.extend<{ dialogs: string[] }>({
  dialogs: async ({ page }, use) => {
    const dialogs: string[] = [];
    page.on('dialog', (d) => {
      dialogs.push(d.message());
      void d.accept();
    });
    await use(dialogs);
  },
});

const DAY = 86_400_000;
const proposal = (n: number, kind: 'mail_approve' | 'board_post') => ({
  id: `mp_${String(n).padStart(32, '0')}`,
  body:
    kind === 'mail_approve'
      ? { kind, approvalId: `ar_${String(n).padStart(16, '0')}`, expectedVersion: 1, sendAt: null, comment: '' }
      : { kind, notice: { title: `合成のお知らせ ${n}`, body: '合成の本文', important: false, departments: [], startsOn: null, endsOn: null } },
  clientName: 'assistant.example.invalid',
  createdAt: new Date(Date.now() - n * 60_000).toISOString(),
  expiresAt: new Date(Date.now() + DAY).toISOString(),
});

/** The server's list, kept here: what is put away is gone from it. */
async function waiting(page: Page, mails: number, notices: number) {
  const state = { list: [...Array.from({ length: mails }, (_, i) => proposal(i + 1, 'mail_approve')), ...Array.from({ length: notices }, (_, i) => proposal(i + 101, 'board_post'))], asked: [] as string[][], refuse: false };
  await page.route('**/api/mcp/proposals', (route) => route.fulfill({ json: { proposals: state.list } }));
  await page.route('**/api/mcp/proposals/dismiss', (route) => {
    if (state.refuse) return route.fulfill({ status: 503, json: { error: 'unavailable', message: '合成の失敗です。' } });
    const { ids } = route.request().postDataJSON() as { ids: string[] };
    state.asked.push(ids);
    state.list = state.list.filter((p) => !ids.includes(p.id));
    return route.fulfill({ json: { dismissed: ids.length } });
  });
  return state;
}

test.beforeEach(async ({ page }) => {
  await resetSample(page);
});

for (const width of [1280, 375]) {
  test(`many are one line until they are opened, and are put away together (${width}px)`, async ({ page, dialogs }) => {
    const state = await waiting(page, 40, 2);
    await page.setViewportSize({ width, height: 780 });
    await loginAs(page, 'u-editor-c');
    await page.goto('/#/home');
    const panel = page.getByTestId('home-ai');
    await expect(panel.getByRole('heading', { name: 'AI からの確認待ち（42 件）' })).toBeVisible();
    await expect(page.getByTestId('home-ai-kinds')).toHaveText('メールの承認 40 件、掲示板への投稿 2 件');
    await expect(panel.getByTestId('ai-proposal').first()).toBeHidden();
    expect((await panel.boundingBox())!.height).toBeLessThan(320);

    const fold = page.getByTestId('home-ai-fold');
    await fold.click();
    await expect(panel.getByTestId('ai-proposal')).toHaveCount(42);
    await expect(fold).toHaveAttribute('aria-expanded', 'true');
    await fold.click();
    await expect(panel.getByTestId('ai-proposal').first()).toBeHidden();

    // Refused at first: said there, and nothing is gone.
    state.refuse = true;
    await page.getByTestId('home-ai-dismiss-all').click();
    await expect(page.getByTestId('home-ai-error')).toContainText('合成の失敗です。');
    state.refuse = false;
    await page.getByTestId('home-ai-dismiss-all').click();
    await expect(page.getByTestId('home-ai-last')).toHaveText('42 件を取りやめました。何も実行していません。');
    expect(state.asked).toHaveLength(1);
    expect(state.asked[0]).toHaveLength(42);
    expect(dialogs).toHaveLength(2);
    expect(dialogs[0]).toContain('確認待ち 42 件を、すべて取りやめますか？ 何も実行されません。');
    await expect(page.getByTestId('attention-ai')).toHaveCount(0);
    const size = await page.evaluate(() => ({ content: document.documentElement.scrollWidth, viewport: innerWidth }));
    expect(size.content, 'no sideways scroll').toBeLessThanOrEqual(size.viewport);
  });
}

test('a few are listed as they are, and one being read stays open when more arrive', async ({ page }) => {
  const state = await waiting(page, 0, 3);
  await loginAs(page, 'u-editor-c');
  await page.goto('/#/home');
  const panel = page.getByTestId('home-ai');
  await expect(panel.getByTestId('ai-proposal')).toHaveCount(3);
  await expect(page.getByTestId('home-ai-fold')).toHaveCount(0);
  await panel.getByTestId('ai-proposal-open').first().click();
  await expect(panel.getByText('合成の本文')).toBeVisible();
  // One of the others is put away, and two more came meanwhile.
  await page.route('**/api/mcp/proposals/*/settle', (route) => {
    state.list = [...state.list.slice(0, 2), proposal(201, 'board_post'), proposal(202, 'board_post')];
    return route.fulfill({ json: { settled: true } });
  });
  await panel.getByTestId('ai-proposal').nth(2).getByTestId('ai-proposal-open').click();
  await panel.getByTestId('ai-proposal').nth(2).getByTestId('ai-proposal-dismiss').click();
  await expect(panel.getByRole('heading', { name: 'AI からの確認待ち（4 件）' })).toBeVisible();
  await expect(panel.getByText('合成の本文')).toBeVisible();
});
