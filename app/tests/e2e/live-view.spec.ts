import type { Browser, FrameLocator, Page } from '@playwright/test';
import type { LiveShot } from '../../src/shared/live-view.js';
import { expect, loginAs, openTab, openThread, test } from './fixtures.js';

// 設定 › みんなの画面 (2027-01-01, docs/live-view.md) on the demo's server, two browsers at once: what a master administrator
// sees of a member's screen, what never leaves the member's browser, and what the member is told. Who may look with the
// committee's login is covered by tests/api/live-view-discord.test.ts. All data is synthetic.
test.use({ server: 'live' });
test.setTimeout(90_000);

const ADMIN = 'u-admin';
const FULL = 'u-full';
const FULL_NAME = '全権限デモ';

/** A member's browser, with every copy of its screen it sends. */
async function member(browser: Browser, baseURL: string, o: { phone?: boolean; persona?: string } = {}) {
  const context = await browser.newContext({ baseURL, serviceWorkers: 'block', ...(o.phone ? { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true } : { viewport: { width: 1280, height: 800 } }) });
  const page = await context.newPage();
  const sent: LiveShot[] = [];
  // Read where it is sent: Playwright gives no body of a Blob.
  await page.exposeFunction('noteShot', (text: string) => void sent.push(JSON.parse(text) as LiveShot));
  await page.addInitScript(() => {
    const real = window.fetch;
    window.fetch = async (input, init) => {
      if (String(input).includes('/api/live-view/page/shot')) {
        const text = await new Response((init!.body as Blob).stream().pipeThrough(new DecompressionStream('gzip'))).text();
        await (window as unknown as { noteShot: (text: string) => Promise<void> }).noteShot(text);
      }
      return real(input, init);
    };
  });
  await loginAs(page, o.persona ?? FULL);
  return { page, sent, close: () => context.close() };
}

/** With this many people's screens in it: a page closed a moment ago (the test before) is there a few seconds more. */
async function openPanel(page: Page, people: number) {
  await page.goto('/#/settings/screens');
  await expect(page.getByRole('heading', { name: 'みんなの画面', level: 3 })).toBeVisible();
  await expect(page.getByTestId('live-card')).toHaveCount(people);
}
const card = (page: Page, name: string) => page.getByTestId('live-card').filter({ hasText: name });
const enlarge = (page: Page, name: string) => card(page, name).getByRole('button').click();
const notice = (page: Page) => page.getByTestId('live-view-notice');
const copyIn = (page: Page, place: string): FrameLocator => page.locator(place).frameLocator('iframe[title="画面の写し"]');

test('a master administrator sees a screen with what is being typed, and the person is told while it lasts', async ({ page, browser, baseURL }) => {
  await loginAs(page, ADMIN);
  await openPanel(page, 0);
  await expect(page.getByTestId('live-view-empty')).toBeVisible();

  const taro = await member(browser, baseURL!);
  await expect(card(page, FULL_NAME)).toContainText('メール');
  await expect(card(page, FULL_NAME)).toContainText('操作中・PC 1280×800');
  await expect(notice(taro.page)).toHaveText('管理者がこの画面を見ています');
  // It takes no click, and the page is where it was.
  expect(await notice(taro.page).locator('span').evaluate((e) => getComputedStyle(e).pointerEvents)).toBe('none');

  const small = copyIn(page, '[data-testid="live-card"]');
  await taro.page.getByRole('button', { name: 'メールを送信' }).first().click();
  await taro.page.getByTestId('compose-subject').fill('打ちかけの件名');
  await expect(small.getByTestId('compose-subject')).toHaveValue('打ちかけの件名');

  // Large, by its card; what changes there follows, another screen included.
  await enlarge(page, FULL_NAME);
  const dialog = page.getByTestId('live-large');
  await expect(dialog.getByRole('heading', { name: FULL_NAME })).toBeVisible();
  const large = copyIn(page, '[data-testid="live-large"]');
  await taro.page.getByTestId('compose-subject').fill('打ち直した件名');
  await expect(large.getByTestId('compose-subject')).toHaveValue('打ち直した件名');
  // The notice is the person's own: it is not in the copy.
  await expect(large.getByText('管理者がこの画面を見ています')).toHaveCount(0);
  await taro.page.goto('/#/books'); // the window it writes in covers the tabs
  await expect(dialog).toContainText('会計');
  await expect(large.getByRole('heading', { name: 'やること' }).first()).toBeVisible();

  // The page is closed and opened again: found again by the person.
  await taro.page.goto('about:blank');
  await expect(dialog).toContainText('閉じられたか、ほかの画面の後ろに隠れています', { timeout: 15_000 });
  await taro.page.goto('/#/calendar');
  await expect(dialog).toContainText('カレンダー', { timeout: 15_000 });

  // Esc closes it; on another part of the settings nobody looks any more.
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(notice(taro.page)).toHaveText('管理者がこの画面を見ています');
  await page.goto('/#/settings/theme');
  await expect(notice(taro.page)).toBeEmpty({ timeout: 15_000 });
  const before = taro.sent.length;
  await openTab(taro.page, 'tasks');
  await taro.page.waitForTimeout(2_000);
  expect(taro.sent.length).toBe(before);
  await taro.close();
});

test('what shows a secret never leaves the member’s browser', async ({ page, browser, baseURL }) => {
  const taro = await member(browser, baseURL!);
  await openTab(taro.page, 'vault');
  await expect(taro.page.getByText('SNS の公式アカウント（合成）')).toBeVisible();
  await loginAs(page, ADMIN);
  await openPanel(page, 1);
  await enlarge(page, FULL_NAME);
  const large = copyIn(page, '[data-testid="live-large"]');
  await expect(large.getByText('ここは映しません（パスワード帳）')).toBeVisible();

  // 個人情報送信モード: nothing of the form, from the moment it is on.
  await openTab(taro.page, 'inbox');
  await taro.page.getByRole('button', { name: 'メールを送信' }).first().click();
  await taro.page.getByTestId('compose-private-toggle').check();
  await expect(large.getByText('ここは映しません（個人情報送信モードのメールの中身）')).toBeVisible();
  await taro.page.getByTestId('compose-body').fill('免許証番号の合成の文');
  await taro.page.getByTestId('compose-files').setInputFiles([{ name: '合成の免許証.pdf', mimeType: 'application/pdf', buffer: Buffer.alloc(3000, 1) }]);
  await expect(taro.page.getByTestId('mail-compose')).toContainText('合成の免許証.pdf');
  // Thrown away and taken back, the window names the files it had, beside the form.
  await taro.page.getByTestId('mail-compose').getByRole('button', { name: '破棄' }).click();
  await taro.page.getByRole('button', { name: '元に戻す' }).click();
  await expect(taro.page.getByTestId('compose-dock-files')).toContainText('合成の免許証.pdf');
  await expect(large.getByText('ここは映しません（個人情報送信モードのメールの中身）')).toHaveCount(2);

  // Fields of their own kind: a password and a code as dots, a hidden field and a file's path not at all.
  await taro.page.evaluate(() => {
    const box = document.createElement('div');
    box.innerHTML = '<p>合成の欄</p><input type="password" id="t-password"><input autocomplete="one-time-code" id="t-code"><input type="hidden" value="隠した値の合成"><div hidden>隠した部分の合成</div><script type="application/json">合成のスクリプト</script>';
    document.body.append(box);
    (document.getElementById('t-password') as HTMLInputElement).value = 'synthetic-pass';
    (document.getElementById('t-code') as HTMLInputElement).value = '246810';
  });
  await expect(large.getByText('合成の欄')).toBeVisible();
  await expect(large.locator('#t-password')).toHaveValue('•'.repeat(14));
  await expect(large.locator('#t-code')).toHaveValue('•'.repeat(6));

  const everything = taro.sent.map((s) => s.html).join('\n');
  expect(taro.sent.length).toBeGreaterThan(2);
  for (const secret of ['SNS の公式アカウント（合成）', 'demo-koho', '免許証番号の合成の文', '合成の免許証', 'synthetic-pass', '246810', '隠した値の合成', '隠した部分の合成', '合成のスクリプト']) expect(everything, secret).not.toContain(secret);
  await taro.close();
});

test('a copy that is not what it says runs nothing and reads nothing from elsewhere', async ({ page, browser, baseURL }) => {
  // A member's browser under somebody else's control sends what it likes. (The fixture fails this test for a request elsewhere.)
  const context = await browser.newContext({ baseURL: baseURL! });
  const evil = context.request;
  expect((await evil.post('/api/session', { data: { userId: 'u-editor-a' } })).ok()).toBe(true);
  const hello = { page: 'e'.repeat(24), title: '合成', width: 1000, height: 700, touch: false, idleSeconds: 0, watched: false, tooLarge: false };
  const html = `<html><head><meta http-equiv="refresh" content="0;url=https://elsewhere.invalid/"><base href="https://elsewhere.invalid/"><link rel="stylesheet" href="https://elsewhere.invalid/a.css"><style>@import "https://elsewhere.invalid/b.css"; body { background: url(https://elsewhere.invalid/c.png) }</style></head>
    <body onload="parent.hacked=1"><p>写しの文</p><script>parent.hacked=2</script><img src="https://elsewhere.invalid/d.png" onerror="parent.hacked=3"><img src="x" onerror="parent.hacked=4">
    <a href="javascript:parent.hacked=5" autofocus>リンク</a><svg><image href="https://elsewhere.invalid/e.png"/><script>parent.hacked=6</script></svg><form action="https://elsewhere.invalid/f"><button>送る</button></form>
    <iframe src="https://elsewhere.invalid/g"></iframe><iframe data-live-mail srcdoc="<p>メールの文</p><script>top.hacked=7</script><img src='https://elsewhere.invalid/h.png'>"></iframe><video src="https://elsewhere.invalid/i.mp4" autoplay></video>
    <style>@\\69mport "/api/probe-1"; .p2 { background: u\\72l(/api/probe-2) }</style><p class="p2">細工</p><p style="background:u\\72l(/api/probe-3)">細工</p><p style="background:url(/api/probe-4">細工</p>
    <iframe data-live-mail style="background:url(/api/probe-5)" srcdoc="<p style='background:u\\72l(/api/probe-6)'>二つ目</p>"></iframe><svg><rect width="9" height="9" fill="url(/api/probe-7#a)" filter="url(/api/probe-8#a)" mask="url(/api/probe-9#a)"/><image width="9" height="9"><set attributeName="href" to="/api/probe-10"/></image></svg>
    <form style="background:url(/api/probe-11)"><input name="attributes"><input name="attributes">細工</form><link rel="stylesheet" href="/assets/../api/probe-12"></body></html>`;
  await loginAs(page, ADMIN);
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  // What left the browser: one its policy stopped is a request here too, failed as `csp`.
  const probed: string[] = [];
  page.on('requestfinished', (req) => req.url().includes('probe-') && probed.push(req.url()));
  page.on('requestfailed', (req) => req.url().includes('probe-') && req.failure()?.errorText !== 'csp' && probed.push(`${req.url()} ${req.failure()?.errorText}`));
  let going = true;
  const loop = (async () => {
    let watched = false;
    while (going) {
      const { state } = (await (await evil.post('/api/live-view/page', { data: { ...hello, watched } })).json()) as { state: string };
      watched = state !== 'idle';
      if (state === 'send') await evil.post(`/api/live-view/page/shot?page=${hello.page}`, { data: { width: 1000, height: 700, touch: false, bareScroll: false, html } });
    }
  })().catch(() => undefined);
  await openPanel(page, 1);
  await enlarge(page, '編集担当A');
  const large = copyIn(page, '[data-testid="live-large"]');
  await expect(large.getByText('写しの文')).toBeVisible();
  await expect(large.frameLocator('iframe').first().getByText('メールの文')).toBeVisible();
  await expect(large.frameLocator('iframe').last().getByText('二つ目')).toBeVisible();
  await page.waitForTimeout(1_000);
  expect(await page.evaluate(() => (window as { hacked?: number }).hacked)).toBeUndefined();
  for (const gone of ['script', 'meta', 'base', 'video', 'link']) await expect(large.locator(gone)).toHaveCount(0);
  await expect(large.locator('iframe')).toHaveCount(2);
  for (const mail of await large.locator('iframe').all()) await expect(mail).toHaveAttribute('sandbox', '');
  // Not even of this server, whose answer would come with the viewer's own sign-in.
  expect(probed).toEqual([]);
  await expect(page.locator('iframe[title="画面の写し"]')).toHaveAttribute('sandbox', 'allow-same-origin');
  expect(errors).toEqual([]);
  going = false;
  await context.close();
  await loop;
});

test('a mail’s body, a phone’s screen and its dark colours are shown as they are there', async ({ page, browser, baseURL }) => {
  const taro = await member(browser, baseURL!);
  await taro.page.getByLabel('検索語').fill('危険な HTML');
  await taro.page.getByLabel('検索語').press('Enter');
  await openThread(taro.page, '【検証用】危険な HTML');
  const phone = await member(browser, baseURL!, { phone: true, persona: 'u-viewer-b' });
  await phone.page.evaluate(() => localStorage.setItem('iyakusai.theme', 'dark'));
  await phone.page.reload();
  await loginAs(page, ADMIN);
  await openPanel(page, 2);
  await enlarge(page, FULL_NAME);
  const large = copyIn(page, '[data-testid="live-large"]');
  const own = await taro.page.frameLocator('.html-frame').locator('body').innerText();
  await expect.poll(async () => (await large.frameLocator('iframe').locator('body').innerText()).trim()).toBe(own.trim());

  // A menu over the page does not hide what the person is told: it is in the browser's top layer.
  expect(await notice(taro.page).locator('span').evaluate((e) => e.matches(':popover-open'))).toBe(true);

  // The next person, by the key too.
  await page.keyboard.press('ArrowRight');
  await expect(page.getByTestId('live-large')).toContainText('スマートフォン 390×844');
  await expect(large.locator('html')).toHaveAttribute('data-theme', 'dark');
  const background = (p: Page | FrameLocator) => p.locator('body').evaluate((e) => getComputedStyle(e).backgroundColor);
  expect(await background(large)).toBe(await background(phone.page));
  // What is for a finger is drawn so, though the viewer has a mouse.
  const height = (p: Page | FrameLocator) => p.locator('.global-nav a').first().evaluate((e) => (e as HTMLElement).offsetHeight);
  expect(await height(large)).toBe(await height(phone.page));
  await taro.close();
  await phone.close();
});

test('on a phone the list and the large view fit, and close by a button', async ({ page, browser, baseURL }) => {
  const taro = await member(browser, baseURL!);
  await page.setViewportSize({ width: 375, height: 700 });
  await loginAs(page, ADMIN);
  await openPanel(page, 1);
  await expect(card(page, FULL_NAME)).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  await enlarge(page, FULL_NAME);
  const dialog = page.getByTestId('live-large');
  const box = (await dialog.locator('.live-mirror-fit').boundingBox())!;
  expect(box.width).toBeLessThanOrEqual(375);
  expect(await dialog.evaluate((e) => e.scrollWidth)).toBeLessThanOrEqual(375);
  await dialog.getByRole('button', { name: '閉じる' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(card(page, FULL_NAME).getByRole('button')).toBeFocused();
  await taro.close();
});

test('nobody else has the part, and the demo of every day asks nothing of its pages', async ({ page, servers }) => {
  await loginAs(page, 'u-editor-a');
  await page.goto('/#/settings/screens');
  await expect(page.getByRole('heading', { name: 'アカウント', level: 3 })).toBeVisible();
  await expect(page.getByTestId('settings-section-screens')).toHaveCount(0);
  const refused = await page.request.post('/api/live-view/watch', { data: { look: [] } });
  expect(refused.status()).toBe(404);

  const demo = await servers.url('demo');
  const asked: string[] = [];
  page.on('request', (req) => asked.push(new URL(req.url()).pathname));
  await page.request.post(`${demo}/api/session`, { data: { userId: ADMIN } });
  await page.goto(`${demo}/#/settings`);
  await expect(page.getByTestId('settings-section-theme')).toBeVisible();
  await expect(page.getByTestId('settings-section-screens')).toHaveCount(0);
  await expect(notice(page)).toHaveCount(0);
  expect(asked.filter((p) => p.startsWith('/api/live-view'))).toEqual([]);
});

test('with the committee’s login it asks for the confirmation before anything is read', async ({ page }) => {
  let confirmed = false;
  const asked: string[] = [];
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    const respond = (json: unknown, status = 200) => route.fulfill({ status, json });
    if (path === '/api/session')
      return respond({
        demoAuthentication: false, authMode: 'discord', user: { id: 'iy-000001', displayName: '合成 委員長', roleLabel: '総務部', canManageAccess: true },
        account: { initialLoginId: 'iy-000001', studentId: '21000001', departments: ['総務部'], signIn: { previousLoginAt: null, failedSince: 0 } },
        degraded: false, passwordPolicy: { minLength: 12, maxLength: 128 }, sessionDays: 14, liveView: { watch: true },
        startup: { confirm: { hours: 12, passkey: false, remainingSeconds: confirmed ? 43_200 : 0 } },
      });
    if (path === '/api/auth/reauth') {
      confirmed = true;
      return respond({ ok: true });
    }
    if (path === '/api/live-view/watch') {
      asked.push(path);
      return confirmed ? respond({ screens: [] }) : respond({ error: 'confirm_required', message: '本人確認が必要です。' }, 401);
    }
    return respond({ error: 'not_found' }, 404);
  });
  await page.goto('/#/settings/screens');
  await expect(page.getByRole('heading', { name: 'みんなの画面を開くには本人確認が必要です' })).toBeVisible();
  expect(asked).toEqual([]);
  await page.getByLabel('ログインのパスワード').fill('synthetic-pass');
  await page.getByRole('button', { name: 'みんなの画面を開く' }).click();
  await expect(page.getByTestId('live-view-empty')).toBeVisible();
});
