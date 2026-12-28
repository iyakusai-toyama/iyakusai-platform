import { expect, test } from './fixtures.js';

// Synthetic trusted-proxy smoke: the browser talks to the local test-only proxy
// harness (tests/e2e/proxy-harness.mjs), which supplies the identity header.
test.use({ server: 'proxy' });

const as = (identity: string | null): { extraHTTPHeaders: Record<string, string> } => ({ extraHTTPHeaders: identity ? { 'x-harness-user': identity } : {} });

async function expectNoDemoControls(page: import('@playwright/test').Page) {
  await expect(page.getByTestId('demo-auth-banner')).toHaveCount(0);
  await expect(page.locator('button[data-persona]')).toHaveCount(0);
  for (const name of ['見る人を切り替える', 'サンプルをリセット', 'リセットする']) {
    await expect(page.getByRole('button', { name })).toHaveCount(0);
  }
  await expect(page.getByText('障害シミュレーション')).toHaveCount(0);
  await expect(page.getByText('同期で失敗させる受信箱')).toHaveCount(0);
}

test.describe('mapped editor', () => {
  test.use(as('editor-a@idp.example'));

  // This mode has no mail (app/docs/requirements.md H-R05, 2026-12-04): the proxy's user carries no per-request check of
  // being a current committee member, so the mail lists are refused (403) even with an edit grant. The same is checked
  // for every mapped user and every mail path in tests/api/proxy-auth.test.ts.
  test('sees the authenticated user and no mail: the mail lists are refused without a member check', async ({ page }) => {
    await page.goto('/#/all');
    await expect(page.getByTestId('proxy-auth-banner')).toContainText('合成データ');
    await expect(page.getByTestId('proxy-auth-banner')).toContainText('送信もできません');
    await expect(page.getByTestId('current-user')).toContainText('認証済みの利用者: 編集担当A（編集者（サポート・営業））');
    await expectNoDemoControls(page);

    // The mailbox column says so in one sentence: no load error with a retry, no "earlier answer", no empty list.
    const sidebar = page.getByRole('navigation', { name: '受信箱' });
    await expect(sidebar).toContainText('この認証方式ではメールを閲覧できません（現役委員であることを確認できないため）。');
    for (const text of ['受信箱を読み込めませんでした', '前回の内容を表示しています', '閲覧を許可された受信箱はありません。']) await expect(sidebar).not.toContainText(text);
    await expect(sidebar.getByRole('button', { name: '再試行' })).toHaveCount(0);
    await expect(sidebar.locator('[data-mailbox-id]')).toHaveCount(0);
    await expect(page.locator('button.thread')).toHaveCount(0);
    for (const url of ['/api/mailboxes', '/api/threads', '/api/labels']) {
      const res = await page.request.get(url);
      expect(res.status(), url).toBe(403);
      expect(await res.json(), url).toEqual({ error: 'forbidden', message: '現役委員であることを確認できません。' });
    }
  });
});

test.describe('mapped administrator', () => {
  test.use(as('admin@idp.example'));

  test('gets access administration and mock sync but no demo reset, fault or persona controls', async ({ page }) => {
    await page.goto('/#/all');
    await expect(page.getByTestId('current-user')).toContainText('デモ管理者');
    await expect(page.getByRole('heading', { name: /権限とモック同期/ })).toBeVisible();
    await expect(page.getByRole('button', { name: 'モック同期（差分）' })).toBeVisible();
    await expectNoDemoControls(page);

    // A write from the screen goes through the proxy and is done (the mail itself is not readable in this mode).
    await page.getByRole('button', { name: 'モック同期（差分）' }).click();
    await expect(page.getByTestId('sync-report')).toContainText(/同期結果: 取り込み \d+ ／ 重複 \d+ ／ 不正 0 ／ 失敗 0/);

    for (const url of ['/api/personas', '/api/demo/faults']) expect((await page.request.get(url)).status(), url).toBe(404);
    // A write with the (harness-translated) public Origin reaches routing: the demo route does not exist.
    expect((await page.request.post('/api/demo/reset', { headers: { origin: new URL(page.url()).origin } })).status()).toBe(404);
    // A write without Origin is refused before routing.
    expect((await page.request.post('/api/admin/sync', { data: {} })).status()).toBe(403);
  });
});

test.describe('session mode not confirmed', () => {
  test.use(as('editor-a@idp.example'));

  const failures: [string, (route: import('@playwright/test').Route) => Promise<void>][] = [
    ['server error', (route) => route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"internal","message":"サーバー内部でエラーが発生しました。"}' })],
    ['cross-origin refusal', (route) => route.fulfill({ status: 403, contentType: 'application/json', body: '{"error":"forbidden","message":"別オリジンからの API 要求は受け付けません。"}' })],
    ['network failure', (route) => route.abort('connectionrefused')],
  ];
  for (const [label, fail] of failures) {
    test(`${label} shows a neutral banner, never mock authentication, and no operations`, async ({ page }) => {
      await page.route('**/api/session', fail);
      await page.goto('/#/all');
      const banner = page.getByTestId('session-unavailable-banner');
      await expect(banner).toContainText('ログイン状態を確認できていません');
      await expect(banner).toContainText('合成データ');
      await expect(banner).toContainText('送信もできません');
      await expect(page.getByRole('alert')).toContainText('セッションを読み込めませんでした');
      await expect(page.getByTestId('proxy-auth-banner')).toHaveCount(0);
      await expect(page.getByTestId('demo-auth-banner')).toHaveCount(0);
      await expect(page.getByTestId('current-user')).toHaveCount(0);
      await expect(page.getByRole('navigation', { name: '受信箱' })).toHaveCount(0);
      await expectNoDemoControls(page);
    });
  }
});

test.describe('missing or unmapped identity', () => {
  for (const identity of [null, 'stranger@idp.example']) {
    test.describe(`identity ${identity ?? '(none)'}`, () => {
      test.use(as(identity));

      test('shows no mail, persona list or demo controls', async ({ page }) => {
        await page.goto('/#/all');
        await expect(page.getByTestId('proxy-auth-banner')).toBeVisible();
        await expect(page.getByRole('alert')).toContainText('セッションを読み込めませんでした');
        await expect(page.getByTestId('current-user')).toHaveCount(0);
        await expect(page.getByRole('navigation', { name: '受信箱' })).toHaveCount(0);
        await expectNoDemoControls(page);
      });
    });
  }
});
