import type { Page } from '@playwright/test';
import type { MfaStatusResponse } from '../../src/shared/mfa.js';
import type { VaultEntriesResponse, VaultMembersResponse, VaultMetaResponse, VaultOpenResponse, VaultSectionSummary, VaultSectionsResponse, VaultSettingsResponse } from '../../src/shared/vault.js';
import { expect, openTab, test } from './fixtures.js';

// 設定 › パスワード帳 (2026-11-23). The server is a stand-in (page.route): the Discord login's answers, a password book
// with one section and one entry, and the password typed again. Every name, ID and password is synthetic.

const PASSWORD = 'Synthetic-Pass-0001';
const SECTION = { id: 'vs_0000000000000001', name: '合成の区分', note: '', myRole: 'view' as const, canManage: false, entryCount: 1, lastPrintedAt: null, changesSincePrint: 1, version: 2 };
const ENTRY = {
  id: 've_0000000000000001',
  sectionId: SECTION.id,
  name: '合成の管理画面',
  purpose: '合成のサーバーの設定',
  url: 'https://console.example.invalid',
  username: 'synthetic-admin',
  email: 'synthetic-admin@example.invalid',
  hasPassword: true, hasNotes: false, updatedAt: '2026-11-23T01:00:00.000Z', updatedByName: '合成 委員長', version: 1 };

type Options = {
  canOpen?: boolean;
  fresh?: boolean;
  hash?: string;
  role?: 'view' | 'edit';
  /** A book without any group yet (an administrator's first visit). */
  noSections?: boolean;
  canAdminister?: boolean;
  /** The typed password runs out just before the first registration is saved. */
  expireOnSave?: boolean;
  /** 開くたびに2段階認証: on, for a person with (or without) a second factor. `off`: this sign-in has one, the setting is off. */
  factor?: 'on' | 'not-enrolled' | 'off';
  /** The opening of the book runs out just before the first registration is saved. */
  closeOnSave?: boolean;
  /** The account has a passkey, usable in place of the password (2026-12-25). */
  passkey?: boolean;
};
const TOTP = '123456';

async function open(page: Page, o: Options = {}) {
  let fresh = o.fresh ?? true;
  let expired = false;
  // The server's side of 開くたびに2段階認証: a pass is exchanged once for a mark, and every request must carry a live one.
  let required = o.factor === 'on' || o.factor === 'not-enrolled';
  let passed = false;
  let marks = 0;
  const live = new Set<string>();
  const calls: string[] = [];
  const posted: unknown[] = [];
  const section = { ...SECTION, myRole: o.role ?? SECTION.myRole };
  const sections: VaultSectionSummary[] = o.noSections ? [] : [section];
  const entries = o.noSections ? [] : [ENTRY];
  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const respond = (json: unknown, status = 200) => route.fulfill({ status, json });
    calls.push(`${request.method()} ${path}`);
    const reauth = () => respond({ error: 'vault_reauth_required', message: 'パスワード帳を使うには、パスワードをもう一度入力してください。' }, 401);
    const unopened = () => respond({ error: 'mfa_required', message: 'パスワード帳は、開くたびに2段階認証が必要です。' }, 403);
    const mark = request.headers()['x-vault-opening'] ?? '';
    const shut = required && !live.has(mark);
    const members = /^\/api\/vault\/sections\/(vs_[0-9a-f]{16})\/members$/.exec(path);
    if (request.method() === 'GET' && members && members[1] !== SECTION.id) {
      const made = sections.find((s) => s.id === members[1])!;
      return respond({ section: made, members: [], openers: [{ id: 'iy-000002', name: '合成 太郎', role: 'manage', via: ['個人の指定'] }], choices: { departments: [], people: [] } } satisfies VaultMembersResponse);
    }
    switch (`${request.method()} ${path}`) {
      case 'GET /api/session':
        return respond({
          demoAuthentication: false,
          authMode: 'discord',
          user: { id: 'iy-000002', displayName: '合成 太郎', roleLabel: '総務部', canManageAccess: false },
          account: { initialLoginId: 'iy-000002', studentId: '21000002', departments: ['総務部'], signIn: { previousLoginAt: null, failedSince: 0 } },
          degraded: false,
          passwordPolicy: { minLength: 12, maxLength: 128 },
          sessionDays: 14,
          ...(o.passkey ? { startup: { tasks: { enabled: false, bound: false }, mail: null, confirm: { hours: 12, remainingSeconds: 43_200, passkey: true } } } : {}),
        });
      case 'POST /api/auth/reauth/passkey/options':
        return respond({ passkey: { challenge: 'Y2hhbGxlbmdlLWZvci10aGUtdGVzdC0wMDAwMDAwMDAw', rpId: '127.0.0.1', allowCredentials: [], userVerification: 'required', timeout: 120_000 } });
      case 'POST /api/auth/reauth/passkey':
        // One step for both: the person confirmed, and the second factor passed.
        fresh = true;
        passed = true;
        return respond({ ok: true });
      case 'GET /api/vault/meta':
        return respond({ enabled: true, canOpen: o.canOpen ?? true, canAdminister: o.canAdminister ?? false, revealMinutes: 10, freshUntil: fresh ? '2026-11-23T01:10:00.000Z' : null, ...(o.factor ? { secondFactor: { available: true, required } } : {}) } satisfies VaultMetaResponse);
      case 'POST /api/vault/open': {
        if (!fresh) return respond({ opened: false, needs: 'password' } satisfies VaultOpenResponse);
        if (o.factor === 'not-enrolled') return respond({ opened: false, needs: 'enroll' } satisfies VaultOpenResponse);
        if (!passed) return respond({ opened: false, needs: 'second_factor' } satisfies VaultOpenResponse);
        passed = false;
        const opening = `mark-${++marks}`;
        live.add(opening);
        return respond({ opened: true, opening, until: '2026-11-23T01:08:00.000Z' } satisfies VaultOpenResponse);
      }
      case 'POST /api/vault/close':
        live.delete(mark);
        return respond({ closed: true });
      case 'GET /api/auth/mfa':
        return respond({ enrolled: true, totp: { createdAt: '2026-12-13T00:00:00.000Z' }, passkeys: [], backupCodesLeft: 0, backupCodesAt: null, enrolledAt: '2026-12-13T00:00:00.000Z', rememberedDevices: 1, thisDeviceRemembered: true, canEnroll: true, loginEmail: 'member@example.invalid', rememberDays: 30, emailFactor: true } satisfies MfaStatusResponse);
      case 'POST /api/auth/mfa/verify':
        if ((request.postDataJSON() as { factor: { code: string } }).factor.code !== TOTP) return respond({ error: 'unauthenticated', message: '2段目が正しくありません。もう一度やり直してください。' }, 401);
        passed = true;
        return respond({ ok: true });
      case 'GET /api/vault/settings':
      case 'PUT /api/vault/settings':
        if (request.method() === 'PUT') {
          if (shut) return unopened();
          required = (request.postDataJSON() as { secondFactorRequired: boolean }).secondFactorRequired;
        }
        return respond({ secondFactorRequired: required, viewerEnrolled: true, changedAt: null, changedByName: null, openers: 6, notEnrolled: ['合成 花子', '合成 次郎'] } satisfies VaultSettingsResponse);
      case 'GET /api/vault/sections':
        return respond({ sections, canAdminister: o.canAdminister ?? false } satisfies VaultSectionsResponse);
      case 'POST /api/vault/sections': {
        if (!fresh) return reauth();
        const body = request.postDataJSON() as { name: string; note: string };
        const made = { id: 'vs_00000000000000a1', name: body.name, note: body.note, myRole: 'manage' as const, canManage: true, entryCount: 0, lastPrintedAt: null, changesSincePrint: 0, version: 1 };
        sections.push(made);
        return respond({ section: made }, 201);
      }
      case 'GET /api/vault/entries':
        return !fresh ? reauth() : shut ? unopened() : respond({ entries, unreadable: 0 } satisfies VaultEntriesResponse);
      case `POST /api/vault/entries/${ENTRY.id}/reveal`:
        return !fresh ? reauth() : shut ? unopened() : respond({ field: 'password', value: PASSWORD });
      case `GET /api/vault/sections/${SECTION.id}/members`:
        return respond({
          section,
          members: [],
          openers: [
            { id: 'iy-000001', name: '合成 委員長', role: 'manage', via: ['個人の指定'] },
            { id: 'iy-000002', name: '合成 太郎', role: 'edit', via: ['総務部'] },
          ],
          choices: { departments: [], people: [] },
        } satisfies VaultMembersResponse);
      case 'POST /api/vault/entries':
        posted.push(request.postDataJSON());
        if (o.expireOnSave && !expired) {
          expired = true;
          fresh = false;
        }
        if (!fresh) return reauth();
        if (o.closeOnSave && !expired) {
          expired = true;
          live.clear();
          return unopened();
        }
        if (shut) return unopened();
        return respond({ entry: { ...ENTRY, id: 've_0000000000000002', ...(request.postDataJSON() as object), hasPassword: true, hasNotes: false, version: 1 } }, 201);
      case 'POST /api/auth/reauth':
        fresh = true;
        return respond({ ok: true });
      default:
        return respond({ error: 'not_found' }, 404);
    }
  });
  await page.goto(o.hash ?? '/#/vault');
  return { calls, posted };
}

test('a member opens the tab after typing the password again, copies a password, and leaves no value behind', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.setViewportSize({ width: 1280, height: 900 });
  const { calls } = await open(page, { fresh: false });
  // The book is the last of the screens of 事務 (2026-12-28), marked with its tab while it is shown.
  const tab = page.getByTestId('office-vault');
  await expect(tab).toHaveAttribute('aria-current', 'page');
  await expect(page.getByTestId('nav-office')).toHaveAttribute('aria-current', 'page');
  await expect(page.locator('.office-nav li').last().locator('a')).toHaveAttribute('data-testid', 'office-vault');
  await expect(tab).toBeVisible();
  // Past the window: the password first, and no list is asked for until it is typed.
  await expect(page.getByTestId('vault-reauth')).toBeVisible();
  expect(calls).not.toContain('GET /api/vault/entries');
  await page.getByLabel('ログインのパスワード', { exact: true }).fill('synthetic password 0000');
  await page.getByRole('button', { name: 'パスワード帳を開く' }).click();
  await expect(page.getByTestId('vault-entry')).toHaveCount(1);
  await expect(page.getByTestId('vault-entry')).not.toContainText(PASSWORD);
  // A viewer has no add and no change.
  await expect(page.getByTestId('vault-add')).toHaveCount(0);
  await expect(page.getByTestId('vault-entry').getByRole('button', { name: '編集', exact: true })).toHaveCount(0);

  await page.getByTestId('vault-copy').click();
  await expect(page.getByRole('status').filter({ hasText: 'コピーしました' })).toContainText('2 分後に消去');
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(PASSWORD);
  await page.getByRole('button', { name: '「合成の管理画面」のパスワードを表示' }).click();
  await expect(page.getByTestId('vault-shown-password')).toHaveText(PASSWORD);

  // Another tab: nothing of the book stays on the page.
  await page.getByTestId('nav-settings').click();
  await expect(page.getByTestId('vault-panel')).toHaveCount(0);
  expect(await page.evaluate((secret) => document.body.innerHTML.includes(secret), PASSWORD)).toBe(false);
  // The settings no longer list it.
  await expect(page.getByRole('navigation', { name: '設定の項目' }).getByRole('link', { name: 'パスワード帳' })).toHaveCount(0);
  // Back: the list again, every value hidden.
  await openTab(page, 'vault');
  await expect(page).toHaveURL(/#\/vault$/);
  await expect(page.getByTestId('vault-entry')).toHaveCount(1);
  await expect(page.getByTestId('vault-shown-password')).toHaveCount(0);

  // 閉じる drops the list too.
  await page.getByTestId('vault-lock').click();
  await expect(page.getByTestId('vault-entry')).toHaveCount(0);
  await expect(page.getByTestId('vault-locked')).toBeVisible();
});

test('an editor registers a site with its use, who can open it, its address, user name, e-mail and password', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.setViewportSize({ width: 1280, height: 900 });
  const { posted } = await open(page, { role: 'edit' });
  // The list shows the use and the registered address, and copies the address.
  const row = page.getByTestId('vault-entry');
  await expect(row).toContainText('合成のサーバーの設定');
  await row.getByRole('button', { name: '「合成の管理画面」の登録メールアドレスをコピー' }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('synthetic-admin@example.invalid');
  await page.getByTestId('vault-search').fill('サーバーの設定');
  await expect(row).toHaveCount(1);
  await page.getByTestId('vault-search').fill('');

  await page.getByTestId('vault-add').click();
  // Who can open it: the section decides, and the form names them.
  await expect(page.getByTestId('vault-form-openers')).toContainText('閲覧できる人（2 人）');
  await expect(page.getByTestId('vault-form-openers')).toContainText('合成 委員長（管理する）');
  await page.getByTestId('vault-form-name').fill('合成の請求サービス');
  await page.getByTestId('vault-form-purpose').fill('合成の請求書の送付');
  await page.getByLabel('URL（任意）').fill('https://billing.example.invalid');
  await page.getByTestId('vault-form-username').fill('synthetic-billing');
  await page.getByTestId('vault-form-email').fill('not an address');
  await expect(page.getByText('メールアドレスの形式で入力してください')).toBeVisible();
  await expect(page.getByTestId('vault-form-save')).toBeDisabled();
  await page.getByTestId('vault-form-email').fill('synthetic-billing@example.invalid');
  await page.getByTestId('vault-form-password').fill('Synthetic-Billing-0001');
  await page.getByTestId('vault-form-save').click();
  await expect(page.getByRole('status').filter({ hasText: '登録しました' })).toContainText('「合成の請求サービス」を登録しました');
  expect(posted).toEqual([
    expect.objectContaining({
      sectionId: SECTION.id,
      name: '合成の請求サービス',
      purpose: '合成の請求書の送付',
      url: 'https://billing.example.invalid',
      username: 'synthetic-billing',
      email: 'synthetic-billing@example.invalid',
      password: 'Synthetic-Billing-0001',
    }),
  ]);
});

test('its first address under the settings opens the tab', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await open(page, { hash: '/#/settings/vault' });
  await expect(page).toHaveURL(/#\/vault$/);
  await expect(page.getByTestId('office-vault')).toHaveAttribute('aria-current', 'page');
  await expect(page.getByTestId('vault-entry')).toHaveCount(1);
});

test('a member on no section has no link to it, and the address explains why it is empty', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await open(page, { canOpen: false });
  await expect(page.getByText('閲覧できるグループがありません。権限管理者に依頼してください。')).toBeVisible();
  await expect(page.getByTestId('office-updates')).toBeVisible();
  await expect(page.getByTestId('office-vault')).toHaveCount(0);
  await expect(page.getByTestId('vault-panel')).toHaveCount(0);
  // Nor from another screen: seen from 会計, there is no link to the book either.
  await page.getByTestId('nav-books').click();
  await expect(page).toHaveURL(/#\/books$/);
  await expect(page.getByTestId('nav-books')).toHaveAttribute('aria-current', 'page');
  await page.getByTestId('nav-office').click();
  await expect(page.getByTestId('office-updates')).toBeVisible();
  await expect(page.getByTestId('office-vault')).toHaveCount(0);
});

/** Hides or shows the page as a switch to another browser tab would. */
async function setHidden(page: Page, hidden: boolean) {
  await page.evaluate((h) => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (h ? 'hidden' : 'visible') });
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);
}

test('an administrator on a book without groups is led from making a group to registering a password', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await open(page, { noSections: true, canAdminister: true });
  const first = page.getByTestId('vault-first');
  await expect(first).toContainText('グループを作成');
  await expect(first).toContainText('パスワードを登録');
  await expect(page.getByTestId('vault-add')).toHaveCount(0);
  await page.getByTestId('vault-section-name').fill('合成のシステム');
  await page.getByTestId('vault-section-create').click();
  await expect(first).toHaveCount(0);
  await expect(page.getByTestId('vault-notice')).toContainText('グループ「合成のシステム」を作成しました');
  await expect(page.getByTestId('vault-section-tools')).toContainText('合成のシステム');
  // Nothing registered yet: no search, and registering is the strong button.
  await expect(page.getByText('まだパスワードがありません。')).toBeVisible();
  await expect(page.getByTestId('vault-search')).toHaveCount(0);
  await expect(page.getByTestId('vault-add')).not.toHaveClass(/secondary/);
  await page.getByTestId('vault-add').click();
  // One group to put it in: its name, not a choice, and who sees it.
  await expect(page.getByTestId('vault-form-section-one')).toContainText('合成のシステム');
  await expect(page.getByTestId('vault-form-section')).toHaveCount(0);
  await expect(page.getByTestId('vault-form-openers')).toContainText('閲覧できる人（1 人）');
});

test('on a phone, a pasted text over the limit stays whole, says how long it is, and is not saved until shortened', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { posted } = await open(page, { role: 'edit' });
  await page.getByTestId('vault-add').click();
  const form = page.getByTestId('vault-form');
  await page.getByTestId('vault-form-name').fill('合成の請求サービス');
  await page.getByTestId('vault-form-password').fill('k'.repeat(1001));
  await expect(form.getByRole('alert')).toHaveText('パスワードは 1,000 文字までです（いま 1,001 文字）。');
  await expect(page.getByTestId('vault-form-password')).toHaveValue('k'.repeat(1001));
  await expect(page.getByTestId('vault-form-save')).toBeDisabled();
  await page.getByTestId('vault-form-notes').fill('あ'.repeat(4001));
  await expect(form.getByRole('alert')).toHaveCount(2);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  await page.getByTestId('vault-form-password').fill('k'.repeat(1000));
  await page.getByTestId('vault-form-notes').fill('あ'.repeat(4000));
  await expect(form.getByRole('alert')).toHaveCount(0);
  await page.getByTestId('vault-form-save').click();
  await expect.poll(() => posted.length).toBe(1);
  expect(posted[0]).toMatchObject({ password: 'k'.repeat(1000), notes: 'あ'.repeat(4000) });
});

test('hiding the tab takes the values away and leaves the list, and a registration being filled in, where they were', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await open(page, { role: 'edit' });
  await page.getByRole('button', { name: '「合成の管理画面」のパスワードを表示' }).click();
  await expect(page.getByTestId('vault-shown-password')).toHaveText(PASSWORD);
  await page.getByTestId('vault-add').click();
  const form = page.getByTestId('vault-form');
  // The login's own fields come first, the group last.
  const labels = await form.locator('label').allInnerTexts();
  expect(labels.map((l) => l.split('\n')[0]!.trim()).slice(0, 4)).toEqual(['サイト名', 'URL（任意）', 'ユーザー名（任意）', '登録メールアドレス（任意）']);
  await page.getByTestId('vault-form-name').fill('合成の請求サービス');
  await page.getByTestId('vault-form-password').fill('Synthetic-Billing-0001');
  await form.getByRole('button', { name: '見る', exact: true }).click();
  await expect(page.getByTestId('vault-form-password')).not.toHaveClass(/vault-masked/);

  await setHidden(page, true);
  await setHidden(page, false);
  await expect(page.getByTestId('vault-form-name')).toHaveValue('合成の請求サービス');
  await expect(page.getByTestId('vault-form-password')).toHaveValue('Synthetic-Billing-0001');
  await expect(page.getByTestId('vault-form-password')).toHaveClass(/vault-masked/);
  await expect(page.getByTestId('vault-shown-password')).toHaveCount(0);
  await expect(page.getByTestId('vault-entry')).toHaveCount(1);

  // Without a form too: the list, with its value back to dots.
  await form.getByRole('button', { name: 'キャンセル', exact: true }).click();
  await page.getByRole('button', { name: '「合成の管理画面」のパスワードを表示' }).click();
  await expect(page.getByTestId('vault-shown-password')).toHaveText(PASSWORD);
  await setHidden(page, true);
  await expect(page.getByTestId('vault-shown-password')).toHaveCount(0);
  await setHidden(page, false);
  await expect(page.getByTestId('vault-locked')).toHaveCount(0);
  await expect(page.getByTestId('vault-entry')).toHaveCount(1);
  expect(await page.evaluate((secret) => document.body.innerHTML.includes(secret), PASSWORD)).toBe(false);
});

test('when the typed password runs out during a registration, the form asks for it and registers what was typed', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const { posted, calls } = await open(page, { role: 'edit', expireOnSave: true });
  await page.getByTestId('vault-add').click();
  await page.getByTestId('vault-form-name').fill('合成の請求サービス');
  await page.getByTestId('vault-form-password').fill('Synthetic-Billing-0001');
  await page.getByTestId('vault-form-save').click();
  await expect(page.getByTestId('vault-form-reauth')).toContainText('10 分が過ぎました');
  // Still the form, as typed; no lock screen.
  await expect(page.getByTestId('vault-reauth')).toHaveCount(0);
  await expect(page.getByTestId('vault-form-name')).toHaveValue('合成の請求サービス');
  await expect(page.getByTestId('vault-form-save')).toBeDisabled();
  await page.getByTestId('vault-form-reauth-password').fill('synthetic password 0000');
  await page.getByTestId('vault-form-save').click();
  await expect(page.getByRole('status').filter({ hasText: '登録しました' })).toContainText('「合成の請求サービス」を登録しました');
  expect(calls.filter((c) => c === 'POST /api/auth/reauth')).toHaveLength(1);
  // The refused save and the one after the password carry the same token (one registration, never two).
  expect(posted).toHaveLength(2);
  const [a, b] = posted as { clientToken: string; password: string }[];
  expect(a!.clientToken).toBe(b!.clientToken);
  expect(b!.password).toBe('Synthetic-Billing-0001');
  // The paper copy is offered right there, and opens the group's print confirmation.
  await page.getByTestId('vault-reprint').click();
  await expect(page.getByTestId('vault-print-confirm')).toBeVisible();
  await expect(page.getByTestId('vault-print-confirm')).toContainText('1 件を印刷します');
});

/** The browser's passkey answer (bytes chosen by the test). */
async function withPasskey(page: Page) {
  await page.addInitScript(() => {
    const bytes = (text: string) => new TextEncoder().encode(text).buffer;
    Object.defineProperty(window, 'PublicKeyCredential', { value: function PublicKeyCredential() {}, configurable: true });
    Object.defineProperty(navigator, 'credentials', {
      configurable: true,
      value: { get: async () => ({ id: 'Y3JlZGVudGlhbC0wMDAx', rawId: bytes('credential-0001'), type: 'public-key', response: { clientDataJSON: bytes('{"c":1}'), authenticatorData: bytes('auth-data'), signature: bytes('sig'), userHandle: bytes('handle') } }) },
    });
  });
}

test('a passkey opens the book in one step, also with 開くたびに2段階認証', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await withPasskey(page);
  const { calls } = await open(page, { fresh: false, factor: 'on', passkey: true });
  await expect(page.getByTestId('vault-reauth')).toContainText('パスキーなら 1 回で開けます');
  expect(calls).not.toContain('GET /api/vault/entries');
  await page.getByTestId('vault-reauth-passkey').click();
  await expect(page.getByTestId('vault-entry')).toHaveCount(1);
  await expect(page.getByTestId('vault-second-factor')).toHaveCount(0);
  expect(calls).not.toContain('POST /api/auth/reauth');
});

test('a registration whose time ran out is saved with the passkey, once, as typed', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await withPasskey(page);
  const { posted } = await open(page, { role: 'edit', expireOnSave: true, passkey: true });
  await page.getByTestId('vault-add').click();
  await page.getByTestId('vault-form-name').fill('合成の請求サービス');
  await page.getByTestId('vault-form-password').fill('Synthetic-Billing-0001');
  await page.getByTestId('vault-form-save').click();
  await expect(page.getByTestId('vault-form-reauth')).toContainText('パスキーを使うか、ログインのパスワードを入力すると登録します');
  await page.getByTestId('vault-form-reauth-passkey').click();
  await expect(page.getByRole('status').filter({ hasText: '登録しました' })).toContainText('「合成の請求サービス」を登録しました');
  const [a, b] = posted as { clientToken: string }[];
  expect(posted).toHaveLength(2);
  expect(a!.clientToken).toBe(b!.clientToken);
});

/** Types the authenticator app's code where the book asks for it. */
async function passFactor(page: Page, code = TOTP) {
  await page.getByTestId('vault-second-factor-code').fill(code);
  await page.getByTestId('vault-second-factor').getByRole('button', { name: '確かめる', exact: true }).click();
}

test('with 開くたびに2段階認証 the password and the second factor open the book, and each opening asks again', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.setViewportSize({ width: 1280, height: 900 });
  const { calls } = await open(page, { fresh: false, factor: 'on' });
  await expect(page.getByTestId('vault-reauth')).toContainText('続けて2段階認証を行います');
  await page.getByLabel('ログインのパスワード', { exact: true }).fill('synthetic password 0000');
  await page.getByRole('button', { name: '次へ', exact: true }).click();
  const factor = page.getByTestId('vault-second-factor');
  await expect(factor).toContainText('開くたびに本人確認が必要です');
  // Nothing of the book is asked for before the factor; a wrong code stays here.
  expect(calls).not.toContain('GET /api/vault/entries');
  await passFactor(page, '000000');
  await expect(factor.getByRole('alert')).toContainText('2段目が正しくありません');
  await passFactor(page);
  await expect(page.getByTestId('vault-entry')).toHaveCount(1);
  // The earlier of the two ends.
  await expect(page.getByTestId('vault-fresh')).toContainText('10:08 まで開いています');
  await page.getByTestId('vault-copy').click();
  await expect(page.getByRole('status').filter({ hasText: 'コピーしました' })).toBeVisible();

  // Another browser tab to paste it, and back: the same opening.
  await setHidden(page, true);
  await setHidden(page, false);
  await expect(page.getByTestId('vault-locked')).toHaveCount(0);
  await expect(page.getByTestId('vault-entry')).toHaveCount(1);
  expect(calls.filter((c) => c === 'POST /api/auth/mfa/verify')).toHaveLength(2);

  // 閉じる, another tab of the app, and a reload each end it.
  await page.getByTestId('vault-lock').click();
  await page.getByRole('button', { name: 'パスワード帳を開く' }).click();
  await expect(factor).toBeVisible();
  await expect(page.getByTestId('vault-entry')).toHaveCount(0);
  await passFactor(page);
  await expect(page.getByTestId('vault-entry')).toHaveCount(1);
  await page.getByTestId('nav-settings').click();
  await openTab(page, 'vault');
  await expect(factor).toBeVisible();
  await passFactor(page);
  await expect(page.getByTestId('vault-entry')).toHaveCount(1);
  await page.reload();
  await expect(factor).toBeVisible();
  await expect(page.getByTestId('vault-entry')).toHaveCount(0);
  expect(calls.filter((c) => c === 'POST /api/vault/close')).toHaveLength(2);
});

test('away in another browser tab for longer than 5 minutes, the second factor is asked again', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.clock.install();
  await open(page, { factor: 'on' });
  await passFactor(page);
  await expect(page.getByTestId('vault-entry')).toHaveCount(1);
  await setHidden(page, true);
  await page.clock.runFor(4 * 60_000);
  await setHidden(page, false);
  await expect(page.getByTestId('vault-entry')).toHaveCount(1);
  await setHidden(page, true);
  await page.clock.runFor(5 * 60_000 + 1000);
  await setHidden(page, false);
  await expect(page.getByTestId('vault-locked')).toContainText('5 分以上離れていたため');
  await page.getByRole('button', { name: 'パスワード帳を開く' }).click();
  await expect(page.getByTestId('vault-second-factor')).toBeVisible();
  await expect(page.getByTestId('vault-entry')).toHaveCount(0);
});

test('a member without a second factor is led to register one', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await open(page, { factor: 'not-enrolled' });
  const enroll = page.getByTestId('vault-enroll');
  await expect(enroll).toContainText('2段階認証の登録が必要です');
  await expect(enroll.getByRole('link', { name: '2段階認証を登録' })).toHaveAttribute('href', '#/settings/mfa');
  await expect(page.getByTestId('vault-entry')).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
});

test('when the opening runs out during a registration, the second factor is asked beside the form and what was typed is registered', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const { posted } = await open(page, { role: 'edit', factor: 'on', closeOnSave: true });
  await passFactor(page);
  await page.getByTestId('vault-add').click();
  await page.getByTestId('vault-form-name').fill('合成の請求サービス');
  await page.getByTestId('vault-form-password').fill('Synthetic-Billing-0001');
  await page.getByTestId('vault-form-save').click();
  await expect(page.getByTestId('vault-second-factor')).toContainText('本人確認をすると登録します');
  // It comes under a long form: brought into view, with the keyboard on it.
  await expect(page.getByTestId('vault-second-factor-code')).toBeInViewport();
  await expect(page.getByTestId('vault-second-factor-code')).toBeFocused();
  await expect(page.getByTestId('vault-form-name')).toHaveValue('合成の請求サービス');
  await expect(page.getByTestId('vault-form-save')).toBeDisabled();
  await passFactor(page);
  await expect(page.getByRole('status').filter({ hasText: '登録しました' })).toContainText('「合成の請求サービス」を登録しました');
  expect(posted).toHaveLength(2);
  const [a, b] = posted as { clientToken: string }[];
  expect(a!.clientToken).toBe(b!.clientToken);
});

test('an administrator turns the setting on, seeing who would be shut out, and off again', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await open(page, { canAdminister: true, factor: 'off' });
  await expect(page.getByTestId('vault-entry')).toHaveCount(1);
  await page.getByTestId('vault-settings-open').click();
  await expect(page.getByTestId('vault-settings-state')).toHaveText('求めない');
  await expect(page.getByTestId('vault-settings-missing')).toContainText('6 人のうち、2 人が2段階認証を登録していません：合成 花子、合成 次郎');
  await page.getByTestId('vault-settings-on').click();
  // On at once: this page opens the book again, too.
  await expect(page.getByTestId('vault-second-factor')).toBeVisible();
  await expect(page.getByRole('status').filter({ hasText: '必要になりました' })).toBeVisible();
  await expect(page.getByTestId('vault-entry')).toHaveCount(0);
  await passFactor(page);
  await expect(page.getByTestId('vault-settings-state')).toHaveText('必須');
  await page.getByTestId('vault-settings-off').click();
  await page.getByTestId('vault-settings-off-go').click();
  await expect(page.getByTestId('vault-settings-state')).toHaveText('求めない');
  await expect(page.getByTestId('vault-entry')).toHaveCount(1);
  // Off: 閉じる and back needs nothing more.
  await page.getByTestId('vault-lock').click();
  await page.getByRole('button', { name: 'パスワード帳を開く' }).click();
  await expect(page.getByTestId('vault-entry')).toHaveCount(1);
});

test('without a second factor at this sign-in (the demo) there is no setting', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await open(page, { canAdminister: true });
  await expect(page.getByTestId('vault-entry')).toHaveCount(1);
  await expect(page.getByTestId('vault-settings-open')).toHaveCount(0);
});

for (const width of [375, 320]) {
  test(`on a phone ${width}px wide the tabs and the row under them fit, the copy button is large and nothing scrolls sideways`, async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.setViewportSize({ width, height: 812 });
    await open(page);
    await expect(page.getByTestId('vault-entry')).toHaveCount(1);
    expect((await page.getByTestId('vault-copy').boundingBox())!.height).toBeGreaterThanOrEqual(44);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    // The book is shown: the row of tabs (which scrolls sideways on a phone, 2026-12-05) has brought 事務 into view, and
    // the row under it shows the book marked.
    for (const id of ['nav-office', 'office-vault']) {
      await expect(page.getByTestId(id)).toHaveAttribute('aria-current', 'page');
      await expect(page.getByTestId(id)).toBeInViewport({ ratio: 0.99 });
    }
  });
}
