import type { Page } from '@playwright/test';
import { expect, test } from './fixtures.js';

// 設定 › システムの更新 (2026-12-11, master administrators): the versions, the changes with their links and the rental
// warning are shown; the button opens a confirmation that asks for the password, which is typed again
// (POST /api/auth/reauth) before the request; the progress is read every 10 seconds, the swap's outage is said as
// such, and the end asks for a reload. A request the host has not taken yet is withdrawn when the server allows it
// (取り消し, §14), and with a tool from before it only a request left for long says why it cannot be. The server is answered
// by the test (synthetic data only); its own rules are in tests/unit/app-update.test.ts and
// tests/api/app-update-discord.test.ts.

const CURRENT = 'a'.repeat(40);
const MAIN = 'b'.repeat(40);
const REQUEST_ID = '0123456789abcdef0123456789abcdef';
const REPO = 'https://github.com/iyakusai-toyama/iyakusai-platform';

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

const available = (o: Record<string, unknown> = {}) => ({
  state: 'ok',
  value: {
    checkedAt: '2026-12-11T02:50:00.000Z',
    current: { tag: 'app-20261210', commit: CURRENT },
    main: { commit: MAIN, committedAt: '2026-12-11T01:00:00.000Z', ci: 'success' },
    updatable: true,
    reason: '',
    changes: [
      { commit: 'c'.repeat(40), pr: 231, title: '合成の変更 その 1' },
      { commit: 'd'.repeat(40), pr: null, title: '合成の変更 その 2' },
    ],
    rentalChanged: true,
    swChanged: false,
    refreshRequests: false,
    cancellable: false,
    ...o,
  },
});

const statusOf = (phase: string, o: Record<string, unknown> = {}) => ({
  state: 'ok',
  value: {
    requestId: REQUEST_ID,
    phase,
    message: phase === 'done' ? '更新しました。' : '合成：入れ替えています。',
    from: { tag: 'app-20261210', commit: CURRENT },
    to: { tag: 'app-20261211', commit: MAIN },
    requestedBy: { userId: 'iy-00000001', name: '合成 委員長' },
    startedAt: '2026-12-11T03:00:10.000Z',
    updatedAt: '2026-12-11T03:01:00.000Z',
    finishedAt: phase === 'done' ? '2026-12-11T03:02:00.000Z' : null,
    ...o,
  },
});

type State = 'idle' | 'pending' | 'withdrawable' | 'left' | 'withdrawn' | 'deploying' | 'down' | 'done' | 'absent' | 'blocked' | 'forbidden' | 'checkable' | 'checking' | 'checked';
type Sent = { path: string; body: Record<string, unknown> };

/** A tiny stand-in for the server: the screen's answer follows `state.now`, set by the test. */
async function serve(page: Page, initial: State) {
  const state = { now: initial };
  const sent: Sent[] = [];
  const view = () => {
    const base = {
      readAt: '2026-12-11T03:00:00.000Z',
      installed: true,
      available: available(),
      status: { state: 'missing' },
      request: { state: 'missing' },
      stale: false,
      canRequest: false,
      blocked: null as string | null,
      refreshPending: false,
      canRefresh: false,
      refreshBlocked: 'サーバーの道具が「今すぐ確かめる」にまだ対応していません（1 時間ごとに確かめています）。' as string | null,
      canCancel: false,
      cancelBlocked: null as string | null,
      withdrawnId: null as string | null,
    };
    const waiting = { state: 'ok', value: { version: 1, id: REQUEST_ID, kind: 'update', commit: MAIN, requestedAt: '2026-12-11T03:00:05.000Z', requestedBy: { userId: 'iy-00000001', name: '合成 委員長' } } };
    const notTaken = '前の依頼を、サーバーの道具がまだ受け付けていません。';
    const before = 'サーバーの更新の道具が取り消しに対応していません（道具を新しい版に入れ替えると取り消せます）。';
    switch (state.now) {
      case 'checkable':
        return { ...base, available: available({ refreshRequests: true }), canRequest: true, canRefresh: true, refreshBlocked: null };
      case 'checking':
        return { ...base, available: available({ refreshRequests: true }), canRequest: true, refreshPending: true, refreshBlocked: '確かめる依頼を、サーバーの道具がまだ受け取っていません。' };
      case 'checked':
        return { ...base, available: available({ refreshRequests: true, checkedAt: '2026-12-11T03:00:15.000Z' }), canRequest: true, refreshBlocked: '今確かめたばかりです。1 分たってから押せます。' };
      case 'absent':
        return { ...base, installed: false, available: { state: 'missing' }, blocked: 'この機能はまだ置かれていません（サーバーに更新の道具が入っていません）。' };
      case 'blocked':
        return { ...base, available: available({ updatable: false, reason: '合成：main の CI がまだ終わっていません。' }), blocked: '合成：main の CI がまだ終わっていません。' };
      case 'pending':
        return { ...base, request: waiting, blocked: notTaken, cancelBlocked: before };
      case 'withdrawable':
        return { ...base, available: available({ refreshRequests: true, cancellable: true }), request: waiting, blocked: notTaken, canCancel: true, refreshBlocked: '更新の依頼が進んでいます。終わるとサーバーの道具が確かめ直します。' };
      case 'withdrawn':
        return { ...base, canRequest: true, withdrawnId: REQUEST_ID };
      case 'left':
        return { ...base, readAt: '2026-12-11T03:20:10.000Z', request: waiting, blocked: notTaken, cancelBlocked: before };
      case 'deploying':
        return { ...base, status: statusOf('deploying'), blocked: '更新が進んでいます（入れ替えています）。終わってから依頼できます。' };
      case 'done':
        return { ...base, readAt: '2026-12-11T03:02:10.000Z', available: available({ current: { tag: 'app-20261211', commit: MAIN }, changes: [], rentalChanged: false }), status: statusOf('done'), canRequest: true };
      default:
        return { ...base, canRequest: true };
    }
  };
  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const method = request.method();
    if (path === '/api/session') return route.fulfill({ json: session });
    if (path === '/api/app-update' && method === 'GET') {
      if (state.now === 'forbidden') return route.fulfill({ status: 404, json: { error: 'not_found', message: '対象が見つからないか、閲覧権限がありません。' } });
      if (state.now === 'down') return route.fulfill({ status: 502, body: '' });
      return route.fulfill({ json: view() });
    }
    if (path === '/api/auth/reauth' && method === 'POST') {
      const body = request.postDataJSON() as Record<string, unknown>;
      sent.push({ path, body });
      if (body.password !== '合成のパスワード-0001') return route.fulfill({ status: 401, json: { error: 'rejected', message: 'パスワードが正しくありません。' } });
      return route.fulfill({ json: { ok: true } });
    }
    if (path === '/api/app-update/refresh' && method === 'POST') {
      sent.push({ path, body: request.postDataJSON() as Record<string, unknown> });
      state.now = 'checking';
      return route.fulfill({ json: view() });
    }
    if (path === '/api/app-update/request' && method === 'POST') {
      sent.push({ path, body: request.postDataJSON() as Record<string, unknown> });
      state.now = 'pending';
      return route.fulfill({ json: view() });
    }
    if (path === '/api/app-update/cancel' && method === 'POST') {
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
  await page.goto('/#/settings/update');
  await expect(page.getByTestId('settings-section-update')).toBeVisible();
}

test('a master checks the changes, types the password and follows the update to its end', async ({ page }) => {
  const { state, sent } = await serve(page, 'idle');
  await open(page);
  const panel = page.getByTestId('app-update');
  await expect(page.getByTestId('app-update-current')).toHaveText('app-20261210（aaaaaaa）');
  await expect(page.getByTestId('app-update-main')).toContainText('bbbbbbb');
  await expect(page.getByTestId('app-update-main')).toContainText('CI：成功');
  await expect(page.getByTestId('app-update-rental')).toHaveText('物品画面が変わります。貸出・返却の日は避けてください。');
  const changes = page.getByTestId('app-update-changes');
  await expect(changes.getByRole('link', { name: '#231' })).toHaveAttribute('href', `${REPO}/pull/231`);
  await expect(changes.getByRole('link', { name: 'ddddddd' })).toHaveAttribute('href', `${REPO}/commit/${'d'.repeat(40)}`);
  await expect(changes.getByRole('link', { name: '#231' })).toHaveAttribute('target', '_blank');

  // The confirmation says what happens, and キャンセル leaves nothing sent.
  await page.getByTestId('app-update-start').click();
  const confirm = page.getByTestId('app-update-confirm');
  await expect(confirm).toContainText('入る変更は 2 件です');
  await expect(confirm).toContainText('数十秒〜2 分ほど止まります');
  await expect(confirm).toContainText('物品画面が変わります。貸出・返却の日は避けてください。');
  await confirm.getByRole('button', { name: 'キャンセル' }).click();
  await expect(confirm).toHaveCount(0);

  // A wrong password stops before the request.
  await page.getByTestId('app-update-start').click();
  await page.getByTestId('app-update-password').fill('まちがい-0000');
  await page.getByTestId('app-update-confirm-submit').click();
  await expect(confirm.getByRole('alert')).toHaveText('パスワードが正しくありません。');
  expect(sent.map((s) => s.path)).toEqual(['/api/auth/reauth']);

  await page.getByTestId('app-update-password').fill('合成のパスワード-0001');
  await page.getByTestId('app-update-confirm-submit').click();
  await expect(page.getByTestId('app-update-sent')).toContainText('更新を依頼しました');
  expect(sent.map((s) => s.path)).toEqual(['/api/auth/reauth', '/api/auth/reauth', '/api/app-update/request']);
  expect(sent[2]!.body).toEqual({ commit: MAIN });
  await expect(page.getByTestId('app-update-progress')).toContainText('bbbbbbb への更新を依頼しました');
  await expect(page.getByTestId('app-update-start')).toHaveCount(0);

  // Read again every 10 seconds: the swap, the outage it causes, and the end.
  state.now = 'deploying';
  await page.clock.fastForward(10_000);
  await expect(page.getByTestId('app-update-progress')).toContainText('入れ替えています');
  await expect(page.getByTestId('app-update-progress')).toContainText('入れ替えの間、アプリは数十秒〜2 分ほど止まります。');
  state.now = 'down';
  await page.clock.fastForward(10_000);
  await expect(page.getByTestId('app-update-offline')).toHaveText('入れ替え中のため一時的に接続できません。10 秒ごとに読み込み直しています。');
  await expect(panel.getByRole('alert')).toHaveCount(0);
  state.now = 'done';
  await page.clock.fastForward(10_000);
  await expect(page.getByTestId('app-update-reload')).toContainText('開いているこの画面は前の版のままです');
  await expect(page.getByTestId('app-update-offline')).toHaveCount(0);
  const last = page.getByTestId('app-update-last');
  await expect(last).toContainText('更新が終わりました');
  await expect(last).toContainText('合成 委員長');
  await expect(last).toContainText('app-20261210（aaaaaaa） → app-20261211（bbbbbbb）');
});

test('今すぐ確かめる asks the host to check main now, without the password, and follows it until the check is new', async ({ page }) => {
  const { state, sent } = await serve(page, 'checkable');
  await open(page);
  const check = page.getByTestId('app-update-check-now');
  await expect(check).toHaveText('今すぐ確かめる');
  await expect(page.getByTestId('app-update-check')).toContainText('1 時間ごとに確かめています');
  await check.click();
  expect(sent).toEqual([{ path: '/api/app-update/refresh', body: {} }]);
  await expect(check).toHaveText('確かめています…');
  await expect(check).toBeDisabled();
  await expect(page.getByTestId('app-update-check')).toContainText('10 秒ごとに読み込み直しています');
  // The host took it and wrote a new list: the next reading ends it.
  state.now = 'checked';
  await page.clock.fastForward(10_000);
  await expect(page.getByTestId('app-update-check-note')).toContainText('確かめ直しました');
  await expect(check).toHaveText('今すぐ確かめる');
  await expect(check).toBeDisabled();
  await expect(page.getByTestId('app-update-check')).toContainText('今確かめたばかりです');
  // The update's own button is as it was.
  await expect(page.getByTestId('app-update-start')).toBeEnabled();
});

test('今すぐ確かめる says so when the host has not checked again after 3 minutes', async ({ page }) => {
  await serve(page, 'checkable');
  await open(page);
  await page.getByTestId('app-update-check-now').click();
  await expect(page.getByTestId('app-update-check-now')).toHaveText('確かめています…');
  await page.clock.fastForward(190_000);
  await expect(page.getByTestId('app-update-check-note')).toContainText('まだ確かめ直していません');
});

test('a host from before 今すぐ確かめる shows no button for it', async ({ page }) => {
  await serve(page, 'idle');
  await open(page);
  await expect(page.getByTestId('app-update-start')).toBeVisible();
  await expect(page.getByTestId('app-update-check')).toHaveCount(0);
});

test('a master withdraws a request the host has not taken yet', async ({ page }) => {
  const { sent } = await serve(page, 'withdrawable');
  await open(page);
  await expect(page.getByTestId('app-update-progress')).toContainText('bbbbbbb への更新を依頼しました');
  await expect(page.getByTestId('app-update-start')).toHaveCount(0);
  await page.getByTestId('app-update-cancel').click();
  await expect(page.getByTestId('app-update-cancelled')).toHaveText('依頼を取り消しました。本番の版は変わっていません。');
  expect(sent).toEqual([{ path: '/api/app-update/cancel', body: { id: REQUEST_ID } }]);
  await expect(page.getByTestId('app-update-progress')).toHaveCount(0);
  await expect(page.getByTestId('app-update-cancel')).toHaveCount(0);
  await expect(page.getByTestId('app-update-start')).toBeVisible();
});

test('a request withdrawn on another screen ends the waiting here too', async ({ page }) => {
  const { state } = await serve(page, 'idle');
  await open(page);
  await page.getByTestId('app-update-start').click();
  await page.getByTestId('app-update-password').fill('合成のパスワード-0001');
  await page.getByTestId('app-update-confirm-submit').click();
  await expect(page.getByTestId('app-update-progress')).toContainText('bbbbbbb への更新を依頼しました');
  // Another master withdrew it before the host took it: request.json is gone, and the server says which it was.
  state.now = 'withdrawn';
  await page.clock.fastForward(10_000);
  await expect(page.getByTestId('app-update-cancelled')).toHaveText('この依頼は取り消されました。本番の版は変わっていません。');
  await expect(page.getByTestId('app-update-sent')).toHaveCount(0);
  await expect(page.getByTestId('app-update-progress')).toHaveCount(0);
  await expect(page.getByTestId('app-update-start')).toBeVisible();
});

test('with a tool from before it a waiting request has no withdrawal, and one left for long says why', async ({ page }) => {
  const { state } = await serve(page, 'pending');
  await open(page);
  await expect(page.getByTestId('app-update-progress')).toContainText('bbbbbbb への更新を依頼しました');
  await expect(page.getByTestId('app-update-cancel')).toHaveCount(0);
  await expect(page.getByTestId('app-update-cancel-blocked')).toHaveCount(0);
  state.now = 'left';
  await page.clock.fastForward(10_000);
  await expect(page.getByTestId('app-update-progress')).toContainText('15 分以上受け付けられていません');
  await expect(page.getByTestId('app-update-cancel-blocked')).toHaveText('この依頼は画面から取り消せません：サーバーの更新の道具が取り消しに対応していません（道具を新しい版に入れ替えると取り消せます）。');
  await expect(page.getByTestId('app-update-cancel')).toHaveCount(0);
});

test('without the host folder it only says the feature is not set up', async ({ page }) => {
  await serve(page, 'absent');
  await open(page);
  await expect(page.getByTestId('app-update-absent')).toContainText('この機能はまだ置かれていません');
  await expect(page.getByTestId('app-update-start')).toHaveCount(0);
  await expect(page.getByTestId('app-update-changes')).toHaveCount(0);
});

test('a version the host would not take shows the reason instead of the button', async ({ page }) => {
  await serve(page, 'blocked');
  await open(page);
  await expect(page.getByTestId('app-update-blocked')).toHaveText('今は更新できません：合成：main の CI がまだ終わっていません。');
  await expect(page.getByTestId('app-update-start')).toHaveCount(0);
});

test('someone who is not a master never sees the part', async ({ page }) => {
  await serve(page, 'forbidden');
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto('/#/settings/update');
  await expect(page.getByRole('heading', { name: '設定', exact: true, level: 2 })).toBeAttached();
  await expect(page.getByTestId('settings-section-account')).toBeVisible();
  await expect(page.getByTestId('settings-section-update')).toHaveCount(0);
  await expect(page.getByTestId('app-update')).toHaveCount(0);
});

test.describe('on a phone', () => {
  // A touch screen: the app's controls are 44px there (styles.css, pointer: coarse).
  test.use({ hasTouch: true, isMobile: true });

  test('the part and its confirmation fit without a sideways scroll, with a 44px button', async ({ page }) => {
    await serve(page, 'idle');
    await page.setViewportSize({ width: 375, height: 812 });
    await page.clock.install({ time: new Date('2026-12-11T03:00:00.000Z') });
    await page.goto('/#/settings/update');
    await expect(page.getByTestId('app-update-current')).toBeVisible();
    await expect(page.getByRole('link', { name: '← 設定の一覧' })).toBeVisible();
    const overflow = () => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(await overflow()).toBeLessThanOrEqual(0);
    await page.getByTestId('app-update-start').click();
    await expect(page.getByTestId('app-update-password')).toBeVisible();
    expect(await overflow()).toBeLessThanOrEqual(0);
    const box = await page.getByTestId('app-update-confirm-submit').boundingBox();
    expect(box!.height).toBeGreaterThanOrEqual(44);
  });

  test('the withdrawal of a waiting request fits, with a 44px button', async ({ page }) => {
    await serve(page, 'withdrawable');
    await page.setViewportSize({ width: 375, height: 812 });
    await page.clock.install({ time: new Date('2026-12-11T03:00:00.000Z') });
    await page.goto('/#/settings/update');
    await expect(page.getByTestId('app-update-cancel')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
    const box = await page.getByTestId('app-update-cancel').boundingBox();
    expect(box!.height).toBeGreaterThanOrEqual(44);
  });
});
