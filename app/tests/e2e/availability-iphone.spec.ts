import { AVAILABILITY_PUSH_PATH } from '../../src/shared/availability.js';
import { addDays, jstDate } from '../../src/shared/calendar.js';
import { expect, loginAs, test } from './fixtures.js';

// 設定 › スケジュールの共有 with an iPhone (2026-12-28), against the demo server: choose it, get the key, send as the
// shortcut does (a request of its own with the key: no cookie), see it arrive and in the calendar, change the key, stop.
// Synthetic times only. The demo connects its first three people to Google; this one is not among them.

const WHO = 'u-noaccess-d';
const tomorrow = addDays(jstDate(new Date()), 1);

for (const [name, viewport] of [
  ['on a PC', { width: 1280, height: 800 }],
  ['on a phone', { width: 375, height: 812 }],
] as const) {
  test(`connects an iPhone, shows what it sends, and stops, ${name}`, async ({ page, playwright, baseURL }, info) => {
    await page.setViewportSize(viewport);
    await loginAs(page, WHO);
    await page.goto('/#/settings/availability');
    const part = page.getByTestId('availability-settings');
    await expect(part.getByLabel('カレンダー ID')).toBeVisible();
    await page.getByTestId('availability-source-iphone').check();
    await expect(part.getByLabel('カレンダー ID')).toHaveCount(0);
    await page.screenshot({ path: info.outputPath('1-choose.png'), fullPage: true });
    await page.getByTestId('availability-iphone-start').click();

    await expect(page.getByTestId('availability-state')).toContainText('iPhone からまだ届いていません');
    const value = await page.getByTestId('availability-key').inputValue();
    expect(value).toMatch(/^Bearer [A-Za-z0-9_-]{43}$/);
    const address = await page.getByTestId('availability-push-url').inputValue();
    expect(address).toBe(new URL(AVAILABILITY_PUSH_PATH, baseURL).toString());
    await page.screenshot({ path: info.outputPath('2-key.png'), fullPage: true });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);

    // The phone: no cookie of this browser.
    const phone = await playwright.request.newContext();
    const send = (key: string, busy: string) => phone.post(address, { headers: { authorization: key }, data: { busy, days: 42 } });
    const line = `${tomorrow}T14:00:00+09:00 ${tomorrow}T16:00:00+09:00`;
    expect((await send(value, `通院（例） ${line}`)).status()).toBe(422);
    const sent = await send(value, line);
    expect(sent.status()).toBe(200);
    expect((await sent.json()).message).toContain('予定あり 1 件を受け取りました');

    await page.getByTestId('availability-reload').click();
    await expect(page.getByTestId('availability-state')).toContainText('これからの予定あり 1 件');
    // The key made a moment ago is still there to paste after 再読み込み.
    await expect(page.getByTestId('availability-key')).toHaveValue(value);
    await page.screenshot({ path: info.outputPath('3-arrived.png'), fullPage: true });

    // Opened again: the key is not shown any more; a new one stops the one before.
    await page.reload();
    await expect(page.getByTestId('availability-state')).toContainText('これからの予定あり 1 件');
    await expect(page.getByTestId('availability-key')).toHaveCount(0);
    await page.screenshot({ path: info.outputPath('4-again.png'), fullPage: true });
    await page.getByTestId('availability-rekey').click();
    await expect(page.getByTestId('availability-key')).not.toHaveValue(value);
    expect((await send(value, line)).status()).toBe(401);

    // The calendar: the day has it, and the days before today are not called free for this person.
    await page.goto(`/#/calendar?date=${tomorrow}`);
    const day = page.locator('.cal-day-panel');
    await expect(day.locator('.cal-busy')).toContainText('予定あり 午後');
    await page.screenshot({ path: info.outputPath('5-calendar.png'), fullPage: true });

    await page.goto('/#/settings/availability');
    await page.getByRole('button', { name: 'スケジュールの共有を停止…' }).click();
    await page.getByTestId('availability-disconnect').click();
    await expect(page.getByTestId('availability-notice')).toContainText('iPhone のオートメーションも停止してください');
    await expect(page.getByTestId('availability-source-google')).toBeChecked();
    await phone.dispose();
  });
}
