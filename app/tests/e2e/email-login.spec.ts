import type { Page, Route } from '@playwright/test';
import { expect, test } from './fixtures.js';

// Login by e-mail (2026-11-30): the sign-in screen's way in by a code sent to the registered address, the address as a
// login ID, and the settings part where access administrators register the addresses from the roster. The server is
// answered by the test (synthetic data only); the server's own rules are in tests/discord-auth/email-login*.test.ts.

const signedOut = {
  demoAuthentication: false,
  authMode: 'discord',
  user: null,
  account: null,
  degraded: false,
  passwordPolicy: { minLength: 12, maxLength: 128 },
  sessionDays: 14,
  emailLogin: true,
};
const signedIn = (admin: boolean, loginEmail: string | null = 'member@example.invalid') => ({
  ...signedOut,
  user: { id: 'iy-00000002', displayName: '合成 太郎', roleLabel: '企画部', canManageAccess: admin },
  account: { initialLoginId: 'iy-00000002', studentId: '21110002', temporaryStaff: false, departments: ['企画部'], signIn: { previousLoginAt: null, failedSince: 0 }, loginEmail },
});

interface Person {
  account: string;
  name: string;
  studentId: string | null;
  departments: string[];
  email: string | null;
  setAt: string | null;
  setByName: string | null;
  editable: boolean;
  /** A committee mailbox's or a group's address registered before 2026-12-11. */
  shared?: boolean;
}

async function serve(page: Page, o: { session: () => unknown; posts?: (path: string, body: Record<string, unknown>, route: Route) => Promise<void> | void; people?: () => Person[]; enabled?: boolean; mfa?: unknown }) {
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    const respond = (json: unknown, status = 200) => route.fulfill({ status, json });
    if (route.request().method() === 'POST' && o.posts) return o.posts(path, (route.request().postDataJSON() ?? {}) as Record<string, unknown>, route);
    switch (path) {
      case '/api/session':
        return respond(o.session());
      case '/api/auth/cards':
        return respond({ cards: [], devices: [], deviceRegistered: false, people: [] });
      case '/api/auth/admin/login-emails':
        return respond({ enabled: o.enabled ?? true, people: o.people?.() ?? [] });
      case '/api/auth/mfa':
        if (o.mfa) return respond(o.mfa);
        return respond({ error: 'not_found', message: 'API が見つかりません。' }, 404);
      default:
        return respond({ error: 'not_found', message: 'API が見つかりません。' }, 404);
    }
  });
}

test('a code sent to the registered address signs in from the sign-in screen', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  let signed = false;
  const posts: string[] = [];
  await serve(page, {
    session: () => (signed ? signedIn(false) : signedOut),
    posts: async (path, body, route) => {
      posts.push(`${path} ${JSON.stringify(body)}`);
      if (path === '/api/auth/email/code') return route.fulfill({ status: 202, json: { ok: true, challengeId: 'ec_' + '1'.repeat(32), expiresInSeconds: 600 } });
      if (path === '/api/auth/email/login') {
        if (body.code !== '12345678') return route.fulfill({ status: 401, json: { error: 'unauthenticated', message: 'コードが正しくないか、期限が切れています。' } });
        signed = true;
        return route.fulfill({ status: 200, json: { ok: true, signIn: { previousLoginAt: null, failedSince: 0 } } });
      }
      return route.fulfill({ status: 404, json: { error: 'not_found' } });
    },
  });
  await page.goto('/');
  const form = page.getByTestId('discord-login');
  await expect(form.getByLabel('学籍番号またはメールアドレス')).toBeVisible();

  await form.getByRole('button', { name: 'メールでログイン' }).click();
  await page.getByLabel('メールアドレス').fill('member@example.invalid');
  await page.getByRole('button', { name: 'コードを送信' }).click();
  await expect(page.getByRole('status')).toContainText('member@example.invalid が登録済みなら');

  await page.getByLabel('ログインコード（8 桁）').fill('00000000');
  await page.getByRole('button', { name: 'ログイン', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('コードが正しくないか');
  // The typed code stays for correcting it.
  await expect(page.getByLabel('ログインコード（8 桁）')).toHaveValue('00000000');

  await page.getByLabel('ログインコード（8 桁）').fill('12345678');
  await page.getByRole('button', { name: 'ログイン', exact: true }).click();
  await expect(page.getByTestId('discord-login')).toHaveCount(0);
  expect(posts).toEqual([
    '/api/auth/email/code {"email":"member@example.invalid"}',
    `/api/auth/email/login {"challengeId":"ec_${'1'.repeat(32)}","code":"00000000"}`,
    `/api/auth/email/login {"challengeId":"ec_${'1'.repeat(32)}","code":"12345678"}`,
  ]);
});

test('the way back keeps the address, and a server without it shows the student ID only', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await serve(page, { session: () => signedOut, posts: (_path, _body, route) => route.fulfill({ status: 202, json: { ok: true, challengeId: 'ec_' + '2'.repeat(32), expiresInSeconds: 600 } }) });
  await page.goto('/');
  await page.getByLabel('学籍番号またはメールアドレス').fill('member@example.invalid');
  await page.getByRole('button', { name: 'メールでログイン' }).click();
  // The address typed in the login ID field comes along.
  await expect(page.getByLabel('メールアドレス')).toHaveValue('member@example.invalid');
  let asked = 0;
  page.on('request', (r) => {
    if (r.url().endsWith('/api/auth/email/code')) asked += 1;
  });
  await page.getByRole('button', { name: 'コードを送信' }).click();
  // Within a minute no new mail would go out: sending again waits, and the code on its way stays usable.
  await expect(page.getByRole('button', { name: /コードを再送信（あと \d+ 秒）/ })).toBeDisabled();
  await page.getByRole('button', { name: 'アドレスを入力し直す' }).click();
  await expect(page.getByLabel('メールアドレス')).toHaveValue('member@example.invalid');
  await page.getByRole('button', { name: 'コードを送信' }).click();
  await expect(page.getByLabel('ログインコード（8 桁）')).toBeVisible();
  expect(asked).toBe(1);
  await page.getByRole('button', { name: 'アドレスを入力し直す' }).click();
  await page.getByRole('button', { name: 'ログインへ戻る' }).click();
  await expect(page.getByLabel('学籍番号またはメールアドレス')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);

  await page.unrouteAll({ behavior: 'ignoreErrors' });
  await page.goto('about:blank');
  await serve(page, { session: () => ({ ...signedOut, emailLogin: undefined }) });
  await page.goto('/');
  await expect(page.getByLabel('学籍番号', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'メールでログイン' })).toHaveCount(0);
});

test('access administrators register addresses from the roster: check, apply, remove', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  let people: Person[] = [
    { account: 'iy-00000001', name: '合成 委員長', studentId: '21110001', departments: ['総務部'], email: 'chair@example.invalid', setAt: null, setByName: null, editable: false },
    { account: 'iy-00000002', name: '合成 太郎', studentId: '21110002', departments: ['企画部'], email: null, setAt: null, setByName: null, editable: true },
  ];
  const bodies: Record<string, unknown>[] = [];
  await serve(page, {
    session: () => signedIn(true, null),
    people: () => people,
    posts: async (path, body, route) => {
      if (path !== '/api/auth/admin/login-emails') return route.fulfill({ status: 404, json: { error: 'not_found' } });
      bodies.push(body);
      const entries = body.entries as { loginId: string; email: string }[];
      const results = entries.map((e, i) =>
        e.loginId === '21110002' || e.loginId === 'iy-00000002'
          ? { line: i + 1, loginId: e.loginId, email: e.email, account: 'iy-00000002', name: '合成 太郎', outcome: e.email ? 'set' : 'cleared' }
          : { line: i + 1, loginId: e.loginId, email: e.email, account: null, name: null, outcome: 'unknown_account' },
      );
      if (body.apply) {
        const email = entries.find((e) => e.loginId === '21110002' || e.loginId === 'iy-00000002')!.email || null;
        people = people.map((p) => (p.account === 'iy-00000002' ? { ...p, email, setAt: '2026-11-30T12:00:00Z', setByName: '合成 太郎' } : p));
      }
      return route.fulfill({ json: { enabled: true, people, applied: body.apply, results } });
    },
  });
  await page.goto('/#/settings/loginmail');
  const panel = page.getByTestId('login-emails');
  await expect(panel.getByRole('heading', { name: 'ログイン用メール' })).toBeVisible();
  await expect(page.getByRole('navigation', { name: '設定の項目' }).getByRole('link', { name: 'ログイン用メール' })).toHaveAttribute('aria-current', 'page');
  await expect(panel.getByText('登録済み 1 人')).toBeVisible();
  // Another access administrator's address: only a master changes it, so this viewer has no 外す for it.
  await expect(panel.getByRole('button', { name: '合成 委員長 さんのアドレスを削除' })).toHaveCount(0);
  await expect(panel.getByRole('listitem').filter({ hasText: '合成 委員長' })).toContainText('マスター管理者だけが変えられます');

  await page.getByTestId('login-emails-text').fill('学籍番号\t名前\tメール\n21110002\t合成 太郎\tmember@example.invalid\n29999999 nobody@example.invalid\n');
  await expect(panel.getByText('いま 2 行（読み飛ばし 1 行）')).toBeVisible();
  await expect(page.getByTestId('login-emails-apply')).toBeDisabled();
  await panel.getByRole('button', { name: '内容を確認' }).click();
  const results = page.getByTestId('login-emails-results');
  await expect(results.getByRole('heading', { name: '確認した結果（まだ反映していません）' })).toBeVisible();
  await expect(results.getByRole('listitem')).toHaveText([/1 行目：合成 太郎 → member@example\.invalid\s*登録する/, /2 行目：29999999 → nobody@example\.invalid\s*⚠ このログインIDの委員が見つかりません/]);

  // Changing the text asks for a new check before applying.
  await page.getByTestId('login-emails-text').press('End');
  await page.getByTestId('login-emails-text').type(' ');
  await expect(page.getByTestId('login-emails-apply')).toBeDisabled();
  await panel.getByRole('button', { name: '内容を確認' }).click();
  await page.getByTestId('login-emails-apply').click();
  await expect(page.getByTestId('login-emails-message')).toContainText('1 人のアドレスを反映しました。登録できなかった行が 1 行あります');
  await expect(panel.getByText('登録済み 2 人')).toBeVisible();
  await expect(panel.getByRole('listitem').filter({ hasText: '合成 太郎' }).filter({ hasText: 'member@example.invalid' }).first()).toBeVisible();
  expect(bodies.map((b) => b.apply)).toEqual([false, false, true]);

  await panel.getByRole('button', { name: '合成 太郎 さんのアドレスを削除' }).click();
  await expect(page.getByTestId('login-emails-message')).toContainText('合成 太郎 さんのアドレスを削除しました');
  expect(bodies.at(-1)).toEqual({ entries: [{ loginId: 'iy-00000002', email: '' }], apply: true });
  await expect(panel.getByText('登録済み 1 人')).toBeVisible();
});

test('the own account shows the registered address; a server that is off says so to administrators', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await serve(page, { session: () => signedIn(true), enabled: false });
  await page.goto('/#/settings/account');
  await expect(page.locator('.pay-facts')).toContainText('ログイン用メールmember@example.invalid');
  await page.goto('/#/settings/loginmail');
  await expect(page.getByTestId('login-emails').getByRole('status')).toContainText('まだ有効になっていません');
});

test('a member changes their own address: password, then the code sent to the new address (phone width)', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  let loginEmail: string | null = 'member@example.invalid';
  const posts: { path: string; body: Record<string, unknown> }[] = [];
  await serve(page, {
    session: () => signedIn(false, loginEmail),
    posts: async (path, body, route) => {
      posts.push({ path, body });
      if (path === '/api/auth/login-email/code') {
        if (body.password !== 'synthetic-password-0001') return route.fulfill({ status: 401, json: { error: 'unauthenticated', message: 'パスワードが正しくありません。' } });
        return route.fulfill({ status: 202, json: { ok: true, challengeId: 'oc_' + '3'.repeat(32), expiresInSeconds: 600 } });
      }
      if (path === '/api/auth/login-email/confirm') {
        if (body.code !== '24681357') return route.fulfill({ status: 400, json: { error: 'validation', message: '確認コードが正しくないか、期限が切れています。' } });
        loginEmail = 'member-new@example.invalid';
        return route.fulfill({ json: { loginEmail } });
      }
      return route.fulfill({ status: 404, json: { error: 'not_found' } });
    },
  });
  await page.goto('/#/settings/account');
  const own = page.getByTestId('own-login-email');
  await expect(own).toContainText('いまのアドレス：member@example.invalid');

  await own.getByLabel('新しいメールアドレス').fill('member-new@example.invalid');
  await own.getByLabel('パスワード（確認のため）').fill('wrong-password');
  await own.getByRole('button', { name: '確認コードを送信' }).click();
  await expect(own.getByRole('alert')).toContainText('パスワードが正しくありません');
  // The address stays for the next try.
  await expect(own.getByLabel('新しいメールアドレス')).toHaveValue('member-new@example.invalid');

  await own.getByLabel('パスワード（確認のため）').fill('synthetic-password-0001');
  await own.getByRole('button', { name: '確認コードを送信' }).click();
  await expect(own.getByRole('status')).toContainText('member-new@example.invalid に確認コードを送信しました');
  await own.getByLabel('確認コード（8 桁）').fill('24681357');
  await own.getByRole('button', { name: '変更する' }).click();
  await expect(page.getByTestId('own-login-email-message')).toContainText('member-new@example.invalid にしました');
  await expect(own).toContainText('いまのアドレス：member-new@example.invalid');
  await expect(page.locator('.pay-facts')).toContainText('member-new@example.invalid');
  expect(posts.map((p) => p.path)).toEqual(['/api/auth/login-email/code', '/api/auth/login-email/code', '/api/auth/login-email/confirm']);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
});

test('a member with a second factor passes it before changing the address, then sends the same entry again (2026-12-17)', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  let passed = false;
  const posts: { path: string; body: Record<string, unknown> }[] = [];
  await serve(page, {
    session: () => signedIn(false),
    mfa: { enrolled: true, totp: { createdAt: '2026-12-12T00:00:00.000Z' }, passkeys: [], backupCodesLeft: 0, backupCodesAt: null, enrolledAt: '2026-12-12T00:00:00.000Z', rememberedDevices: 1, thisDeviceRemembered: true, canEnroll: true, loginEmail: 'member@example.invalid', rememberDays: 30, emailFactor: true },
    posts: async (path, body, route) => {
      posts.push({ path, body });
      if (path === '/api/auth/login-email/code') {
        if (!passed) return route.fulfill({ status: 403, json: { error: 'mfa_required', message: '2段階認証を登録しているため、ログイン用メールを変更する前に 2 段目の確認が必要です。' } });
        return route.fulfill({ status: 202, json: { ok: true, challengeId: 'oc_' + '4'.repeat(32), expiresInSeconds: 600 } });
      }
      // The code for the second factor goes to the current address.
      if (path === '/api/auth/mfa/verify/email') return route.fulfill({ json: { ok: true, emailHint: 'me****@example.invalid', expiresInSeconds: 600 } });
      if (path === '/api/auth/mfa/verify') {
        if ((body.factor as { code?: string }).code !== '13572468') return route.fulfill({ status: 401, json: { error: 'unauthenticated', message: '2段目が正しくありません。' } });
        passed = true;
        return route.fulfill({ json: { ok: true } });
      }
      if (path === '/api/auth/login-email/confirm') return route.fulfill({ json: { loginEmail: 'member-new@example.invalid' } });
      return route.fulfill({ status: 404, json: { error: 'not_found' } });
    },
  });
  await page.goto('/#/settings/account');
  const own = page.getByTestId('own-login-email');
  await own.getByLabel('新しいメールアドレス').fill('member-new@example.invalid');
  await own.getByLabel('パスワード（確認のため）').fill('synthetic-password-0001');
  await own.getByRole('button', { name: '確認コードを送信' }).click();
  await expect(own.getByRole('alert')).toContainText('2 段目の確認が必要です');
  const step = own.getByTestId('own-login-email-second-factor');
  await expect(step.getByRole('heading', { name: '2段階認証' })).toBeVisible();
  await expect(own.getByRole('button', { name: '確認コードを送信' })).toBeDisabled();
  await step.getByTestId('own-login-email-second-factor-email').click();
  await expect(step.getByTestId('own-login-email-second-factor-email-sent')).toContainText('me****@example.invalid に確認コード（8 桁）を送信しました。');
  await step.getByLabel('メールの確認コード（8 桁）').fill('13572468');
  await step.getByRole('button', { name: '確かめる', exact: true }).click();
  await expect(own.getByTestId('own-login-email-second-factor')).toHaveCount(0);
  await expect(page.getByTestId('own-login-email-message')).toContainText('2 段目を確認しました');
  // The same entry, sent again.
  await expect(own.getByLabel('新しいメールアドレス')).toHaveValue('member-new@example.invalid');
  await expect(own.getByLabel('パスワード（確認のため）')).toHaveValue('synthetic-password-0001');
  await own.getByRole('button', { name: '確認コードを送信' }).click();
  await expect(own.getByRole('status')).toContainText('member-new@example.invalid に確認コードを送信しました');
  expect(posts.map((p) => p.path)).toEqual(['/api/auth/login-email/code', '/api/auth/mfa/verify/email', '/api/auth/mfa/verify', '/api/auth/login-email/code']);
  expect(posts.at(-1)!.body).toEqual({ email: 'member-new@example.invalid', password: 'synthetic-password-0001' });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
});

test('a committee mailbox or a group: the check says why it is not registered, and one registered before is marked', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  const people: Person[] = [
    { account: 'iy-00000001', name: '合成 委員長', studentId: '21110001', departments: ['総務部'], email: 'chair@example.invalid', setAt: null, setByName: null, editable: true, shared: false },
    { account: 'iy-00000002', name: '合成 太郎', studentId: '21110002', departments: ['企画部'], email: 'contact@committee.example.invalid', setAt: null, setByName: null, editable: true, shared: true },
  ];
  await serve(page, {
    session: () => signedIn(true, null),
    people: () => people,
    posts: async (path, body, route) => {
      if (path !== '/api/auth/admin/login-emails') return route.fulfill({ status: 404, json: { error: 'not_found' } });
      const entries = body.entries as { loginId: string; email: string }[];
      const results = entries.map((e, i) => ({ line: i + 1, loginId: e.loginId, email: e.email, account: 'iy-00000001', name: '合成 委員長', outcome: 'shared_address' }));
      return route.fulfill({ json: { enabled: true, people, applied: body.apply, results } });
    },
  });
  await page.goto('/#/settings/loginmail');
  const panel = page.getByTestId('login-emails');
  await expect(panel).toContainText('委員会の受信箱やグループのアドレスは、ログインのコードがほかの人にも届くため登録できません。');
  // Registered before such addresses were refused: kept, and marked for the administrator to replace.
  await expect(panel.getByRole('listitem').filter({ hasText: '合成 太郎' }).getByTestId('login-emails-shared')).toContainText('共用のアドレス');
  await expect(panel.getByRole('listitem').filter({ hasText: '合成 委員長' }).getByTestId('login-emails-shared')).toHaveCount(0);

  await page.getByTestId('login-emails-text').fill('21110001\tcontact+x@committee.example.invalid\n');
  await panel.getByRole('button', { name: '内容を確認' }).click();
  await expect(page.getByTestId('login-emails-results').getByRole('listitem')).toHaveText([/1 行目：合成 委員長 → contact\+x@committee\.example\.invalid\s*⚠ 委員会の受信箱かグループのアドレスです/]);
  // Nothing to apply.
  await expect(page.getByTestId('login-emails-apply')).toBeDisabled();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
});
