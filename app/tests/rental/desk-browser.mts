// Hand-run check of the item desk in a real browser: registering one item after another, removing and putting back items,
// and messages beside the pressed button. Synthetic ledger on 127.0.0.1 only; not part of the CI jobs.
//   npx tsx tests/rental/desk-browser.mts          (screenshots go to RENTAL_DESK_OUT, or .tmp/desk-qa)
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium, expect, type Locator, type Page } from '@playwright/test';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp, SESSION_COOKIE } from '../../src/server/http/app.js';
import { RentalStore } from '../../src/server/rental/store.js';
import { seedRentalDemo } from '../../src/server/rental/seed.js';
import { EDITOR_A, EDITOR_C, seedState } from '../helpers.js';
import { metadata } from './helpers.js';

const root = path.resolve(import.meta.dirname, '../..');
const out = path.resolve(root, process.env.RENTAL_DESK_OUT ?? '.tmp/desk-qa');
const port = Number(process.env.RENTAL_DESK_PORT ?? 5291);
const origin = `http://127.0.0.1:${port}`;
mkdirSync(out, { recursive: true });

// QR codes of IY-100001 and IY-100002, shown to the page by a made-up camera.
const QR: Record<string, string> = {
  'IY-100001': 'iVBORw0KGgoAAAANSUhEUgAAABkAAAAZAQAAAADskrjOAAAAiElEQVQIHQF9AIL/Af8AAIEB/wAAgQHAqZh/Ad+EGgMB0Xj8OwHRmto7AdGk0DsB354AAwHAlax/Af/KNoEBxD51CQHYJzRNAf0otqUB2eZ8RQHFSEwnAf/Tw+sBwIoNKQHfYWvVAdFxDy8B0ZbEVQHRhICrAd9o4lcBwI0IKwH/AACBAf8AAIG3TjOaeXdSCgAAAABJRU5ErkJggg==',
  'IY-100002': 'iVBORw0KGgoAAAANSUhEUgAAABkAAAAZAQAAAADskrjOAAAAiElEQVQIHQF9AIL/Af8AAIEB/wAAgQHAkbB/Ad+UCgMB0Xr6OwHRfPg7AdGK6jsB34IcAwHAlax/Af/6BoEBw32FuwHM9G9RAdZFyJ0B4KPINQHOp0bFAf/UoA0BwKkw5wHfmEDJAdGTBRcB0YIIJQHRfOpJAd9nqZEBwJaFpQH/AACBAf8AAIFiezaaA8Md9wAAAABJRU5ErkJggg==',
};

const checks: string[] = [];
const errors: string[] = [];
const browser = await chromium.launch({ headless: true });

async function desk(width: number, height: number, touch: boolean) {
  const size = `${width}`;
  const dir = mkdtempSync(path.join(tmpdir(), 'iy-desk-'));
  const rental = new RentalStore(dir, { demo: true });
  seedRentalDemo(rental);
  const actor = { id: EDITOR_A, name: '試用スタッフ' };
  const group = rental.borrowerGroups().find((g) => g.name === '試用 模擬店A')!;
  rental.preassign(Array.from({ length: 14 }, (_, i) => ({ code: `IY-${100001 + i}`, name: i === 5 ? '試用 とても名前の長い折りたたみ式の作業机（天板 180cm・脚カバーつき）' : `試用 机 ${i + 1}`, url: `https://app.example.test/i/IY-${100001 + i}`, borrower_id: group.id, borrower_name: group.name, item_scope: i === 2 ? '学外' : '学内', ...(i === 2 ? { item_owner: '試用レンタル' } : {}) })), actor);
  const app = await buildApp({ store: new StateStore(await seedState(), null), listenPort: port, rental: { store: rental, itemOrigin: null, webDir: path.join(root, 'src/rental-web') } });
  await app.listen({ host: '127.0.0.1', port });
  const context = await browser.newContext({ viewport: { width, height }, hasTouch: touch, isMobile: touch, serviceWorkers: 'block' });
  await context.addCookies([{ name: SESSION_COOKIE, value: EDITOR_A, url: origin }]);
  await context.addInitScript((codes) => {
    const canvas = document.createElement('canvas'); canvas.width = 640; canvas.height = 480;
    const ctx = canvas.getContext('2d')!;
    const w = window as unknown as { showQR: (code: string) => void; cameraStarts: number };
    let shown = 'IY-100001';
    w.cameraStarts = 0; w.showQR = (code) => { shown = code; };
    const images = Object.fromEntries(Object.entries(codes).map(([code, png]) => { const image = new Image(); image.src = `data:image/png;base64,${png}`; return [code, image]; }));
    setInterval(() => { ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, 640, 480); ctx.imageSmoothingEnabled = false; ctx.drawImage(images[shown]!, 170, 90, 300, 300); }, 100);
    navigator.mediaDevices.getUserMedia = async () => { w.cameraStarts += 1; return canvas.captureStream(10); };
  }, QR);
  const page = await context.newPage();
  page.on('pageerror', (e) => errors.push(`${size}: ${e.message}`));
  page.on('dialog', (d) => void d.accept());
  const shot = (name: string) => page.screenshot({ path: path.join(out, `${size}-${name}.png`) });
  const pass = (text: string) => { checks.push(`${size}: ${text}`); console.log(`ok ${size}: ${text}`); };
  const message = page.locator('#message');

  /** The message is on the screen, inside its width, and close to the button that was pressed. */
  async function beside(button: Locator, text: string | RegExp, limit = 160) {
    await expect(message).toContainText(text);
    const [b, m] = [(await button.boundingBox())!, (await message.boundingBox())!];
    const gap = Math.max(m.y - (b.y + b.height), b.y - (m.y + m.height), 0);
    assert(gap <= limit, `message is ${gap}px from its button (${text})`);
    assert(m.y >= -1 && m.y + m.height <= height + 1, `message is off the screen (${text}) ${JSON.stringify(m)}`);
    assert(m.x >= 0 && m.x + m.width <= width + 1, `message is wider than the screen (${text})`);
    await fits(page);
  }
  async function fits(p: Page) {
    const over = await p.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert(over <= 0, `the page is ${over}px wider than the screen`);
  }
  const read = async (no: number) => { await page.locator('#item-code').fill(String(no)); await page.locator('#item-code').press('Enter'); await expect(page.locator('#current-code')).toContainText(`IY-${100000 + no}`); };
  // A read is ignored while the item before is being saved or closed (milliseconds), so wait for the desk to be free.
  const done = async (title: string) => { await expect(page.locator('#completion-title')).toBeVisible(); await expect(page.locator('#completion-title')).toContainText(title); };
  const close = async () => { await page.locator('#skip-item').click(); await expect(page.locator('#item-panel')).toBeHidden(); };
  const press = async (selector: string) => { await page.locator(selector).click(); };

  const openGroup = () => page.locator('.info-group summary', { hasText: '試用 模擬店A' }).click();

  await page.goto(`${origin}/rental`);
  await expect(page.locator('#workspace')).toBeVisible();

  // 1. One item after another.
  await read(11);
  await expect(page.locator('#workflow-skip')).toBeVisible();
  await fits(page); await shot('01-condition');
  await press('#workflow-skip');
  await expect(page.locator('#workflow-title')).toContainText('内容を確認');
  assert.equal(rental.item('IY-100011').status, 'ready');
  await expect(page.locator('#workflow-review-values')).toContainText('なし');
  await shot('02-review');
  await press('#workflow-next');
  await done('貸出処理が完了しました');
  assert.equal(rental.item('IY-100011').status, 'loaned');
  await fits(page); await shot('03-completed');
  assert.equal(await page.evaluate(() => document.activeElement?.id), touch ? 'completion-title' : 'item-code');
  pass('a loan takes two presses after reading, and the next number can be entered at once');
  await read(4); await press('#workflow-skip'); await press('#workflow-next');
  await done('貸出処理が完了しました');
  await read(11);
  await page.locator('[data-choice="return"]').click(); await press('#workflow-skip');
  await expect(page.locator('#workflow-title')).toContainText('返却');
  await press('#workflow-next');
  await done('返却処理が完了しました');
  assert.equal(rental.item('IY-100011').status, 'ready');
  pass('a return takes three presses');
  await read(3); await expect(page.locator('#workflow-skip')).toBeHidden();
  await close();
  await read(5); await page.locator('[data-damage="damage"]').click(); await expect(page.locator('#workflow-skip')).toBeHidden();
  await close();
  pass('the short way is not offered where a photo is required or damage was chosen');

  // 2. The camera goes on by itself, and does not read the label just finished again.
  await press('#scan-qr');
  await expect(page.locator('#current-code')).toContainText('IY-100001');
  await press('#workflow-skip'); await press('#workflow-next');
  await expect(page.locator('#camera-panel')).toBeVisible();
  await expect(page.locator('#camera-label')).toContainText('No.1 を登録しました。次のQRを写してください');
  await expect(page.locator('#completion-next')).toBeHidden();
  await page.waitForTimeout(1500);
  await expect(page.locator('#item-panel')).toBeHidden();
  await fits(page); await shot('04-camera-goes-on');
  await page.evaluate(() => (window as unknown as { showQR: (code: string) => void }).showQR('IY-100002'));
  await expect(page.locator('#current-code')).toContainText('IY-100002');
  await close();
  await expect(page.locator('#camera-label')).toContainText('No.2 を閉じました');
  await press('#stop-camera');
  await expect(page.locator('#camera-panel')).toBeHidden();
  assert.equal(await page.evaluate(() => (window as unknown as { cameraStarts: number }).cameraStarts), 3);
  pass('the camera starts again after a registration, skips the same label, and stops when closed');

  // 3. Removing items from the information tab.
  await press('#view-info');
  const row = (no: number) => page.locator(`li[data-feedback-key="item:IY-${100000 + no}"]`);
  await openGroup();
  await expect(row(6)).toBeVisible();
  await fits(page); await shot('05-info');
  await row(6).locator('.item-remove-button').click();
  await expect(page.locator('#item-removal')).toBeVisible();
  await expect(page.locator('#removal-values')).toContainText('試用 模擬店A');
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'removal-cancel');
  await shot('06-removal-dialog');
  await press('#removal-cancel');
  assert.equal(rental.item('IY-100006').status, 'ready');
  const place = (await row(6).boundingBox())!;
  await row(6).locator('.item-remove-button').click(); await press('#removal-submit');
  await expect(message).toContainText('を削除しました');
  await expect(message.locator('button')).toHaveText('元に戻す');
  const at = (await message.boundingBox())!;
  assert(Math.abs(at.y - place.y) < 200, `the answer moved ${at.y - place.y}px from the removed row`);
  await fits(page); await shot('07-removed-with-undo');
  await expect(row(6).locator('.info-no')).toHaveCount(0);
  assert.throws(() => rental.item('IY-100006'), /削除されています/);
  await message.locator('button').click();
  await expect(message).toContainText('元に戻しました');
  await expect(row(6).locator('.info-no')).toBeVisible();
  assert.equal(rental.item('IY-100006').planned_borrower_name, '試用 模擬店A');
  pass('an item is removed after a confirmation, and put back from the same place');

  await row(4).locator('.item-remove-button').click();
  await expect(page.locator('#removal-status')).toContainText('貸出中の物品は削除できません');
  await expect(page.locator('#removal-submit')).toBeHidden();
  await shot('08-removal-refused'); await press('#removal-cancel');
  pass('an item that is out cannot be removed, and the dialog says why');

  // Someone else lent it between the dialog and the press.
  await row(7).locator('.item-remove-button').click();
  await expect(page.locator('#removal-submit')).toBeVisible();
  rental.submit(metadata({ item_code: 'IY-100007', item_version: rental.item('IY-100007').version, borrower: '試用 模擬店B', photo_skip: true }), [], actor);
  await press('#removal-submit');
  await expect(page.locator('#removal-status')).toContainText('返却を登録してから');
  await press('#removal-reload');
  await expect(page.locator('#removal-values')).toContainText('試用 模擬店B');
  await press('#removal-cancel');
  pass('a loan made meanwhile stops the removal');

  await row(8).locator('.item-edit-button').click();
  await expect(page.locator('#item-editor')).toBeVisible();
  await page.locator('#item-edit-remove').scrollIntoViewIfNeeded(); await shot('09-editor');
  await press('#item-edit-remove'); await press('#removal-submit');
  await expect(message).toContainText('No.8 試用 机 8 を削除しました');
  await page.locator('#removed-items summary').click();
  await expect(page.locator('#removed-list li')).toHaveCount(1);
  await expect(page.locator('#removed-list')).toContainText('IY-100008');
  await page.locator('#removed-items').scrollIntoViewIfNeeded(); await fits(page); await shot('10-removed-list');
  const back = page.locator('#removed-list button'); await back.click();
  await expect(message).toContainText('No.8 試用 机 8 を元に戻しました');
  await expect(page.locator('#removed-list')).toContainText('削除した物品はありません');
  assert.equal(rental.item('IY-100008').status, 'ready');
  pass('the editor also removes, and the list of removed items puts back');

  // 4. Failures beside the pressed button.
  await page.route('**/items/IY-100012/metadata', (route) => route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: '保存を完了できませんでした。' }) }));
  await row(12).locator('.item-edit-button').click();
  await beside(row(12).locator('.item-edit-button'), '保存を完了できませんでした'); await shot('11-row-error');
  await page.route('**/api/rental/overview', (route) => route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: '一覧を読み込めませんでした。' }) }));
  await press('#info-refresh'); await expect(message).toContainText('一覧を読み込めませんでした');
  await beside(page.locator('#info-refresh'), '一覧を読み込めませんでした'); await shot('12-refresh-error');
  await page.unroute('**/api/rental/overview');
  await press('#view-work');
  await read(9);
  await page.route('**/items/IY-100009/corrections', (route) => route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: '訂正の記録を読み込めませんでした。' }) }));
  await press('#correct-current-item'); await beside(page.locator('#correct-current-item'), '訂正の記録を読み込めませんでした', 260); await shot('13-item-top-error');
  await close();
  pass('failures of a row, of the refresh button and of the item head stand beside them');

  // A registration the server refuses because the item was removed meanwhile is set aside, not sent again for ever.
  await read(10); await press('#workflow-skip');
  const version = Number(rental.item('IY-100010').version);
  await page.evaluate(async ({ version }) => { await fetch('/api/rental/items/IY-100010/removal', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-SMM-CSRF': '1' }, body: JSON.stringify({ operation_id: crypto.randomUUID(), expected_version: version, ledger_generation: 0 }) }); }, { version });
  await press('#workflow-next');
  const stuck = page.locator('#queue-list li', { hasText: 'IY-100010' });
  await expect(stuck.locator('.status')).toContainText('競合');
  const inspect = stuck.getByRole('button', { name: '最新状態を確認' }); await inspect.click();
  await beside(inspect, 'この物品は削除されています', 120); await shot('14-queue-row-error');
  await stuck.getByRole('button', { name: '未受付記録を保管' }).click();
  await expect(stuck.locator('.status')).toContainText('未受付・保管');
  await press('#resend'); await beside(page.locator('#resend'), '再送する未送信の登録はありません');
  pass('a queue row answers in its own row');

  await read(4); await press('#correct-current-item');
  await expect(page.locator('#correction-dialog')).toBeVisible();
  await press('#correction-void-submit');
  await expect(page.locator('#correction-void #correction-status')).toContainText('取り消す理由を入力してください');
  const [vb, vs] = [(await page.locator('#correction-void-submit').boundingBox())!, (await page.locator('#correction-status').boundingBox())!];
  assert(vs.y - (vb.y + vb.height) < 40 && vs.y + vs.height <= height, 'the correction error is not beside its button');
  await fits(page); await shot('15-correction-error');
  await page.locator('#correction-void-reason').fill('試用の取消'); await press('#correction-void-submit');
  await expect(page.locator('#correction-status')).toContainText('登録の取消を保存しました');
  await expect(page.locator('#correction-status')).toBeInViewport();
  await press('#correction-close');
  pass('a correction is refused beside its button and confirmed at the top');

  // 5. The counted supplies.
  await page.goto(`${origin}/rental/supplies`);
  await press('#tab-stock');
  const card = (name: string) => page.locator('#stock-list article', { has: page.locator('h3', { hasText: new RegExp(`^${name}$`) }) });
  const button = (name: string, label: string) => card(name).locator('.action-row').first().getByRole('button', { name: label });
  await expect(card('試用 パイプ椅子')).toBeVisible();
  await fits(page); await shot('20-stock');
  await button('試用 養生テープ', '試用 養生テープを編集').click();
  const edit = card('試用 養生テープ').locator('form');
  await edit.getByLabel('物品名').fill('試用 パイプ椅子');
  const save = edit.getByRole('button', { name: '変更を保存する' }); await save.click();
  await beside(save, '同じ名前の物品が登録されています');
  assert.equal(await edit.getByLabel('物品名').inputValue(), '試用 パイプ椅子');
  await shot('21-stock-edit-error');
  await edit.getByLabel('物品名').fill('試用 養生テープ（青）'); await save.click();
  await expect(card('試用 養生テープ（青）').locator('#message')).toContainText('変更を保存しました');
  pass('a counted item is edited in its card, and a refusal keeps what was typed');

  const tape = '試用 養生テープ（青）';
  await button(tape, `${tape}を削除`).click();
  await expect(card(tape)).toContainText('まだ削除できません'); await shot('22-stock-not-empty');
  await card(tape).getByRole('button', { name: '在庫を 0 に補正する' }).click();
  await card(tape).getByRole('button', { name: '在庫を補正する' }).click();
  await expect(card(tape)).toContainText('を削除しますか');
  await fits(page); await shot('23-stock-remove');
  await card(tape).getByRole('button', { name: '削除する' }).click();
  await expect(message).toContainText(`${tape}を削除しました`); await expect(message).toBeInViewport();
  await fits(page); await shot('24-stock-removed');
  await message.getByRole('button', { name: '元に戻す' }).click();
  await expect(card(tape).locator('#message')).toContainText('元に戻しました');
  await button(tape, `${tape}を削除`).click(); await card(tape).getByRole('button', { name: '削除する' }).click();
  await expect(card(tape)).toHaveCount(0);
  await page.locator('#stock-removed summary').click(); await page.locator('#stock-removed').scrollIntoViewIfNeeded(); await shot('25-stock-removed-list');
  await page.locator('#stock-removed-list button').click();
  await expect(card(tape).locator('#message')).toContainText('元に戻しました'); await expect(message).toBeInViewport();
  pass('a counted item is emptied, removed and put back');

  await button('試用 パイプ椅子', '在庫を補正').click();
  const stock = card('試用 パイプ椅子').locator('form'); await stock.getByLabel('増減数').first().fill('-1');
  const correct = stock.getByRole('button', { name: '在庫を補正する' }); await correct.click();
  await beside(correct, '理由をメモに書いて'); await shot('26-stock-error');
  assert.equal(await stock.getByLabel('増減数').first().inputValue(), '-1');
  await button('試用 パイプ椅子', '返却を記録する').click();
  const giveForm = card('試用 パイプ椅子').locator('form'); await giveForm.getByLabel('返った数').fill('2');
  await page.route('**/supplies/return', (route) => route.abort());
  const giveBack = giveForm.getByRole('button', { name: '返却を記録する' }); await giveBack.click();
  await beside(giveBack, '同じ内容のまま、もう一度押してください');
  assert.equal(await giveForm.getByLabel('返った数').inputValue(), '2');
  await page.unroute('**/supplies/return'); await giveBack.click();
  await expect(card('試用 パイプ椅子').locator('#message')).toContainText('返してもらいました');
  await press('#tab-lend'); await page.locator('#lend-group').fill('試用 模擬店A');
  await page.locator('#lend-items button:not(:disabled)').first().click();
  await page.locator('#lend-pick input').fill('0'); await page.locator('#lend-pick form').evaluate((f: HTMLFormElement) => { f.noValidate = true; });
  const add = page.locator('#lend-pick button[type=submit]'); await add.click(); await beside(add, '1 以上の整数'); await shot('27-pick-error');
  await page.locator('#lend-pick input').fill('1'); await add.click();
  await press('#lend-submit'); await beside(page.locator('#lend-submit'), '1 個貸しました'); await shot('28-lent');
  await press('#tab-collect'); await page.locator('#code-input').fill('IY-999999'); const open = page.locator('#code-form button'); await open.click();
  await beside(open, '登録されていません'); await shot('29-code-error');
  pass('the counted supplies answer beside the pressed button');

  // 6. Without the permission that registers items there is no way to remove one.
  await context.addCookies([{ name: SESSION_COOKIE, value: EDITOR_C, url: origin }]);
  await page.goto(`${origin}/rental`); await press('#view-info'); await openGroup(); await expect(row(1)).toBeVisible();
  await expect(page.locator('.item-remove-button:visible')).toHaveCount(0); await expect(page.locator('#removed-items')).toBeHidden();
  await expect(row(1).locator('.item-edit-button')).toBeVisible();
  await page.goto(`${origin}/rental/supplies`); await press('#tab-stock'); await expect(card('試用 パイプ椅子')).toBeVisible();
  await expect(page.locator('.remove-button')).toHaveCount(0); await expect(page.locator('#stock-removed')).toBeHidden();
  pass('a member who only lends is offered no removal');

  await context.close();
  await app.close();
  rental.close();
  rmSync(dir, { recursive: true, force: true });
}

try {
  await desk(375, 812, true);
  await desk(1280, 900, false);
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ passed: checks.length, pageErrors: errors.length, screenshots: out }));
} finally {
  await browser.close();
}
process.exit(0);
