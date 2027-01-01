import type { Locator, Page } from '@playwright/test';
import type { BatchDetail } from '../../src/shared/connect.js';
import type { GasSettings } from '../../src/shared/gasConnect.js';
import type { BroadcastOptionsResponse } from '../../src/shared/line.js';
import { expect, loginAs, openTab, resetSample, test } from './fixtures.js';

// The full demo uses synthetic sheets, mail, and LINE conversations. The fixture blocks external requests.
test.use({ server: 'bank' });
test.beforeEach(async ({ page }) => resetSample(page));

/** The check before sending asks for a tick only when it found something. */
async function tickIfAsked(scope: Page | Locator, id: string): Promise<void> {
  const tick = scope.getByTestId(id);
  if ((await tick.count()) > 0) await tick.check();
}

async function submitBatch(page: Page, kind: 'mail' | 'line', button: string): Promise<BatchDetail> {
  const response = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith(`/api/connect/batches/${kind}`));
  await page.getByTestId(button).click();
  const result = await response;
  expect(result.status()).toBe(201);
  const batch = (await result.json()) as BatchDetail;
  await expect.poll(async () => {
    const detail = await page.request.get(`/api/connect/batches/${batch.id}`);
    expect(detail.ok()).toBe(true);
    return (await detail.json() as BatchDetail).counts.sent;
  }, { timeout: 15_000 }).toBe(1);
  return batch;
}

test('mail merge can leave an empty sheet tab, and sends only the selected previewed row', async ({ page }) => {
  await loginAs(page, 'u-full');
  await page.route('**/api/connect/sheet', (route) => {
    const { url, tab } = route.request().postDataJSON() as { url: string; tab?: number };
    if (!url.endsWith('#gid=7') || tab !== undefined) return route.fallback();
    return route.fulfill({
      json: { title: '合成の宛先', tabs: [{ id: 7, title: '空のシート' }, { id: 0, title: '出展団体' }], tab: { id: 7, title: '空のシート' }, rows: [] },
    });
  });
  await page.getByTestId('compose-new').click();
  const compose = page.getByTestId('mail-compose');
  await compose.getByText('シートから選ぶ', { exact: true }).press('Enter');
  const address = compose.getByTestId('sheet-url');
  await address.fill('https://docs.google.com/spreadsheets/d/synthetic-sheet-for-connect/edit#gid=7');
  await address.press('Enter');
  await expect(compose.getByTestId('sheet-error')).toContainText('読み取れる行がありません');
  await compose.getByTestId('sheet-tab').selectOption('0');
  await expect(compose.getByTestId('sheet-count')).toContainText('5 行を選択中');

  await compose.getByTestId('sheet-none').click();
  await compose.getByTestId('sheet-row').first().check();
  await compose.getByTestId('sheet-merge').click();
  // The sheet folds away, and opens again for other rows.
  await expect(compose.getByTestId('sheet-url')).toBeHidden();
  await compose.getByTestId('merge-rows-change').click();
  await expect(compose.getByTestId('sheet-count')).toContainText('1 行を選択中');
  // From here on the ticks are whom it goes to, at once.
  await expect(compose.getByTestId('sheet-merge')).toHaveCount(0);
  await compose.getByTestId('sheet-row').nth(1).check();
  await expect(compose.getByTestId('merge-table')).toContainText('の 2 行に');
  await compose.getByTestId('sheet-none').click();
  await expect(compose.getByTestId('merge-table')).toContainText('行を選択していません');
  await compose.getByTestId('compose-check').click();
  await expect(compose.getByTestId('merge-table')).toContainText('送信する行を 1 行以上選択してください。');
  await compose.getByTestId('sheet-row').first().check();
  await expect(compose.getByTestId('merge-table')).toContainText('の 1 行に');
  await compose.getByText('シートから選ぶ', { exact: true }).press('Enter');

  // A column goes where the cursor is, and what is typed right after it goes behind it.
  const column = (name: string) => compose.getByTestId('merge-column').filter({ hasText: name });
  await compose.getByTestId('compose-subject').click();
  await column('団体名').click();
  await page.keyboard.type('へのご案内');
  await expect(compose.getByTestId('compose-subject')).toHaveValue('{団体名}へのご案内');
  await compose.getByTestId('compose-body').fill(' 様\nブースは  です。');
  await compose.getByTestId('compose-body').press('Control+Home');
  await column('代表者').click();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Home');
  await page.keyboard.type('お使いいただく');
  for (let i = 0; i < 'ブースは '.length; i += 1) await page.keyboard.press('ArrowRight');
  await column('ブース番号').click();
  await page.keyboard.type('番');
  await expect(compose.getByTestId('compose-body')).toHaveValue('{代表者} 様\nお使いいただくブースは {ブース番号}番 です。');
  await compose.getByTestId('compose-check').click();
  await expect(compose.getByRole('heading', { name: '送信内容の確認' })).toBeInViewport();
  await expect(compose.getByTestId('merge-subject')).toHaveText('合成研究会「サンプル」へのご案内');
  await expect(compose.getByTestId('merge-body')).toContainText('ブースは A-1番 です。');
  await page.screenshot({ path: '.tmp/connect-mail-preview.png' });
  await tickIfAsked(compose, 'compose-confirm');
  await submitBatch(page, 'mail', 'compose-send');
  await page.getByRole('button', { name: '進み具合を見る' }).click();
  await expect(page.getByTestId('batch-progress-text')).toContainText('送信済み');
});

test('a merge and 個人情報送信モード are not used together, and each says why', async ({ page }) => {
  await loginAs(page, 'u-full');
  await page.getByTestId('compose-new').click();
  const compose = page.getByTestId('mail-compose');
  const mode = compose.getByTestId('compose-private-toggle');
  await mode.check();
  await compose.getByText('シートから選ぶ', { exact: true }).click();
  await compose.getByTestId('sheet-how-paste').check();
  await compose.getByTestId('sheet-paste').fill('団体名\tメール\n合成商店\tshop@partner.example\n合成書店\tbooks@partner.example');
  await compose.getByTestId('sheet-read-pasted').click();
  // The rows can still be the recipients of the one mail.
  await expect(compose.getByTestId('sheet-private')).toContainText('差し込み送信は使えません');
  await expect(compose.getByTestId('sheet-merge')).toHaveCount(0);
  await compose.getByTestId('sheet-add').click();
  await expect(compose.getByTestId('compose-bcc')).toHaveValue(/shop@partner\.example/);
  await compose.getByTestId('sheet-added').getByRole('button', { name: '取り消す' }).click();

  await mode.uncheck();
  await expect(compose.getByTestId('sheet-private')).toHaveCount(0);
  await compose.getByTestId('sheet-merge').click();
  await expect(compose.getByTestId('merge-table')).toContainText('の 2 行に');
  await expect(mode).toBeDisabled();
  await expect(compose.getByTestId('compose-private')).toContainText('差し込み送信では使えません');
  await compose.getByTestId('merge-stop').click();
  await expect(mode).toBeEnabled();
});

test('a merge that needs an approval is returned, asked for again, and goes out only once it is approved', async ({ page }) => {
  await loginAs(page, 'u-editor-a');
  await page.getByTestId('compose-new').click();
  const compose = page.getByTestId('mail-compose');
  await compose.getByText('シートから選ぶ', { exact: true }).click();
  await compose.getByTestId('sheet-how-paste').check();
  await compose.getByTestId('sheet-paste').fill('団体名\tメール\t金額\n合成商店\tshop@partner.example\t3,000\n合成書店\t\t5,000');
  await compose.getByTestId('sheet-read-pasted').click();
  await compose.getByTestId('sheet-merge').click();
  await compose.getByTestId('compose-subject').fill('{団体名} 様へのご案内');
  await compose.getByTestId('compose-body').fill('金額は {金額} 円です。');
  await compose.getByTestId('compose-check').click();
  await tickIfAsked(compose, 'compose-confirm');
  const asked = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith('/api/connect/batches/mail'));
  await compose.getByTestId('compose-send').click();
  const { id } = (await (await asked).json()) as BatchDetail;
  const detail = async () => (await (await page.request.get(`/api/connect/batches/${id}`)).json()) as BatchDetail;
  expect(await detail()).toMatchObject({ state: 'pending', count: 1, counts: { sent: 0 } });
  await page.getByRole('button', { name: '依頼を開く' }).click();
  await expect(page.getByTestId('batch-detail')).toContainText('校閲者の承認を待っています');
  const address = page.url();

  const as = async (persona: string) => {
    await loginAs(page, persona);
    await page.goto('about:blank');
    await page.goto(address);
    await expect(page.getByTestId('batch-detail')).toBeVisible();
  };
  await as('u-full');
  await page.getByTestId('batch-return-open').click();
  await page.getByTestId('batch-return-text').fill('期限も書いてください。');
  await page.getByTestId('batch-return-send').click();
  await expect(page.getByTestId('batch-message')).toHaveText('差し戻しました。');

  await as('u-editor-a');
  await expect(page.getByTestId('batch-return-comment')).toContainText('期限も書いてください。');
  await page.getByTestId('batch-resubmit').click();
  await expect(compose.getByTestId('compose-body')).toHaveValue(/金額は \{金額\} 円です。/);
  await compose.getByTestId('compose-body').fill('金額は {金額} 円、期限は 1 月 15 日です。');
  await compose.getByTestId('compose-check').click();
  await tickIfAsked(compose, 'compose-confirm');
  await compose.getByTestId('compose-send').click();
  await expect.poll(async () => (await detail()).state).toBe('pending');

  await as('u-full');
  await page.getByTestId('batch-item-show').click();
  await expect(page.getByTestId('batch-item-body')).toContainText('金額は 3,000 円、期限は 1 月 15 日です。');
  await tickIfAsked(page, 'batch-confirm');
  await page.getByTestId('batch-approve').click();
  await expect(page.getByTestId('batch-message')).toBeInViewport();
  await expect.poll(async () => (await detail()).counts.sent, { timeout: 15_000 }).toBe(1);
});

test('the rows of a preview stay where they are when one is ticked, and the message asked for comes into view', async ({ page }) => {
  await loginAs(page, 'u-full');
  await page.getByTestId('compose-new').click();
  const compose = page.getByTestId('mail-compose');
  await compose.getByText('シートから選ぶ', { exact: true }).click();
  await compose.getByTestId('sheet-url').fill('https://docs.google.com/spreadsheets/d/synthetic-sheet-for-connect/edit');
  await compose.getByTestId('sheet-url').press('Enter');
  await compose.getByTestId('sheet-merge').click();
  await compose.getByTestId('compose-subject').fill('搬入のご案内');
  await compose.getByTestId('compose-body').fill('{団体名} 様\n搬入は {搬入時刻} です。');
  await compose.getByTestId('compose-check').click();
  await expect(compose.getByTestId('merge-count')).toContainText('5 行のうち 4 行');
  const rows = compose.getByTestId('merge-list').getByRole('listitem');
  await expect(rows.first()).toContainText('合成写真部（例）');
  await expect(rows.first()).toContainText('「搬入時刻」が空欄です');
  await compose.getByTestId('merge-row').first().check();
  await expect(compose.getByTestId('merge-count')).toContainText('5 行すべて');
  await expect(rows.first()).toContainText('空欄のまま送信します');
  await compose.getByTestId('merge-row-show').last().click();
  await expect(compose.getByTestId('merge-message')).toBeFocused();
  await expect(compose.getByTestId('merge-to')).toContainText('tea@club.example');
  await expect(compose.getByTestId('merge-to')).toBeInViewport();
});

// The answer to a request is lost on the way, and what was written is changed before it is asked for again.
for (const kind of ['mail', 'line'] as const) {
  test(`a ${kind} merge whose answer was lost is not sent a second time with other words`, async ({ page }) => {
    await loginAs(page, 'u-full');
    let lost = true;
    const answers: number[] = [];
    await page.route(`**/api/connect/batches/${kind}`, async (route) => {
      const response = await route.fetch();
      answers.push(response.status());
      if (!lost) return route.fulfill({ response });
      lost = false;
      return route.abort('connectionreset');
    });
    if (kind === 'line') {
      await openTab(page, 'line');
      await page.getByTestId('line-broadcast-side').click();
    } else await page.getByTestId('compose-new').click();
    const form = page.getByTestId(kind === 'line' ? 'line-broadcast' : 'mail-compose');
    const at = kind === 'line' ? { body: 'line-send-body', check: 'broadcast-prepare', confirm: 'broadcast-confirm', send: 'broadcast-send', message: 'broadcast-message', open: 'broadcast-made-open' } : { body: 'compose-body', check: 'compose-check', confirm: 'compose-confirm', send: 'compose-send', message: 'compose-message', open: 'compose-made-open' };
    await form.getByText('シートから選ぶ', { exact: true }).click();
    await form.getByTestId('sheet-url').fill('https://docs.google.com/spreadsheets/d/synthetic-sheet-for-connect/edit');
    await form.getByTestId('sheet-url').press('Enter');
    if (kind === 'line') await form.getByTestId('sheet-tab').selectOption('1');
    await form.getByTestId('sheet-none').click();
    await form.locator('[data-testid="sheet-row"]:enabled').first().check();
    await form.getByTestId('sheet-merge').click();
    if (kind === 'mail') await form.getByTestId('compose-subject').fill('ご案内');
    await form.getByTestId(at.body).fill('1 回目の内容です。');
    await form.getByTestId(at.check).click();
    await tickIfAsked(form, at.confirm);
    await form.getByTestId(at.send).click();
    await expect(form.getByTestId(at.message)).toContainText('もう一度押すと確認できます');

    await form.getByRole('button', { name: '編集に戻る' }).click();
    await form.getByTestId(at.body).fill('変更した内容です。');
    await form.getByTestId(at.check).click();
    await tickIfAsked(form, at.confirm);
    await form.getByTestId(at.send).click();
    await expect(form.getByTestId(at.message)).toContainText('そのあとで変更した内容は、送信していません。');
    expect(answers).toEqual([201, 409]);

    await form.getByTestId(at.open).click();
    await expect(page.getByTestId('batch-progress-text')).toContainText('送信済み', { timeout: 15_000 });
    await page.getByTestId('batch-item-show').first().click();
    await expect(page.getByTestId('batch-item-body')).toContainText('1 回目の内容です。');
    // What was changed is still there to be sent as another one, or not.
    if (kind === 'line') await page.getByTestId('batch-close').click();
    else await page.getByTestId('compose-dock-toggle').click();
    await expect(form.getByTestId(at.body)).toHaveValue('変更した内容です。');
  });
}

test('at 375 pixels a LINE row with several possible conversations needs an explicit choice', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await loginAs(page, 'u-full');
  await page.route('**/api/line/accounts/*/broadcast', async (route) => {
    const response = await route.fetch();
    const data = await response.json() as BroadcastOptionsResponse;
    expect(data.recipients.length).toBeGreaterThanOrEqual(2);
    data.recipients = data.recipients.map((recipient, at) => at < 2 ? { ...recipient, labels: ['同じ連絡先'] } : recipient);
    return route.fulfill({ response, json: data });
  });
  await openTab(page, 'line');
  await page.getByTestId('line-broadcast-open').click();
  const form = page.getByTestId('line-broadcast');
  const sheet = form.getByTestId('line-sheet');
  await sheet.getByText('シートから選ぶ', { exact: true }).click();
  await expect(sheet.getByTestId('sheet-how-url')).toBeChecked();
  await sheet.getByTestId('sheet-how-paste').check();
  const pasted = sheet.getByTestId('sheet-paste');
  await pasted.fill('お名前\t時間帯\n同じ連絡先\t9:00');
  await sheet.getByTestId('sheet-read-pasted').click();
  await expect(sheet.getByTestId('sheet-row')).toBeDisabled();
  await expect(sheet.getByTestId('sheet-merge')).toBeDisabled();
  await expect(sheet.getByTestId('sheet-near')).toHaveCount(2);
  await sheet.getByTestId('sheet-near').first().click();

  // A fresh import can have the same row number and label with entirely different data.
  await pasted.fill('お名前\t時間帯\n同じ連絡先\t10:00');
  await sheet.getByTestId('sheet-read-pasted').click();
  await expect(sheet.getByTestId('sheet-merge')).toBeDisabled();
  await sheet.getByTestId('sheet-everyone').click();
  await expect(sheet.getByTestId('sheet-merge')).toContainText('1 行（2 人）');
  await sheet.getByTestId('sheet-who-open').click();
  await sheet.getByTestId('sheet-who').selectOption({ index: 3 });
  await expect(sheet.getByTestId('sheet-merge')).not.toContainText('2 人');
  await sheet.getByTestId('sheet-merge').click();
  await form.getByTestId('line-send-body').fill('集合は {時間帯} です。');
  await form.getByTestId('broadcast-prepare').click();
  await expect(form.getByTestId('merge-body')).toHaveText('集合は 10:00 です。');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  await page.screenshot({ path: '.tmp/connect-line-preview-375.png' });
  await tickIfAsked(form, 'broadcast-confirm');
  await submitBatch(page, 'line', 'broadcast-send');
});

// 設定 › 外部との連携 and 「連携からの送信待ち」 (2027-01-01): what a program asks for with the key of a connection.
const askedMail = (page: Page, key: string, id: string, changes: Record<string, unknown> = {}) =>
  page.request.post('/v1/connect/mail', { headers: { Authorization: `Bearer ${key}` }, data: { requestId: id, to: `${id}@partner.example`, subject: `${id} の受付`, body: '受け付けました。', ...changes } });

test('a connection is made, its key is shown once, and what the program asks for is corrected, sent and discarded', async ({ page }) => {
  await loginAs(page, 'u-full');
  await page.goto('/#/settings/connect');
  const settings = page.getByTestId('gas-settings');
  await settings.getByTestId('gas-name').fill('合成フォームの受付');
  await settings.getByTestId('gas-account').selectOption('mail:mbx-billing');
  await settings.getByTestId('gas-create-yes').click();
  const shown = settings.getByTestId('gas-key-value');
  await expect(shown).toBeInViewport();
  const key = (await shown.textContent())!;
  await settings.getByTestId('gas-key').getByRole('button', { name: '閉じる' }).click();
  await expect(shown).toHaveCount(0);
  await settings.getByText('GAS に貼り付けるコード（送信を依頼する）', { exact: true }).click();
  await expect(settings.getByTestId('gas-script')).toContainText(`const IYAKUSAI_APP = '${new URL(page.url()).origin}';`);
  for (const id of ['first', 'second', 'third']) expect((await askedMail(page, key, id)).status()).toBe(202);
  expect((await askedMail(page, `${key.slice(0, -4)}AAAA`, 'wrong')).status()).toBe(401);

  await page.goto('/#/all?approval=list');
  const mine = page.getByTestId('gas-queue-connection').filter({ hasText: '合成フォームの受付' });
  await expect(mine.getByTestId('gas-waiting')).toHaveCount(3);
  await mine.getByTestId('gas-show').first().click();
  await mine.getByTestId('gas-to').fill('');
  await mine.getByTestId('gas-send').click();
  await expect(mine.getByTestId('gas-form')).toContainText('宛先を入力してください。');
  await mine.getByTestId('gas-to').fill('corrected@partner.example');
  await mine.getByTestId('gas-send').click();
  await expect(mine.getByTestId('gas-waiting')).toHaveCount(2);

  // What is half written stays, and is not part of 「すべて」.
  await mine.getByTestId('gas-show').first().click();
  await mine.getByTestId('gas-body').fill('書きかけの本文');
  await mine.getByTestId('gas-discard-all').click();
  await expect(mine.getByTestId('gas-ask')).toContainText('書きかけのある 1 件は含みません');
  await mine.getByTestId('gas-ask-yes').click();
  await expect(mine.getByTestId('gas-waiting')).toHaveCount(1);
  await expect(mine.getByTestId('gas-body')).toHaveValue('書きかけの本文');
  await mine.getByTestId('gas-discard').click();
  await mine.getByTestId('gas-discard-yes').click();
  await expect(mine).toHaveCount(0);
  await expect(page.getByTestId('gas-told')).toContainText('破棄しました');
});

test('who gives the rights sees the connection of another, not to whom it writes, and stops it', async ({ page }) => {
  await loginAs(page, 'u-full');
  // The demo has one member with mail who gives the rights: their own connection stands for another's. What the server
  // tells whom is in tests/connect/gas.test.ts.
  await page.route('**/api/connect/integrations', async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as GasSettings;
    await route.fulfill({ response, json: { ...body, connections: body.connections.map((c) => ({ ...c, mine: false, ownerName: '合成 担当', recent: null })) } });
  });
  await page.goto('/#/settings/connect');
  const settings = page.getByTestId('gas-settings');
  const theirs = settings.getByTestId('gas-connection');
  await expect(theirs).toHaveCount(1);
  await expect(settings).toContainText('権限を付与できる人には、ほかの人の連携も表示します。');
  await expect(theirs).toContainText('依頼が届いたとき');
  await expect(theirs).not.toContainText('@');
  await expect(theirs.getByTestId('gas-rotate')).toHaveCount(0);
  await theirs.getByTestId('gas-delete').click();
  await expect(theirs).toContainText('担当は 合成 担当 さんです。');
  await page.screenshot({ path: '.tmp/connect-others-1280.png', fullPage: true });
  await page.setViewportSize({ width: 375, height: 812 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
  await page.screenshot({ path: '.tmp/connect-others-375.png', fullPage: true });
  await theirs.getByTestId('gas-step-yes').click();
  await expect(theirs).toHaveCount(0);
  await expect(settings).toContainText('を削除しました。');
});

// GAS に知らせる (2027-01-01): the web app behind the address is a stand-in of the demo, nothing leaves it.
test('a web app is told of mail once it is made, tried and changed, and its key is shown once', async ({ page }) => {
  await loginAs(page, 'u-full');
  await page.goto('/#/settings/connect');
  const listeners = page.getByTestId('listeners');
  await listeners.getByTestId('listener-create-yes').click();
  await expect(listeners.getByTestId('listener-create')).toContainText('知らせるものを 1 つ以上選んでください。');
  await listeners.getByTestId('listener-name').fill('合成の記録');
  await listeners.getByTestId('listener-url').fill('https://script.google.com/macros/s/AKfycbSYNTHETIC-0001/exec');
  await listeners.getByTestId('listener-event-mail.sent').check();
  await listeners.getByTestId('listener-detail').selectOption('body');
  await expect(listeners.getByTestId('listener-create')).toContainText('だれでも読めるようになります');
  await listeners.getByTestId('listener-create-yes').click();
  const shown = listeners.getByTestId('listener-key-value');
  await expect(shown).toBeInViewport();
  await listeners.getByTestId('listener-key').getByRole('button', { name: '閉じる' }).click();
  await expect(shown).toHaveCount(0);
  const mine = listeners.getByTestId('listener').filter({ hasText: '合成の記録' });
  await mine.getByTestId('listener-test').click();
  await expect(listeners.getByTestId('listener-message')).toHaveText('「合成の記録」に届きました。');
  await mine.getByTestId('listener-change').click();
  await mine.getByTestId('listener-detail').selectOption('headers');
  await mine.getByTestId('listener-edit-yes').click();
  await expect(mine).toContainText('件名と相手だけ');
  await page.setViewportSize({ width: 375, height: 812 });
  await listeners.getByText('GAS に貼り付けるコード（知らせを受け取る）', { exact: true }).click();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
  await page.screenshot({ path: '.tmp/connect-listeners-375.png' });
  await mine.getByTestId('listener-delete').click();
  await mine.getByTestId('listener-step-yes').click();
  await expect(mine).toHaveCount(0);
});

test('at 375 pixels the settings and the list of 外部との連携 fit the screen', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await loginAs(page, 'u-full');
  const fits = async () => expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
  await page.goto('/#/settings/connect');
  await expect(page.getByTestId('gas-connection')).toHaveCount(1);
  await page.getByTestId('gas-rotate').click();
  await page.getByTestId('gas-step-yes').click();
  await expect(page.getByTestId('gas-key-value')).toBeVisible();
  await page.getByText('GAS に貼り付けるコード（送信を依頼する）', { exact: true }).click();
  await fits();
  await page.goto('/#/all?approval=list');
  await expect(page.getByTestId('gas-waiting')).toHaveCount(2);
  await page.getByTestId('gas-show').first().click();
  await page.getByTestId('gas-send-all').click();
  await fits();
});
