import type { Page } from '@playwright/test';
import { expect, test } from './fixtures.js';

// 設定 › 機能の設定 (2026-12-11, access administrators): the official LINE's limit is lowered and groups are stopped,
// fewer days for the recordings say how many go before they are saved, a sender is added on a phone after saying how
// much mail it hides, the calendar check answers, a server without it leaves the part out, and 期限と見張り shows a file
// that cannot be read. The server is answered by the test (synthetic data only); its own rules are in
// tests/unit/feature-settings.test.ts and tests/api/feature-settings-discord.test.ts.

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

type Sent = { method: string; path: string; body: Record<string, unknown> | null };

/** A tiny stand-in for the server: the values, a version that moves with every save, the previews and the refusals. */
/** `asked`: filled with every path of this screen's server that the page asked for. */
async function serve(page: Page, options: { absent?: boolean; noMail?: boolean; asked?: string[] } = {}) {
  const sent: Sent[] = [];
  let version = 0;
  let limit: number | null = null;
  let stopped = false;
  let days: number | null = null;
  const added: string[] = [];
  const stamp = (saved: boolean) => (saved ? { updatedAt: '2026-12-11T03:00:00.000Z', updatedByName: '合成 委員長' } : { updatedAt: null, updatedByName: null });
  const view = () => ({
    version,
    canEdit: true,
    unreadable: null,
    line: {
      monthlyLimit: { source: limit === null ? 'file' : 'saved', value: limit ?? 200, file: 200, saved: limit, problem: null, ...stamp(limit !== null) },
      groups: { source: stopped ? 'saved' : 'file', allowed: !stopped, file: true, problem: null, ...stamp(stopped) },
    },
    minutes: { retention: { source: days === null ? 'file' : 'saved', value: days ?? 14, file: 14, saved: days, min: 1, max: 14, problem: null, ...stamp(days !== null) } },
    restrictedSenders: { file: ['bank.example.jp'], added: [...added], own: ['committee.example'], problem: null, ...stamp(added.length > 0) },
    availability: { serviceAccount: 'iyakusai-test@synthetic-project.iam.gserviceaccount.com' },
    history: [],
  });
  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    const method = request.method();
    if (path === '/api/session') return route.fulfill({ json: session });
    // The committee mailbox is there (the part is offered only with it).
    if (path === '/api/mail/status') return route.fulfill(options.noMail ? { json: { enabled: false } } : { json: { enabled: true, canOpen: true, reauthRequired: false, idleHours: 12, unhandledTotal: 0 } });
    if (path.startsWith('/api/feature-settings')) options.asked?.push(path);
    if (path.startsWith('/api/feature-settings') && options.absent) return route.fulfill({ status: 404, json: { error: 'not_found', message: '対象が見つからないか、閲覧権限がありません。' } });
    if (path === '/api/feature-settings' && method === 'GET') return route.fulfill({ json: view() });
    if (path === '/api/feature-settings/minutes-retention/preview') return route.fulfill({ json: { days: Number(url.searchParams.get('days')), deleted: 1 } });
    if (path === '/api/feature-settings/restricted-senders/preview') {
      const domain = String(url.searchParams.get('domain'));
      return route.fulfill({ json: domain === 'gmail.com' ? { domain, problem: '「gmail.com」は個人のメールにも使われるドメインなので追加できません。', messages: 0 } : { domain, problem: null, messages: 2 } });
    }
    if (path === '/api/feature-settings/availability-check') {
      sent.push({ method, path, body: request.postDataJSON() as Record<string, unknown> });
      return route.fulfill({ json: { outcome: 'ok', busyCount: 3, message: '読めました。今日から 7 日の「予定あり」は 3 件です（時刻は表示しません）。', serviceAccount: 'iyakusai-test@synthetic-project.iam.gserviceaccount.com' } });
    }
    if (path.startsWith('/api/feature-settings/') && (method === 'PUT' || method === 'POST')) {
      const body = request.postDataJSON() as Record<string, unknown>;
      sent.push({ method, path, body });
      if (path.endsWith('/line-monthly-limit')) limit = body.value as number | null;
      else if (path.endsWith('/line-groups')) stopped = body.stopped === true;
      else if (path.endsWith('/minutes-retention')) days = body.value as number | null;
      else if (path.endsWith('/restricted-senders')) added.push(String(body.domain));
      else if (path.endsWith('/restricted-senders/remove')) added.splice(added.indexOf(String(body.domain)), 1);
      version += 1;
      return route.fulfill({ json: view() });
    }
    return route.fulfill({ status: 404, json: { error: 'not_found', message: 'API が見つかりません。' } });
  });
  return sent;
}

test('the official LINE: the monthly limit goes down and up, saying what may cost, and groups are stopped and started again', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const sent = await serve(page);
  await page.goto('/#/settings/featureconfig');
  await expect(page.getByTestId('settings-section-featureconfig')).toBeVisible();
  const limit = page.getByTestId('feature-line-limit');
  await expect(page.getByTestId('feature-line-limit-state')).toHaveText('今の上限：200 通／月');
  await expect(limit).toContainText('設定ファイルの値（まだ変更していません）');
  await expect(limit.getByRole('button', { name: '保存' })).toBeDisabled();
  const field = limit.getByLabel('上限（通）');
  await field.fill('0');
  await expect(limit).toContainText('1〜100,000 通');
  await expect(limit.getByRole('button', { name: '保存' })).toBeDisabled();
  // Above the file's: it can be saved, and the screen says that it may cost.
  await expect(page.getByTestId('feature-line-limit-cost')).toHaveCount(0);
  await field.fill('250');
  await expect(page.getByTestId('feature-line-limit-cost')).toContainText('料金がかかることがあります');
  await expect(limit.getByRole('button', { name: '保存' })).toBeEnabled();
  await field.fill('150');
  await expect(page.getByTestId('feature-line-limit-cost')).toHaveCount(0);
  await limit.getByRole('button', { name: '保存' }).click();
  await expect(page.getByTestId('feature-line-limit-state')).toHaveText('今の上限：150 通／月');
  expect(sent.at(-1)).toEqual({ method: 'PUT', path: '/api/feature-settings/line-monthly-limit', body: { value: 150, expectedVersion: 0 } });
  await limit.getByRole('button', { name: '設定ファイルの値に戻す' }).click();
  await expect(page.getByTestId('feature-line-limit-state')).toHaveText('今の上限：200 通／月');
  expect(sent.at(-1)!.body).toEqual({ value: null, expectedVersion: 1 });

  const groups = page.getByTestId('feature-line-groups');
  await groups.getByRole('button', { name: 'グループへの送信を停止' }).click();
  await expect(page.getByTestId('feature-line-groups-state')).toContainText('停止しています');
  expect(sent.at(-1)!.body).toEqual({ stopped: true, expectedVersion: 2 });
  await groups.getByRole('button', { name: 'グループへの送信を許可' }).click();
  await expect(page.getByTestId('feature-line-groups-state')).toContainText('送信できます');
});

test('fewer days for the recordings say how many go first, and nothing is sent on cancel', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const sent = await serve(page);
  await page.goto('/#/settings/featureconfig');
  const part = page.getByTestId('feature-minutes');
  await expect(page.getByTestId('feature-minutes-state')).toContainText('14 日');
  await part.getByLabel('日数').fill('7');
  await part.getByRole('button', { name: '保存' }).click();
  const confirm = page.getByTestId('feature-minutes-confirm');
  await expect(confirm).toContainText('録音 1 件（1 時間以内に削除されます）');
  await expect(confirm).toContainText('削除した録音は元に戻せません');
  await confirm.getByRole('button', { name: 'キャンセル' }).click();
  await expect(confirm).toHaveCount(0);
  expect(sent).toHaveLength(0);
  await part.getByRole('button', { name: '保存' }).click();
  await page.getByTestId('feature-minutes-confirm').getByRole('button', { name: '変更する' }).click();
  await expect(page.getByTestId('feature-minutes-state')).toContainText('7 日');
  expect(sent).toEqual([{ method: 'PUT', path: '/api/feature-settings/minutes-retention', body: { value: 7, expectedVersion: 0 } }]);
});

test('a sender is added and removed on a phone after saying how much mail it hides or shows; one the server refuses says why', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 800 });
  const sent = await serve(page);
  await page.goto('/#/settings/featureconfig');
  const part = page.getByTestId('feature-senders');
  await expect(part.locator('li[data-domain="bank.example.jp"]')).toContainText('設定ファイル');
  const field = part.getByLabel('ドメイン（例：bank.example.jp）');
  await field.fill('gmail.com');
  await part.getByRole('button', { name: '追加', exact: true }).click();
  await expect(part.getByRole('alert')).toContainText('個人のメール');
  expect(sent).toHaveLength(0);
  await field.fill(' @Pay.Example.NET ');
  await part.getByRole('button', { name: '追加', exact: true }).click();
  const confirm = page.getByTestId('feature-senders-confirm');
  await expect(confirm).toContainText('「pay.example.net」');
  await expect(confirm).toContainText('2 通');
  await confirm.getByRole('button', { name: '追加する' }).click();
  await expect(part.locator('li[data-domain="pay.example.net"]')).toContainText('この画面で追加');
  expect(sent).toEqual([{ method: 'POST', path: '/api/feature-settings/restricted-senders', body: { domain: 'pay.example.net', expectedVersion: 0 } }]);
  // The one added here can be removed (not the file's), after saying who sees its mail then.
  await expect(part.getByRole('button', { name: /削除/ })).toHaveCount(1);
  await part.getByRole('button', { name: 'pay.example.net を削除' }).click();
  await expect(confirm).toContainText('委員全員');
  await expect(confirm).toContainText('2 通');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await confirm.getByRole('button', { name: '削除する' }).click();
  await expect(part.locator('li[data-domain="pay.example.net"]')).toHaveCount(0);
  expect(sent.at(-1)).toEqual({ method: 'POST', path: '/api/feature-settings/restricted-senders/remove', body: { domain: 'pay.example.net', expectedVersion: 1 } });
});

test('the calendar check answers in words', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const sent = await serve(page);
  await page.goto('/#/settings/featureconfig');
  const part = page.getByTestId('feature-availability-check');
  await expect(part).toContainText('iyakusai-test@synthetic-project.iam.gserviceaccount.com');
  await part.getByLabel('カレンダー ID（Gmail のアドレスなど）').fill('member@example.com');
  await part.getByRole('button', { name: '確認' }).click();
  await expect(page.getByTestId('feature-availability-result')).toContainText('「予定あり」は 3 件');
  expect(sent).toEqual([{ method: 'POST', path: '/api/feature-settings/availability-check', body: { calendarId: 'member@example.com' } }]);
});

test('a server without it leaves the part out of the list', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await serve(page, { absent: true });
  await page.goto('/#/settings/account');
  await expect(page.getByTestId('settings-section-account')).toBeVisible();
  await expect(page.getByTestId('settings-section-features')).toHaveCount(1); // its group is closed
  await expect(page.getByTestId('settings-section-featureconfig')).toHaveCount(0);
});

test('without the committee mailbox the part is not offered, and nothing is asked', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const asked: string[] = [];
  await serve(page, { noMail: true, asked });
  await page.goto('/#/settings/account');
  await expect(page.getByTestId('settings-section-features')).toHaveCount(1); // its group is closed
  await expect(page.getByTestId('settings-section-featureconfig')).toHaveCount(0);
  expect(asked).toEqual([]);
});

test('期限と見張り says when the values saved on the screen cannot be read', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/session') return route.fulfill({ json: session });
    if (path === '/api/system/watch') {
      return route.fulfill({
        json: {
          checkedAt: '2026-12-11T03:00:00.000Z',
          items: [],
          deadlines: { available: true, version: 0, items: [], updatedAt: null, updatedByName: null, unreadable: null },
          features: { readAt: '2026-12-11T02:00:00.000Z', items: [], screen: { file: 'feature-settings.json', unreadable: 'JSON として読めません。', problems: [] } },
          notices: { botSeenAt: null, posting: null, pending: [], lastSent: null },
        },
      });
    }
    return route.fulfill({ status: 404, json: { error: 'not_found', message: 'API が見つかりません。' } });
  });
  await page.goto('/#/settings/watch');
  const row = page.getByTestId('watch-feature-settings');
  await expect(row).toContainText('JSON として読めません。');
  await expect(row).toContainText('設定ファイルの値で動いています');
  await expect(row).toHaveAttribute('data-level', 'alert');
  await expect(page.getByTestId('watch-summary')).toContainText('警告');
});
