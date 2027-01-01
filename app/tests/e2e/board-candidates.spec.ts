import type { Page } from '@playwright/test';
import { expect, loginAs, resetSample, test } from './fixtures.js';

// お知らせの候補 (2026-12-28): the drafts the Bot found, in the row of 事務. The demo's own three
// (src/server/bulletin/seed.ts); the demo has no Bot, so the search's answers are stand-ins.

const drafts = (page: Page) => page.getByTestId('board-candidate');

test('a draft is marked as not needed and brought back where it is, and made into a notice once', async ({ page }) => {
  await resetSample(page);
  await loginAs(page, 'u-editor-a');
  await page.goto('/#/board');
  await expect(page.getByTestId('office-candidates')).toContainText('3');
  await page.getByTestId('office-candidates').click();
  await expect(page).toHaveURL(/#\/board\/candidates$/);
  await expect(page).toHaveTitle(/^お知らせの候補｜/);
  await expect(drafts(page)).toHaveCount(3);
  await expect(page.getByTestId('candidates-search')).toHaveCount(0);

  // 不要: the row stays, nothing moves, and the way back is on it.
  const second = drafts(page).nth(1);
  const top = async () => (await drafts(page).nth(2).boundingBox())!.y - (await drafts(page).nth(0).boundingBox())!.y;
  const before = await top();
  await second.getByTestId('candidate-dismiss').click();
  await expect(second).toHaveAttribute('data-status', 'dismissed');
  await expect(second.getByTestId('candidate-reopen')).toBeFocused();
  await expect(drafts(page)).toHaveCount(3);
  expect(Math.abs((await top()) - before)).toBeLessThanOrEqual(40);
  await expect(page.getByTestId('candidates-list-open')).toContainText('2');
  await page.getByTestId('candidates-list-handled').click();
  await expect(drafts(page)).toHaveCount(1);
  await drafts(page).getByTestId('candidate-reopen').click();
  await expect(page.getByTestId('candidates-list-open')).toContainText('3');
  await page.getByTestId('candidates-list-open').click();
  await expect(drafts(page)).toHaveCount(3);

  // The form is filled in from the draft, with what it is from beside it.
  const title = await drafts(page).first().getByRole('heading').innerText();
  await drafts(page).first().getByTestId('candidate-use').click();
  await expect(page.getByTestId('bulletin-title')).toHaveValue(title);
  await expect(page.getByTestId('bulletin-important')).toBeChecked();
  await expect(page.getByTestId('bulletin-ends')).not.toHaveValue('');
  await expect(page.getByRole('region', { name: '元の記録' })).toContainText('#全体連絡');
  await page.getByRole('button', { name: 'キャンセル' }).click();
  await expect(page).toHaveURL(/#\/board\/candidates$/);
  await drafts(page).first().getByTestId('candidate-use').click();
  const form = page.url();
  await page.getByTestId('bulletin-title').fill('直した件名です');
  await page.getByTestId('bulletin-submit').click();
  await expect(page).toHaveURL(/#\/board\?p=bb_[0-9a-f]{16}$/);
  await expect(page.getByTestId('bulletin-row').filter({ hasText: '直した件名です' })).toHaveCount(1);
  await expect(page.getByTestId('office-candidates')).toContainText('2');
  // Opened again (Back, or a second person): it says so, and there is no form to send twice.
  await page.goto(form);
  await expect(page.getByTestId('candidate-taken')).toBeVisible();
  await expect(page.getByTestId('bulletin-form')).toHaveCount(0);
  await page.getByRole('link', { name: 'お知らせを見る' }).click();
  await expect(page.getByTestId('bulletin-body-text')).toBeVisible();
});

test('a search: the button waits while the Bot reads, and the list is read again when it has ended', async ({ page }) => {
  await loginAs(page, 'u-viewer-b');
  const status = { available: true, state: 'done', at: '2026-12-27T00:00:00.000Z', byName: '合成 太郎', messages: 12, found: 0, backlog: 4, problem: null };
  let search: Record<string, unknown> = status;
  let looks = 0;
  await page.route('**/api/bulletin/candidates?list=*', async (route) => {
    looks++;
    const json = await (await route.fetch()).json();
    await route.fulfill({ json: { ...json, search } });
  });
  await page.route('**/api/bulletin/candidates/search', (route) => {
    search = { ...status, state: 'running', byName: '合成 花子' };
    return route.fulfill({ json: { ...search, state: 'waiting' } });
  });
  await page.clock.install();
  await page.goto('/#/board/candidates');
  const line = page.getByTestId('candidates-status');
  await expect(line).toContainText('新着 12 件を読みました。候補はありませんでした。まだ読んでいない新着が 4 件あります。');
  await page.getByTestId('candidates-search').click();
  await expect(line).toContainText('合成 花子さんが依頼しました');
  await expect(page.getByTestId('candidates-search')).toBeDisabled();
  await page.clock.runFor(10_500);
  await expect(line).toContainText('抽出しています');
  search = { ...status, state: 'failed', problem: 'Bot の AI が、いま答えられません。' };
  const seen = looks;
  await page.clock.runFor(10_500);
  await expect(line).toContainText('失敗しました。Bot の AI が、いま答えられません。');
  await expect(page.getByTestId('candidates-search')).toBeEnabled();
  expect(looks).toBeGreaterThan(seen + 1);
});

test('a draft is given back with a comment, and corrected where it is', async ({ page }) => {
  await loginAs(page, 'u-viewer-b');
  const search = { available: true, state: 'done', at: '2026-12-27T00:00:00.000Z', byName: '合成 太郎', messages: 12, found: 3, backlog: 0, problem: null };
  // The draft as the stand-in for the server has it now, over what the demo answers.
  let now: Record<string, unknown> = {};
  let sent: unknown = null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let first: any = null;
  await page.route('**/api/bulletin/candidates?list=*', async (route) => {
    const json = await (await route.fetch()).json();
    first ??= json.items[0];
    await route.fulfill({ json: { ...json, items: json.items.map((c: { id: string }) => (c.id === first.id ? { ...c, ...now } : c)), search } });
  });
  const returned = { state: 'waiting', comment: '場所も入れて', byName: '合成 花子', at: '2026-12-28T00:00:00.000Z', note: null, problem: null, before: null };
  await page.route('**/api/bulletin/candidates/*/return', async (route) => {
    sent = route.request().postDataJSON();
    now = { returned };
    await route.fulfill({ json: { candidate: { ...first, ...now } } });
  });
  await page.clock.install();
  await page.goto('/#/board/candidates');
  const card = drafts(page).first();
  const field = card.getByTestId('candidate-comment');
  await card.getByTestId('candidate-return').click();
  await expect(field).toBeFocused();
  await card.getByRole('button', { name: 'キャンセル' }).click();
  await expect(card.getByTestId('candidate-return')).toBeFocused();
  await card.getByTestId('candidate-return').click();
  await card.getByTestId('candidate-return-send').click();
  await expect(card.getByRole('alert')).toContainText('どう直してほしいか');
  await field.fill('場所も入れて');
  await card.getByTestId('candidate-return-send').click();
  const told = card.getByTestId('candidate-returned');
  await expect(told).toContainText('合成 花子さんが差し戻しました');
  await expect(told).toBeFocused();
  expect(sent).toEqual({ comment: '場所も入れて' });
  await expect(card.getByTestId('candidate-return')).toHaveCount(0);

  // Another row dealt with meanwhile stays when the correction comes.
  await drafts(page).nth(1).getByTestId('candidate-dismiss').click();
  await expect(drafts(page).nth(1)).toHaveAttribute('data-status', 'dismissed');
  const file = { kind: 'file', label: '合成の総務/会場の手引き.pdf', author: '', at: '2026-12-18T15:00:00.000Z', excerpt: '集会室は 2 階です。', url: 'https://drive.google.com/open?id=synthetic' };
  now = {
    title: '直した件名です',
    sources: [...first.sources, file, { ...file, label: '合成の古い手引き.pdf', at: null, excerpt: '', url: null }],
    returned: { ...returned, state: 'done', note: '場所を入れました。', before: { title: first.title, body: first.body, important: true, departments: [], endsOn: null } },
  };
  await page.clock.runFor(10_500);
  await expect(card.getByRole('heading')).toHaveText('直した件名です');
  await expect(told).toContainText('Bot から：場所を入れました。');
  await card.getByText('書き直す前の下書き').click();
  await expect(told).toContainText(first.title);
  // What the Bot looked up is among what the draft is from, with the way to it.
  await card.getByText('元の記録（3 件）').click();
  const looked = card.getByRole('listitem').filter({ hasText: '会場の手引き.pdf' });
  await expect(looked).toContainText('2026年12月19日（土） 更新');
  await expect(looked).toContainText('集会室は 2 階です。');
  await expect(looked.getByRole('link', { name: 'Google ドライブで開く' })).toHaveAttribute('href', file.url);
  await expect(card.getByRole('listitem').filter({ hasText: '古い手引き.pdf' })).toHaveText('合成の古い手引き.pdf');
  await expect(drafts(page).nth(1)).toHaveAttribute('data-status', 'dismissed');
  await drafts(page).nth(1).getByTestId('candidate-reopen').click();

  // One that failed: the comment is there to send again.
  now = { returned: { ...returned, state: 'failed', problem: 'Bot の AI が、いま答えられません。' } };
  await page.reload();
  await expect(told).toContainText('Bot の AI が、いま答えられません。下書きは前のままです。');
  await card.getByTestId('candidate-return').click();
  await expect(field).toHaveValue('場所も入れて');
});

for (const width of [1280, 375]) {
  test(`the drafts and the form at ${width}px: nothing runs out of the screen, and a long text folds`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await loginAs(page, 'u-viewer-b');
    const long = `${'長い本文の一行です。'.repeat(12)}\n`.repeat(8);
    await page.route('**/api/bulletin/candidates?list=*', async (route) => {
      const json = await (await route.fetch()).json();
      json.items[0].body = `${long}https://example.invalid/${'a'.repeat(200)}`;
      json.items[0].returned = { state: 'done', comment: `https://example.invalid/${'b'.repeat(200)}`, byName: '合成 花子', at: '2026-12-28T00:00:00.000Z', note: '直しました。', problem: null, before: { ...json.items[0] } };
      json.search.available = true;
      await route.fulfill({ json });
    });
    await page.goto('/#/board/candidates');
    const first = drafts(page).first();
    const height = async () => (await first.boundingBox())!.height;
    await expect(first).toBeVisible();
    const folded = await height();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await first.getByRole('button', { name: '本文をすべて表示' }).click();
    expect(await height()).toBeGreaterThan(folded);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await first.getByText('書き直す前の下書き').click();
    await first.getByTestId('candidate-return').click();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await first.getByRole('button', { name: 'キャンセル' }).click();
    await first.getByTestId('candidate-use').click();
    await expect(page.getByTestId('bulletin-form')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  });
}
