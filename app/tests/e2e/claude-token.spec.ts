import type { Page } from '@playwright/test';
import { expect, test } from './fixtures.js';

// 設定 › Bot の AI（Claude）(2026-12-11, docs/contracts/claude-token.md): the state of the host tool and of the token now
// (its length and fingerprint only), a replacement in two steps — the token pasted into a password field of its own
// (autocomplete off, never shown again), then the login password typed again in another form — the request followed
// every 5 seconds until the host says how it ended, a waiting request withdrawn, and the part left off the list when
// the host tool is not set up or the person may not replace the token. The server is answered by the test (synthetic
// data only); its own rules are in tests/unit/claude-token.test.ts and tests/api/claude-token-discord.test.ts.

const REQUEST_ID = '0123456789abcdef0123456789abcdef';
/** A synthetic token, built at run time (not written in one piece in the source). */
const TOKEN = ['sk', 'ant', 'oat01', ''].join('-') + 'e2e' + 'Q'.repeat(92);

const session = {
  demoAuthentication: false,
  authMode: 'discord',
  user: { id: 'iy-00000001', displayName: '合成 委員長', roleLabel: '総務部', canManageAccess: true },
  account: { initialLoginId: 'iy-00000001', studentId: '20000001', temporaryStaff: false, departments: ['総務部'], signIn: { previousLoginAt: null, failedSince: 0 }, loginEmail: null },
  degraded: false,
  passwordPolicy: { minLength: 12, maxLength: 128 },
  sessionDays: 14,
  emailLogin: false,
};

const host = (o: Record<string, unknown> = {}) => ({
  accepting: true,
  reason: '',
  keyFingerprint: 'f'.repeat(64),
  keyCreatedAt: '2026-12-10T00:00:00.000Z',
  maxTokenLength: 300,
  current: { length: 108, sha256: '0123abcd' },
  checkedAt: '2026-12-11T02:50:00.000Z',
  cancellable: true,
  ...o,
});

const statusOf = (phase: string, o: Record<string, unknown> = {}) => ({
  state: 'ok',
  value: {
    requestId: REQUEST_ID,
    phase,
    message:
      phase === 'done'
        ? '新しい長期トークンに入れ替え、試しの問い合わせで確認しました（答えたモデル：claude-opus-5）。'
        : phase === 'failed'
          ? '試しの問い合わせで Claude が認証を受け付けなかった（トークンが正しくない・期限が切れているなど）ので、前の設定に戻しました。Bot は前のトークンのままです。'
          : '新しいトークンを Bot の設定に書きました。試しの問い合わせで確認しています（最長 4 分）。',
    token: { length: TOKEN.length, sha256: '89abcdef' },
    model: phase === 'done' ? 'claude-opus-5' : null,
    requestedBy: { userId: 'iy-00000001', name: '合成 委員長' },
    startedAt: '2026-12-11T03:00:10.000Z',
    updatedAt: '2026-12-11T03:00:40.000Z',
    finishedAt: phase === 'done' || phase === 'failed' ? '2026-12-11T03:00:40.000Z' : null,
    ...o,
  },
});

type State = 'idle' | 'pending' | 'verifying' | 'done' | 'failed' | 'refusing' | 'absent' | 'forbidden';
type Sent = { path: string; body: Record<string, unknown> };

/** A tiny stand-in for the server: the answer follows `state.now`, set by the test. */
async function serve(page: Page, initial: State) {
  const state = { now: initial };
  const sent: Sent[] = [];
  const view = () => {
    const base = {
      readAt: '2026-12-11T03:00:00.000Z',
      installed: true,
      editors: 'master',
      host: host(),
      stale: false,
      status: { state: 'missing' } as unknown,
      request: { state: 'missing' } as unknown,
      canRequest: true,
      blocked: null as string | null,
      maxTokenLength: 300,
      canCancel: false,
      cancelBlocked: null as string | null,
      withdrawnId: null as string | null,
    };
    const waiting = { state: 'ok', value: { id: REQUEST_ID, token: { length: TOKEN.length, sha256: '89abcdef' }, requestedAt: '2026-12-11T03:00:05.000Z', requestedBy: { userId: 'iy-00000001', name: '合成 委員長' } } };
    switch (state.now) {
      case 'pending':
        return { ...base, request: waiting, canRequest: false, blocked: '前の依頼を、サーバーの道具がまだ受け付けていません。', canCancel: true };
      case 'verifying':
        return { ...base, status: statusOf('verifying'), canRequest: false, blocked: '入れ替えが進んでいます（確認中）。終わってから依頼できます。' };
      case 'done':
        return { ...base, host: host({ current: { length: TOKEN.length, sha256: '89abcdef' } }), status: statusOf('done'), canRequest: false, blocked: '依頼は 1 分に 1 回までです。少し待ってから再読み込みしてください。' };
      case 'failed':
        return { ...base, status: statusOf('failed') };
      case 'refusing':
        return { ...base, host: host({ accepting: false, reason: '合成：Bot の設定に ANTHROPIC_* が残っています（別の接続先の設定）。' }), canRequest: false, blocked: '合成：Bot の設定に ANTHROPIC_* が残っています（別の接続先の設定）。' };
      case 'absent':
        return { ...base, installed: false, host: null, canRequest: false, blocked: 'この機能はサーバーに置かれていません（サーバーの道具の申告 host.json がありません）。' };
      default:
        return base;
    }
  };
  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const method = request.method();
    if (path === '/api/session') return route.fulfill({ json: session });
    if (path === '/api/claude-token' && method === 'GET') {
      if (state.now === 'forbidden') return route.fulfill({ status: 404, json: { error: 'not_found', message: '対象が見つからないか、閲覧権限がありません。' } });
      return route.fulfill({ json: view() });
    }
    if (path === '/api/auth/reauth' && method === 'POST') {
      const body = request.postDataJSON() as Record<string, unknown>;
      sent.push({ path, body });
      if (body.password !== '合成のパスワード-0001') return route.fulfill({ status: 401, json: { error: 'rejected', message: 'パスワードが正しくありません。' } });
      return route.fulfill({ json: { ok: true } });
    }
    if (path === '/api/claude-token/replace' && method === 'POST') {
      sent.push({ path, body: request.postDataJSON() as Record<string, unknown> });
      state.now = 'pending';
      return route.fulfill({ json: view() });
    }
    if (path === '/api/claude-token/cancel' && method === 'POST') {
      sent.push({ path, body: request.postDataJSON() as Record<string, unknown> });
      state.now = 'idle';
      return route.fulfill({ json: view() });
    }
    return route.fulfill({ status: 404, json: { error: 'not_found', message: 'API が見つかりません。' } });
  });
  return { state, sent };
}

async function open(page: Page) {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.clock.install({ time: new Date('2026-12-11T03:00:00.000Z') });
  await page.goto('/#/settings/claude');
  await expect(page.getByTestId('settings-section-claude')).toBeVisible();
}

test('a master pastes a new token, types the password again and follows the replacement to its end', async ({ page }) => {
  const { state, sent } = await serve(page, 'idle');
  await open(page);
  await expect(page.getByTestId('settings-section-claude')).toHaveText(/Bot の AI（Claude）/);
  await expect(page.getByTestId('claude-token-accepting')).toHaveText('受け付けています');
  await expect(page.getByTestId('claude-token-current')).toHaveText('108 文字・指紋 0123abcd');

  // Step 1: a password field of its own, without autocomplete, and how to get a token.
  await page.getByTestId('claude-token-start').click();
  const input = page.getByTestId('claude-token-input');
  await expect(input).toHaveAttribute('type', 'password');
  await expect(input).toHaveAttribute('autocomplete', 'off');
  await expect(page.getByTestId('claude-token-step1').locator('input')).toHaveCount(1);
  await page.getByTestId('claude-token-how').locator('summary').click();
  await expect(page.getByTestId('claude-token-how')).toContainText('claude setup-token');

  // A token too short is refused here, without sending anything.
  await input.fill('x'.repeat(20));
  await page.getByTestId('claude-token-next').click();
  await expect(page.getByTestId('claude-token-step1').getByRole('alert')).toContainText('短すぎます');
  expect(sent).toEqual([]);

  // Pasted with the spaces and line break of a terminal: trimmed. Only its length is shown.
  await input.fill(`  ${TOKEN}\n`);
  await page.getByTestId('claude-token-next').click();
  const confirm = page.getByTestId('claude-token-confirm');
  await expect(page.getByTestId('claude-token-length')).toContainText(`${TOKEN.length} 文字のトークンに入れ替えます`);
  await expect(page.getByTestId('claude-token-input')).toHaveCount(0);
  // The login password is in another form than the token's field.
  await expect(confirm.locator('form input')).toHaveCount(1);
  await expect(confirm.locator('form input')).toHaveAttribute('autocomplete', 'current-password');
  expect(await page.content()).not.toContain(TOKEN);

  // A wrong password stops before the request.
  await page.getByTestId('claude-token-password').fill('まちがい-0000');
  await page.getByTestId('claude-token-submit').click();
  await expect(confirm.getByRole('alert')).toHaveText('パスワードが正しくありません。');
  expect(sent.map((s) => s.path)).toEqual(['/api/auth/reauth']);

  await page.getByTestId('claude-token-password').fill('合成のパスワード-0001');
  await page.getByTestId('claude-token-submit').click();
  await expect(page.getByTestId('claude-token-sent')).toContainText('入れ替えを依頼しました');
  expect(sent.map((s) => s.path)).toEqual(['/api/auth/reauth', '/api/auth/reauth', '/api/claude-token/replace']);
  expect(sent[2]!.body).toEqual({ token: TOKEN });
  await expect(page.getByTestId('claude-token-progress')).toContainText('サーバーの道具が受け付けるのを待っています');
  await expect(page.getByTestId('claude-token-progress')).toContainText(`${TOKEN.length} 文字・指紋 89abcdef`);
  await expect(page.getByTestId('claude-token-start')).toHaveCount(0);
  expect(await page.content()).not.toContain(TOKEN);

  // Read again every 5 seconds: the trial question, then the end.
  state.now = 'verifying';
  await page.clock.fastForward(5_000);
  await expect(page.getByTestId('claude-token-progress')).toContainText('確認中');
  await expect(page.getByTestId('claude-token-progress')).toContainText('試しの問い合わせで確認しています');
  state.now = 'done';
  await page.clock.fastForward(5_000);
  const last = page.getByTestId('claude-token-last');
  await expect(last).toContainText('入れ替えました');
  await expect(last).toContainText('合成 委員長');
  await expect(last).toContainText('claude-opus-5');
  await expect(page.getByTestId('claude-token-current')).toHaveText(`${TOKEN.length} 文字・指紋 89abcdef`);
  await expect(page.getByTestId('claude-token-progress')).toHaveCount(0);
  await expect(page.getByTestId('claude-token-sent')).toHaveCount(0); // the result stands in place of 依頼しました
  expect(await page.content()).not.toContain(TOKEN);
});

test('キャンセル and 戻る leave nothing sent and forget the token', async ({ page }) => {
  const { sent } = await serve(page, 'idle');
  await open(page);
  await page.getByTestId('claude-token-start').click();
  await page.getByTestId('claude-token-input').fill(TOKEN);
  await page.getByTestId('claude-token-next').click();
  await page.getByTestId('claude-token-confirm').getByRole('button', { name: '戻る' }).click();
  await expect(page.getByTestId('claude-token-input')).toHaveValue('');
  await page.getByTestId('claude-token-step1').getByRole('button', { name: 'キャンセル' }).click();
  await expect(page.getByTestId('claude-token-step1')).toHaveCount(0);
  await page.getByTestId('claude-token-start').click();
  await expect(page.getByTestId('claude-token-input')).toHaveValue('');
  expect(sent).toEqual([]);
});

test('a failed replacement says it went back to the settings before', async ({ page }) => {
  await serve(page, 'failed');
  await open(page);
  const last = page.getByTestId('claude-token-last');
  await expect(last).toContainText('失敗しました');
  await expect(last).toContainText('前の設定に戻しました');
  await expect(page.getByTestId('claude-token-start')).toBeVisible();
});

test('a master withdraws a request the host has not taken yet', async ({ page }) => {
  const { sent } = await serve(page, 'pending');
  await open(page);
  await expect(page.getByTestId('claude-token-progress')).toContainText('入れ替えを依頼しました');
  await page.getByTestId('claude-token-cancel').click();
  await expect(page.getByTestId('claude-token-sent')).toHaveText('依頼を取り消しました。Bot の設定は変わっていません。');
  expect(sent).toEqual([{ path: '/api/claude-token/cancel', body: { id: REQUEST_ID } }]);
  await expect(page.getByTestId('claude-token-progress')).toHaveCount(0);
  await expect(page.getByTestId('claude-token-start')).toBeVisible();
});

test('a host that does not accept shows why instead of the button', async ({ page }) => {
  await serve(page, 'refusing');
  await open(page);
  await expect(page.getByTestId('claude-token-accepting')).toContainText('受け付けていません（合成：Bot の設定に ANTHROPIC_* が残っています');
  await expect(page.getByTestId('claude-token-blocked')).toContainText('今は入れ替えられません：合成：Bot の設定に ANTHROPIC_* が残っています');
  await expect(page.getByTestId('claude-token-start')).toHaveCount(0);
});

for (const [state, why] of [
  ['absent', 'without the host tool (no host.json)'],
  ['forbidden', 'for someone who may not replace the token'],
] as const) {
  test(`the part is not listed ${why}`, async ({ page }) => {
    await serve(page, state);
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto('/#/settings/claude');
    await expect(page.getByRole('heading', { name: '設定', exact: true, level: 2 })).toBeAttached();
    await expect(page.getByTestId('settings-section-account')).toBeVisible();
    await expect(page.getByTestId('settings-section-claude')).toHaveCount(0);
    await expect(page.getByTestId('claude-token')).toHaveCount(0);
  });
}

test.describe('on a phone', () => {
  test.use({ hasTouch: true, isMobile: true });

  test('both steps fit without a sideways scroll, with 44px buttons', async ({ page }) => {
    await serve(page, 'idle');
    await page.setViewportSize({ width: 375, height: 812 });
    await page.clock.install({ time: new Date('2026-12-11T03:00:00.000Z') });
    await page.goto('/#/settings/claude');
    await expect(page.getByTestId('claude-token-current')).toBeVisible();
    const overflow = () => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(await overflow()).toBeLessThanOrEqual(0);
    await page.getByTestId('claude-token-start').click();
    await page.getByTestId('claude-token-input').fill(TOKEN);
    await page.getByTestId('claude-token-how').locator('summary').click();
    expect(await overflow()).toBeLessThanOrEqual(0);
    expect((await page.getByTestId('claude-token-next').boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await page.getByTestId('claude-token-next').click();
    await expect(page.getByTestId('claude-token-password')).toBeVisible();
    expect(await overflow()).toBeLessThanOrEqual(0);
    expect((await page.getByTestId('claude-token-submit').boundingBox())!.height).toBeGreaterThanOrEqual(44);
  });
});
