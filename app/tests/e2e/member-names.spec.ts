import type { Page } from '@playwright/test';
import { expect, test } from './fixtures.js';

// 設定 › 委員の氏名 (2026-12-07, master administrators): the members without a name come first and are filled in one
// after another (Enter saves and moves on), a row keeps its place once saved, a name is put right or taken out with a
// way back, and a conflict keeps what was typed. The server is answered by the test (synthetic data only); its own
// rules are in tests/discord-auth/member-names.test.ts and tests/api/member-names-discord.test.ts.

const CHAIR = '1000000000000001001';
const SOMU = '1000000000000001002';
const TARO = '1000000000000001003';
const HANAKO = '1000000000000001004';
const GONE = '1000000000000001009';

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

type Saved = { discordUserId: string; name: string | null; expectedVersion: number };

/** A tiny stand-in for the server: one roster, a version that moves with every save, and the record. */
async function serve(page: Page, options: { absent?: boolean; conflictOnce?: boolean } = {}) {
  const sent: Saved[] = [];
  const names = new Map<string, string>([
    [CHAIR, '合成 委員長'],
    [SOMU, '合成 総務'],
    [GONE, '合成 退会'],
  ]);
  const people = [
    { discordUserId: CHAIR, studentId: '20000001', loginId: 'iy-00000001', departments: ['総務部'], pending: false },
    { discordUserId: SOMU, studentId: '20000002', loginId: 'iy-00000002', departments: ['総務部'], pending: false },
    { discordUserId: TARO, studentId: '20000003', loginId: 'iy-00000003', departments: ['企画部'], pending: false },
    { discordUserId: HANAKO, studentId: null, loginId: 'iy-00000004', departments: [], pending: true },
  ];
  let version = 0;
  let conflict = options.conflictOnce === true;
  const history: unknown[] = [];
  const view = () => {
    const members = people.map((p) => ({ ...p, name: names.get(p.discordUserId) ?? null }));
    members.sort((a, b) => ((a.name === null) !== (b.name === null) ? (a.name === null ? -1 : 1) : (a.name ?? a.studentId ?? a.loginId).localeCompare(b.name ?? b.studentId ?? b.loginId, 'ja')));
    return {
      version,
      source: version ? 'saved' : 'config',
      unreadable: null,
      initialUnreadable: null,
      updatedAt: version ? '2026-12-07T01:00:00.000Z' : null,
      updatedByName: version ? '合成 委員長' : null,
      members,
      others: names.has(GONE) ? [{ discordUserId: GONE, name: names.get(GONE), studentId: '20000009', account: 'retired' }] : [],
      history: [...history].reverse(),
    };
  };
  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path === '/api/session') return route.fulfill({ json: session });
    if (path === '/api/member-names' && options.absent) return route.fulfill({ status: 404, json: { error: 'not_found', message: '対象が見つからないか、閲覧権限がありません。' } });
    if (path === '/api/member-names' && request.method() === 'GET') return route.fulfill({ json: view() });
    if (path === '/api/member-names' && request.method() === 'PUT') {
      const body = request.postDataJSON() as Saved;
      sent.push(body);
      if (conflict || body.expectedVersion !== version) {
        conflict = false;
        version += 1;
        return route.fulfill({ status: 409, json: { error: 'conflict', message: '別の操作で名簿が変わりました。再読み込みしてから、もう一度保存してください。' } });
      }
      const p = people.find((x) => x.discordUserId === body.discordUserId);
      history.push({ at: '2026-12-07T01:00:00.000Z', actorName: '合成 委員長', discordUserId: body.discordUserId, studentId: p?.studentId ?? '20000009', before: names.get(body.discordUserId) ?? null, after: body.name });
      if (body.name === null) names.delete(body.discordUserId);
      else names.set(body.discordUserId, body.name);
      version += 1;
      return route.fulfill({ json: view() });
    }
    return route.fulfill({ status: 404, json: { error: 'not_found', message: 'API が見つかりません。' } });
  });
  return sent;
}

const row = (page: Page, uid: string) => page.getByTestId('member-names').locator(`li[data-member="${uid}"]`);

test('a master fills in the members without a name one after another, and each row stays where it was', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const sent = await serve(page);
  await page.goto('/#/settings/names');
  const panel = page.getByTestId('member-names');
  await expect(panel.getByRole('heading', { name: '委員の氏名' })).toBeVisible();
  await expect(page.getByTestId('settings-section-names')).toBeVisible();
  await expect(page.getByTestId('member-names-source')).toContainText('サーバーの名簿ファイルの初めの値');
  await expect(page.getByTestId('member-names-unnamed')).toContainText('名前のない委員が 2 人います');
  const first = page.getByTestId('member-names-first');
  await expect(first.locator('li')).toHaveCount(2);
  await expect(panel.getByRole('heading', { name: '名前のない委員（あと 2 人）' })).toBeVisible();
  await expect(row(page, HANAKO)).toContainText('ログインID iy-00000004');
  await expect(row(page, HANAKO)).toContainText('登録の途中');

  const taro = row(page, TARO).getByRole('textbox');
  await taro.fill('  合成 太郎 ');
  await expect(row(page, TARO).getByRole('button', { name: '保存' })).toBeEnabled();
  await taro.press('Enter');
  await expect(row(page, TARO)).toContainText('保存しました。');
  expect(sent).toEqual([{ discordUserId: TARO, name: '合成 太郎', expectedVersion: 0 }]);
  // Still in the first group (no jump), and the next one without a name has the focus.
  await expect(first.locator('li').first()).toHaveAttribute('data-member', TARO);
  await expect(panel.getByRole('heading', { name: '名前のない委員（あと 1 人）' })).toBeVisible();
  const hanako = row(page, HANAKO).getByRole('textbox');
  await expect(hanako).toBeFocused();
  await page.keyboard.type('合成 花子');
  await page.keyboard.press('Enter');
  await expect(panel.getByRole('heading', { name: '名前のない委員（全員の名前を保存しました）' })).toBeVisible();
  expect(sent.at(-1)).toEqual({ discordUserId: HANAKO, name: '合成 花子', expectedVersion: 1 });
  await expect(page.getByTestId('member-names-unnamed')).toHaveCount(0);
  await expect(page.getByTestId('member-names-source')).toContainText('この画面で保存したもの');

  // Read again: the named ones move down with the others.
  await panel.getByRole('button', { name: '再読み込み' }).click();
  await expect(page.getByTestId('member-names-first')).toHaveCount(0);
  await expect(page.getByTestId('member-names-second').locator('li')).toHaveCount(4);
  await page.getByTestId('member-names-history').locator('summary').click();
  await expect(page.getByTestId('member-names-history')).toContainText('学籍番号 20000003：（名前なし） → 合成 太郎');
});

test('a name is found, put right, taken out and put back; a name of someone who left can be taken out', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 800 });
  const sent = await serve(page);
  await page.goto('/#/settings/names');
  const panel = page.getByTestId('member-names');
  // Found by the name, then renamed to one the search no longer finds: the row stays while it is typed and once saved.
  await panel.getByLabel('名前・学籍番号で絞り込み').fill('総務');
  await expect(panel.locator('li[data-member]')).toHaveCount(1);
  const somu = row(page, SOMU).getByRole('textbox');
  await somu.fill('合成 庶務長');
  await expect(somu).toBeFocused();
  await row(page, SOMU).getByRole('button', { name: '保存' }).click();
  await expect(row(page, SOMU)).toContainText('保存しました（合成 総務 → 合成 庶務長）。');
  await expect(row(page, SOMU).getByRole('button', { name: '元に戻す' })).toBeVisible();

  // Emptied: the button says what it does, and the way back puts the name back.
  await somu.fill('');
  await row(page, SOMU).getByRole('button', { name: '名前を削除' }).click();
  await expect(row(page, SOMU)).toContainText('名前を削除しました（合成 庶務長）。');
  await row(page, SOMU).getByRole('button', { name: '元に戻す' }).click();
  await expect(row(page, SOMU)).toContainText('元に戻しました。');
  await expect(somu).toHaveValue('合成 庶務長');
  expect(sent.map((s) => s.name)).toEqual(['合成 庶務長', null, '合成 庶務長']);
  // The phone width keeps the page from scrolling sideways.
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  await panel.getByLabel('名前・学籍番号で絞り込み').fill('');
  const others = page.getByTestId('member-names-others');
  await others.locator('summary').click();
  await expect(others).toContainText('サーバーを抜けた人（アカウントは無効）・学籍番号 20000009');
  await others.getByRole('button', { name: '合成 退会 さんの名前を削除' }).click();
  await expect(others).toContainText('名前を削除しました（合成 退会）。');
  await expect(others.getByRole('button', { name: '合成 退会 さんの名前を削除' })).toHaveCount(0);
});

test('the Enter that ends a conversion of the IME does not save', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const sent = await serve(page);
  await page.goto('/#/settings/names');
  const taro = row(page, TARO).getByRole('textbox');
  await taro.fill('合成 太郎');
  await taro.dispatchEvent('keydown', { key: 'Enter', code: 'Enter', isComposing: true, bubbles: true });
  await expect(row(page, TARO).getByRole('button', { name: '保存' })).toBeEnabled();
  expect(sent).toEqual([]);
  await expect(taro).toBeFocused();
  await taro.press('Enter');
  await expect(row(page, TARO)).toContainText('保存しました。');
  expect(sent).toHaveLength(1);
});

test('a conflict keeps what was typed and reads the list again', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const sent = await serve(page, { conflictOnce: true });
  await page.goto('/#/settings/names');
  const taro = row(page, TARO).getByRole('textbox');
  await taro.fill('合成 太郎');
  await taro.press('Enter');
  await expect(row(page, TARO).getByRole('alert')).toContainText('別の操作で名簿が変わりました');
  await expect(taro).toHaveValue('合成 太郎');
  await row(page, TARO).getByRole('button', { name: '保存' }).click();
  await expect(row(page, TARO)).toContainText('保存しました。');
  // The second save sent the version read again.
  expect(sent.map((s) => s.expectedVersion)).toEqual([0, 1]);
});

test('is not listed for anyone the server answers 404', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await serve(page, { absent: true });
  const answered = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/member-names' && r.status() === 404);
  await page.goto('/#/settings/account');
  await answered;
  await expect(page.getByTestId('settings-section-account')).toBeVisible();
  await expect(page.getByTestId('settings-section-names')).toHaveCount(0);
});
