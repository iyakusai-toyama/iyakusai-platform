import type { Page } from '@playwright/test';
import { expect, loginAs, resetSample, tabRow, test } from './fixtures.js';
import { installBotFake, jstTodayForTest, MAIL_BODY, MAIL_SUBJECT, type BotFake, type BotFakeOptions } from './assistant-fake.js';

// The Bot tab against the page-level fake of the Bot browser API (tests/e2e/assistant-fake.ts). The fake
// answers with the contract's shapes; the server routes are covered by tests/api/assistant.test.ts.
// The fake is installed before the sign-in, so the first home and Bot requests reach it.

async function start(page: Page, options: BotFakeOptions = {}): Promise<BotFake> {
  await resetSample(page);
  const fake = await installBotFake(page, options);
  await loginAs(page, 'u-editor-a');
  return fake;
}

test('the Bot tab sits between 受信箱 and 設定 and opens the question screen', async ({ page }) => {
  await start(page);
  await page.goto('/#/home');
  const tabs = page.getByRole('navigation', { name: '機能' });
  await expect.poll(() => tabRow(page)).toEqual(['ホーム', 'タスク', 'カレンダー', 'メール', '公式LINE', '連絡先', '会計', '物品貸出', 'Bot', '事務', '設定']);
  await tabs.getByRole('link', { name: 'Bot', exact: true }).click();
  await expect(page.getByTestId('nav-bot')).toHaveAttribute('aria-current', 'page');
  await expect(page).toHaveURL(/#\/bot\/ask$/);
  await expect(page).toHaveTitle('Bot｜医薬祭 委員会アプリ');
  await expect(page.getByTestId('bot-section-ask')).toHaveAttribute('aria-current', 'page');
});

test('ask: similar earlier questions before sending, progress, the answer as text, and the recent list', async ({ page }) => {
  const fake = await start(page);
  await page.goto('/#/bot/ask');
  await expect(page.getByRole('heading', { name: 'Bot', exact: true })).toBeVisible();
  await page.getByTestId('ask-question').fill('会場の受付');
  await expect(page.getByTestId('ask-similar')).toContainText('会場の受付時間を教えて');
  await page.getByTestId('ask-question').fill('会場の受付は何時から？');
  await page.getByTestId('ask-submit').click();
  await expect(page.getByTestId('job-progress')).toContainText('資料を検索しています…');
  const answer = page.getByTestId('job-result');
  await expect(answer).toContainText('受付は 9:00 から');
  await expect(answer.locator('strong')).toHaveText('受付は 9:00 から');
  await expect(answer.locator('.bot-small')).toHaveText('参照: 会場案内（合成データ）');
  await expect(answer.getByRole('link', { name: '案内ページ' })).toHaveAttribute('href', 'https://example.org/guide');
  // Raw HTML from the Bot is text, never an element.
  await expect(answer.locator('b')).toHaveCount(0);
  await expect(answer).toContainText('<b>これは太字にならない</b>');
  await expect(page.getByText('回答は Discord の #bottest にも投稿されます。')).toBeVisible();
  await expect(page.getByTestId('recent-ask')).toContainText('会場の受付は何時から？');
  // Gemini is offered only when meta lists it for questions (the fake lists it with ask: false).
  await expect(page.locator('#ask-model option')).toHaveText(['自動', 'Claude Sonnet']);
  expect(fake.calls.filter((c) => c.startsWith('GET /jobs/')).length).toBeGreaterThanOrEqual(2);
});

test('mail: recipient and purpose make a draft sent as a /doc job; the subject and the body are shown with copy buttons', async ({ page, context }) => {
  const fake = await start(page);
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.goto('/#/bot/mail');
  await expect(page.getByTestId('bot-section-mail')).toHaveAttribute('aria-current', 'page');
  await expect(page.locator('.bot-sections a')).toHaveText(['質問', '文書', 'メール', '画像', 'リマインド']);
  // Nothing typed: the reason is said beside the field and the field gets the focus.
  await page.getByTestId('mail-submit').click();
  await expect(page.locator('#mail-to-error')).toHaveText('相手を入力してください。');
  await expect(page.getByTestId('mail-to')).toBeFocused();
  await expect(page.getByTestId('mail-to')).toHaveAttribute('aria-invalid', 'true');

  await page.getByLabel('相手', { exact: true }).fill('株式会社サンプル ご担当者様');
  await page.getByTestId('mail-purpose').fill('発電機 3 台の見積依頼');
  await page.getByLabel('差出人（任意）').fill('渉外課 山田');
  await page.getByTestId('mail-details').locator('summary').click();
  await page.getByLabel('相手とのこれまでのやりとり').selectOption({ label: '初めて連絡する' });
  await page.getByTestId('mail-submit').click();
  await expect(page.getByTestId('mail-result')).toBeFocused();
  await expect(page.getByTestId('mail-subject')).toHaveText(MAIL_SUBJECT);
  expect(await page.getByTestId('mail-body').evaluate((el) => el.textContent)).toBe(MAIL_BODY);
  const draft = page.getByTestId('mail-draft');
  await expect(draft).toContainText('要記入: 【担当者名】 【氏名】');
  await expect(draft).not.toContainText('✉️'); // the title line repeats the subject; it is not shown twice
  await expect(page.getByText('作成した草案は Discord の #bottest にも投稿されます。')).toBeVisible();
  await expect(page.getByRole('link', { name: /メール\.txt をダウンロード/ })).toBeVisible();

  // What reached the Bot host: an ordinary /doc job with the labelled request (shared/mailDraft.ts).
  const sent = [...fake.jobs.values()].find((job) => job.input.docType === 'mail')!;
  expect(sent.kind).toBe('doc');
  expect(sent.input).toEqual({
    docType: 'mail',
    content: '【相手】株式会社サンプル ご担当者様\n【差出人】渉外課 山田\n【これまでのやりとり】初めて連絡する\n【要件】\n発電機 3 台の見積依頼',
    format: 'txt',
    useSources: true,
    model: 'auto',
  });

  await page.getByTestId('mail-copy-body').click();
  await expect(page.getByTestId('mail-copied')).toHaveText('本文をコピーしました。メールの本文の欄に貼り付けてください。');
  // The Windows clipboard gives the line breaks back as CRLF.
  expect((await page.evaluate(() => navigator.clipboard.readText())).replace(/\r\n/g, '\n')).toBe(MAIL_BODY);
  await page.getByTestId('mail-copy-subject').click();
  await expect(page.getByTestId('mail-copied')).toHaveText('件名をコピーしました。メールの件名の欄に貼り付けてください。');
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(MAIL_SUBJECT);

  // The inputs stay for another try; the recent list has only mail drafts, as "相手 宛：要件".
  await expect(page.getByTestId('mail-to')).toHaveValue('株式会社サンプル ご担当者様');
  const recent = page.getByTestId('recent-mail');
  await expect(recent.getByTestId('recent-item')).toHaveCount(1);
  await expect(recent).toContainText('株式会社サンプル ご担当者様 宛：発電機 3 台の見積依頼');
  await expect(recent).not.toContainText('会場の受付時間を教えて');

  await page.getByTestId('mail-new').click();
  await expect(page.getByTestId('mail-result')).toHaveCount(0);
  await expect(page.getByTestId('mail-to')).toHaveValue('');
  await expect(page.getByTestId('mail-purpose')).toHaveValue('');
  await expect(page.getByTestId('mail-to')).toBeFocused();
  await expect(page).toHaveURL(/#\/bot\/mail$/);
});

test('mail: the mail being answered is under 詳細; over the limit it is refused there, with 詳細 opened, and is not cut', async ({ page }) => {
  const fake = await start(page);
  await page.goto('/#/bot/mail');
  const details = page.getByTestId('mail-details');
  await expect(details.locator('summary')).toHaveText('詳細（返信先のメール・やりとり・資料・モデル）');
  await expect(page.getByTestId('mail-received')).toBeHidden();
  await page.getByLabel('相手', { exact: true }).fill('学務課 ご担当者様');
  await page.getByTestId('mail-purpose').fill('質問への回答');
  await details.locator('summary').click();
  await expect(page.getByLabel('返信先のメール本文')).toBeVisible();
  await expect(page.locator('#mail-received-hint')).toHaveText('返信するときは、届いたメールの本文を貼り付けます。');
  const long = 'あ'.repeat(30_001);
  await page.getByTestId('mail-received').fill(long);
  await expect(page.locator('#mail-received-count')).toHaveText('30,001／30,000字');
  await expect(page.locator('#mail-received-count')).toHaveClass(/over/);
  // Closed again, the summary still says a mail is pasted.
  await details.locator('summary').click();
  await expect(page.getByTestId('mail-received')).toBeHidden();
  await expect(details.locator('summary')).toContainText('返信先のメールあり');
  await page.getByTestId('mail-submit').click();
  await expect(details).toHaveAttribute('open', '');
  await expect(page.locator('#mail-received-error')).toHaveText('返信先のメール本文は 30,000 文字までです（いま 30,001 文字）。質問や依頼の部分だけを残してください。');
  await expect(page.getByTestId('mail-received')).toBeFocused();
  await expect(page.getByTestId('mail-received')).toHaveValue(long);
  expect(fake.calls.filter((c) => c === 'POST /jobs')).toHaveLength(0);
});

test('mail: the 文書 screen lists a mail draft as "相手 宛：要件"', async ({ page }) => {
  await start(page);
  await page.goto('/#/bot/mail');
  await page.getByLabel('相手', { exact: true }).fill('株式会社サンプル');
  await page.getByTestId('mail-purpose').fill('お礼');
  await page.getByTestId('mail-submit').click();
  await expect(page.getByTestId('mail-subject')).toHaveText(MAIL_SUBJECT);
  await page.getByTestId('bot-section-doc').click();
  await expect(page.getByTestId('recent-doc')).toContainText('株式会社サンプル 宛：お礼');
});

test('reminders: overdue and today are marked in text, add, done, and delete asks once inline', async ({ page }) => {
  const fake = await start(page);
  await page.goto('/#/bot/remind');
  const rows = page.getByTestId('reminder-row');
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toContainText('期限超過');
  await expect(rows.nth(1)).toContainText('今日まで');
  await page.getByRole('button', { name: 'リマインドを追加' }).click();
  await page.getByLabel('内容').fill('ポスターを貼る');
  await page.getByLabel('期限（日付と時刻）').fill(`${jstTodayForTest()}T18:00`);
  await page.getByLabel('通知先').selectOption({ label: '#bot-reminders' });
  await page.getByRole('button', { name: 'リマインドを登録' }).click();
  await expect(page.getByTestId('remind-notice')).toHaveText('リマインドを登録しました。');
  await expect(rows).toHaveCount(3);
  const added = page.getByTestId('reminder-row').filter({ hasText: 'ポスターを貼る' });
  await added.getByRole('button', { name: '完了にする' }).click();
  await expect(page.getByTestId('reminder-row').filter({ hasText: 'ポスターを貼る' })).toHaveCount(0);
  expect(fake.calls.some((c) => /^POST \/reminders\/\d+\/done$/.test(c))).toBe(true);

  const printing = page.getByTestId('reminder-row').filter({ hasText: '資料を印刷する' });
  await printing.getByRole('button', { name: '削除', exact: true }).click();
  const confirm = page.getByRole('group', { name: '削除の確認' });
  await expect(confirm).toContainText('削除すると元に戻せません');
  await confirm.getByRole('button', { name: 'キャンセル' }).click();
  await expect(page.getByTestId('reminder-row')).toHaveCount(2);
  await page.getByTestId('reminder-row').filter({ hasText: '資料を印刷する' }).getByRole('button', { name: '削除', exact: true }).click();
  await page.getByRole('button', { name: '削除する' }).click();
  await expect(page.getByTestId('reminder-row').filter({ hasText: '資料を印刷する' })).toHaveCount(0);
  expect(fake.calls).toContain('POST /reminders/11/delete');
  // The reminder that the owner cannot delete (canDelete is false) has no delete button.
  await expect(page.getByTestId('reminder-row').filter({ hasText: '会場の鍵を受け取る' }).getByRole('button', { name: '削除', exact: true })).toHaveCount(0);
});

test('candidates: approve from the Bot buttons; returning needs a comment', async ({ page }) => {
  const fake = await start(page);
  // The Bot tab's old address (until 2026-12-19) opens タスク › 候補.
  await page.goto('/#/bot/candidates');
  await expect(page.getByTestId('task-section-candidates')).toHaveAttribute('aria-current', 'page');
  await expect(page.getByRole('heading', { name: 'タスク候補', level: 1 })).toBeVisible();
  await page.getByLabel('表示', { exact: true }).selectOption('open');
  const posted = page.getByTestId('candidate').filter({ hasText: '会場の備品を確認する' });
  await expect(posted).toContainText('承認待ち');
  await expect(posted.locator('.chip')).toHaveText(['kaijo']);
  await posted.getByRole('button', { name: '起票する' }).click();
  await expect(page.getByTestId('candidate-notice')).toHaveText('起票しました。');
  await expect(page.getByTestId('candidate').filter({ hasText: '会場の備品を確認する' })).toHaveCount(0);

  const created = page.getByTestId('candidate').filter({ hasText: '看板の掲示を依頼する' });
  await expect(created).toContainText('自動起票');
  await created.getByRole('button', { name: '差し戻す', exact: true }).click();
  await created.locator('.bot-return').getByRole('button', { name: '差し戻す', exact: true }).click();
  await expect(created.getByRole('alert')).toContainText('理由');
  await created.getByLabel(/差し戻しの理由/).fill('日程を確認してください');
  await created.locator('.bot-return').getByRole('button', { name: '差し戻す', exact: true }).click();
  await expect(page.getByTestId('candidate-notice')).toHaveText('差し戻しました。');
  expect(fake.calls).toContain('POST /candidates/4/return');
});

// 完了済みとして閉じる (2026-12-12): a waiting candidate whose work is already finished is closed without making a
// task, and the list of every state says it was closed as finished, not as 不要.
test('candidates: a waiting candidate can be closed as already finished', async ({ page }) => {
  const fake = await start(page);
  await page.goto('/#/tasks/candidates');
  await page.getByLabel('表示', { exact: true }).selectOption('open');
  const posted = page.getByTestId('candidate').filter({ hasText: '会場の備品を確認する' });
  await expect(posted.locator('.bot-actions button')).toHaveText(['起票する', '不要', '完了済みとして閉じる', 'コメントして差し戻す']);
  // The automatic task has no such button: it is closed as a mistake or returned.
  await expect(page.getByTestId('candidate').filter({ hasText: '看板の掲示を依頼する' }).locator('.bot-actions button')).toHaveText(['誤起票として閉じる', '差し戻す']);
  await posted.getByRole('button', { name: '完了済みとして閉じる' }).click();
  await expect(page.getByTestId('candidate-notice')).toHaveText('完了済みとして閉じました。同じ候補は今後出しません。');
  expect(fake.calls).toContain('POST /candidates/3/done');
  await expect(page.getByTestId('candidate').filter({ hasText: '会場の備品を確認する' })).toHaveCount(0);

  await page.getByLabel('表示', { exact: true }).selectOption('recent');
  const closed = page.getByTestId('candidate').filter({ hasText: '会場の備品を確認する' });
  await expect(closed.locator('.bot-tag')).toHaveText('完了済みとして閉じた');
  await expect(closed.locator('.bot-actions button')).toHaveCount(0);
});

// The buttons are the Bot's list of actions. An older Bot does not offer 完了済みとして閉じる, and an action this
// version does not know (a newer Bot) gets no button instead of a wrong word.
test('candidates: only the actions this version knows get a button', async ({ page }) => {
  const fake = await start(page);
  fake.candidates = fake.candidates.map((c) => (c.id === 3 ? { ...c, actions: ['ok', 'ng', 'archive', 'return'] } : c));
  await page.goto('/#/tasks/candidates');
  const posted = page.getByTestId('candidate').filter({ hasText: '会場の備品を確認する' });
  await expect(posted.locator('.bot-actions button')).toHaveText(['起票する', '不要', 'コメントして差し戻す']);
});

// The AI's RACI suggestion (2026-12-19): shown on a waiting candidate with what it is based on, every entry ticked;
// 起票する sends the entries taken off, and 今すぐ抽出する asks the app's server to add the roster when the Bot takes it.
test('candidates: the RACI suggestion goes in with 起票する except what was unticked', async ({ page }) => {
  const fake = await start(page);
  const person = (role: string, n: number, name: string, basis: string[]) => ({ key: `${role}:user:discord-100000000000000000${n}`, kind: 'user', id: `discord-100000000000000000${n}`, name, facts: '会場課｜主担当 1・副担当 0', basis });
  fake.candidates = fake.candidates.map((c) =>
    c.id === 3
      ? { ...c, raci: { responsible: null, accountable: [{ key: 'A:dept:kaijo', kind: 'dept', id: 'kaijo', name: '会場課', facts: null, basis: ['scope'] }], consulted: [person('C', 2, '委員D', ['talk', 'dept'])], informed: [person('I', 3, '編集担当C', ['history', 'unknown-mark'])] } }
      : c,
  );
  fake.screening = { ...fake.screening, acceptsRoster: true };
  await page.goto('/#/tasks/candidates');
  const row = page.getByTestId('candidate').filter({ hasText: '会場の備品を確認する' });
  const raci = row.getByTestId('candidate-raci');
  await expect(raci.getByRole('checkbox')).toHaveCount(3);
  await expect(raci.getByRole('checkbox', { name: /承認（A） 会場課/ })).toBeChecked();
  await expect(raci).toContainText('根拠で発言・所属');
  await expect(raci).toContainText('会場課｜主担当 1・副担当 0');
  // A mark this version has no words for is left out, never shown as code.
  await expect(raci.getByRole('checkbox', { name: /報告（I） 編集担当C/ })).toBeChecked();
  await expect(page.getByText('unknown-mark')).toHaveCount(0);
  await raci.getByRole('checkbox', { name: /相談（C） 委員D/ }).uncheck();
  await row.getByRole('button', { name: '起票する' }).click();
  await expect(page.getByTestId('candidate-notice')).toHaveText('起票しました。');
  expect(fake.bodies['POST /candidates/3/ok']).toEqual({ clientOperationId: expect.any(String), raci: { skip: ['C:user:discord-1000000000000000002'] } });
  await page.getByRole('button', { name: '今すぐ抽出する' }).click();
  await expect.poll(() => fake.bodies['POST /screening/run']).toEqual({ clientOperationId: expect.any(String), withRoster: true });
});

// The facts behind each choice and the others who could take a role (2026-12-27): the others are unticked and folded;
// a task has one 主担当 and one 承認, and a person is in one role, so picking one takes the other off on the screen.
test('candidates: the others of the RACI suggestion replace or join it only when picked', async ({ page }) => {
  const fake = await start(page);
  const person = (role: string, n: number, name: string, details: string[]) => ({ key: `${role}:user:discord-100000000000000000${n}`, kind: 'user', id: `discord-100000000000000000${n}`, name, facts: '会場課｜主担当 1・副担当 0', basis: ['task'], details });
  const dept = (role: string, id: string, name: string) => ({ key: `${role}:dept:${id}`, kind: 'dept', id, name, facts: null, basis: ['scope'], details: ['担当範囲'] });
  fake.candidates = fake.candidates.map((c) =>
    c.id === 3
      ? {
          ...c,
          raci: {
            responsible: person('R', 1, '編集担当A', ['似たタスク #12「机を並べる」の主担当', '所属 会場課']),
            accountable: [person('A', 4, '委員E', ['内務部長'])],
            consulted: [person('C', 2, '委員D', ['根拠で発言（#会場課 12/24 19:20）'])],
            informed: [],
            alternatives: { responsible: [person('R', 2, '委員D', ['担当したタスク 会場課 3'])], accountable: [dept('A', 'kaijo', '会場課')], consulted: [], informed: [dept('I', 'yakuin', '役員会')] },
          },
        }
      : c,
  );
  fake.screening = { ...fake.screening, acceptsRoster: true, acceptsPosts: true };
  await page.goto('/#/tasks/candidates');
  const row = page.getByTestId('candidate').filter({ hasText: '会場の備品を確認する' });
  const raci = row.getByTestId('candidate-raci');
  await expect(raci).toContainText('似たタスク #12「机を並べる」の主担当／所属 会場課｜会場課｜主担当 1・副担当 0');
  const box = (name: RegExp) => raci.getByRole('checkbox', { name });
  await expect(box(/主担当（R） 委員D/)).toHaveCount(0);
  await raci.getByText('ほかの候補（3件）').click();
  await expect(box(/主担当（R） 委員D/)).not.toBeChecked();
  await expect(box(/報告（I） 役員会/)).not.toBeChecked();
  // 委員D becomes the 主担当: the suggested one is off, and 委員D is no longer the one to consult.
  await box(/主担当（R） 委員D/).check();
  await expect(box(/主担当（R） 編集担当A/)).not.toBeChecked();
  await expect(box(/相談（C） 委員D/)).not.toBeChecked();
  await expect(box(/承認（A） 委員E/)).toBeChecked();
  await box(/報告（I） 役員会/).check();
  // On a phone the rows wrap inside the box.
  await page.setViewportSize({ width: 375, height: 800 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await row.getByRole('button', { name: '起票する' }).click();
  await expect(page.getByTestId('candidate-notice')).toHaveText('起票しました。');
  expect(fake.bodies['POST /candidates/3/ok']).toEqual({
    clientOperationId: expect.any(String),
    raci: { skip: ['R:user:discord-1000000000000000001', 'C:user:discord-1000000000000000002'], pick: ['R:user:discord-1000000000000000002', 'I:dept:yakuin'] },
  });
  await page.getByRole('button', { name: '今すぐ抽出する' }).click();
  await expect.poll(() => fake.bodies['POST /screening/run']).toEqual({ clientOperationId: expect.any(String), withRoster: true, withPosts: true });
});

// 副担当 and what a return asked for (2026-12-28): the settled 主担当 is shown without a tick, 副担当 has its own row, a
// name two members share opens the others to choose from, and a return carries the roster when the Bot takes it.
test('candidates: 副担当 and the names of a return are shown, and a return asks for the roster', async ({ page }) => {
  const fake = await start(page);
  const person = (role: string, n: number, name: string) => ({ key: `${role}:user:discord-100000000000000000${n}`, kind: 'user', id: `discord-100000000000000000${n}`, name, facts: '会場課', basis: ['comment'], details: ['差し戻しで指定'] });
  const raciOf = { responsible: null, helpers: [person('H', 1, '編集担当A')], accountable: [], consulted: [], informed: [] };
  const patch = (over: Record<string, unknown>) => {
    fake.candidates = fake.candidates.map((c) => (c.id === 3 ? { ...c, ...over } : c));
  };
  patch({ assigneeName: '委員D', assigneeKnown: true, raci: { ...raciOf, alternatives: { responsible: [], helpers: [], accountable: [{ ...person('A', 3, '編集担当C'), basis: [], details: [] }, person('A', 4, '委員E')], consulted: [], informed: [] }, missed: [{ role: 'A', name: '編集', why: 'many' }, { role: 'I', name: '不明', why: 'none' }] } });
  fake.screening = { ...fake.screening, acceptsRoster: true, acceptsPosts: true, acceptsReturnRoster: true };
  await page.goto('/#/tasks/candidates');
  const row = page.getByTestId('candidate').filter({ hasText: '会場の備品を確認する' });
  const raci = row.getByTestId('candidate-raci');
  await expect(raci.locator('.bot-raci-lead')).toContainText('主担当（R）委員D');
  await expect(raci.getByRole('checkbox', { name: /副担当（R補） 編集担当A/ })).toBeChecked();
  await expect(raci).toContainText('差し戻しで指定｜会場課');
  await expect(raci.getByTestId('candidate-raci-missed').getByRole('listitem')).toHaveText([/承認：「編集」に当てはまる委員が複数います/, /報告：「不明」に当てはまる委員が見つかりませんでした/]);
  await expect(raci.getByRole('checkbox', { name: /承認（A） 委員E/ })).toBeVisible();
  await expect(raci.getByText('主担当も選んでください')).toHaveCount(0);
  await page.setViewportSize({ width: 375, height: 800 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  await row.getByRole('button', { name: 'コメントして差し戻す' }).click();
  await expect(row.getByLabel(/差し戻しの理由/)).toHaveAccessibleDescription(/担当や RACI も直せます/);
  await row.getByLabel(/差し戻しの理由/).fill('副担当は委員Eさんで');
  await row.locator('.bot-return').getByRole('button', { name: '差し戻す', exact: true }).click();
  await expect(page.getByTestId('candidate-notice')).toHaveText('差し戻しました。');
  expect(fake.bodies['POST /candidates/3/return']).toEqual({ clientOperationId: expect.any(String), comment: '副担当は委員Eさんで', withRoster: true, withPosts: true });
});

// A 副担当 goes in without a 主担当 too (2026-12-31): nothing asks for one.
test('candidates: a 副担当 goes in without a 主担当', async ({ page }) => {
  const fake = await start(page);
  const person = (role: string, n: number, name: string) => ({ key: `${role}:user:discord-100000000000000000${n}`, kind: 'user', id: `discord-100000000000000000${n}`, name, facts: null, basis: ['comment'], details: ['差し戻しで指定'] });
  fake.candidates = fake.candidates.map((c) => (c.id === 3 ? { ...c, assigneeName: '知らない人', assigneeKnown: false, raci: { responsible: null, helpers: [person('H', 1, '編集担当A')], accountable: [], consulted: [], informed: [], missed: [{ role: 'R', name: '知らない人', why: 'none' }] } } : c));
  await page.goto('/#/tasks/candidates');
  const row = page.getByTestId('candidate').filter({ hasText: '会場の備品を確認する' });
  await expect(row).toContainText('起票しても主担当は未割当です');
  await expect(row.getByTestId('candidate-raci-missed')).toHaveCount(0);
  const helper = row.getByRole('checkbox', { name: /副担当（R補） 編集担当A/ });
  await expect(helper).toBeChecked();
  await expect(row.getByText('主担当も選んでください')).toHaveCount(0);
  // An older Bot says nothing about the roster: the return is sent as before.
  await row.getByRole('button', { name: 'コメントして差し戻す' }).click();
  await expect(row.getByText('担当や RACI も直せます')).toHaveCount(0);
  await row.getByRole('button', { name: 'キャンセル' }).click();
  await row.getByRole('button', { name: '起票する' }).click();
  await expect.poll(() => fake.bodies['POST /candidates/3/ok']).toEqual({ clientOperationId: expect.any(String), raci: { skip: [] } });
});

// Only the candidates not made into a task yet (2026-12-07): the open list without the automatic tasks.
// The list opens with it (2026-12-19).
test('candidates: 未起票のもの shows only the waiting candidates, and says so when none is left', async ({ page }) => {
  const fake = await start(page);
  await page.goto('/#/tasks/candidates');
  await expect(page.getByLabel('表示', { exact: true })).toHaveValue('unfiled');
  await expect(page.getByTestId('candidate')).toHaveCount(1);
  await page.getByLabel('表示', { exact: true }).selectOption('open');
  await expect(page.getByTestId('candidate')).toHaveCount(2);
  await page.getByLabel('表示', { exact: true }).selectOption('unfiled');
  await expect(page.getByTestId('candidate')).toHaveCount(1);
  await expect(page.getByTestId('candidate')).toContainText('会場の備品を確認する');
  await expect(page.getByTestId('candidate').filter({ hasText: '看板の掲示を依頼する' })).toHaveCount(0);
  expect(fake.calls.filter((c) => c === 'GET /candidates?state=open').length).toBeGreaterThanOrEqual(2);
  expect(fake.calls).not.toContain('GET /candidates?state=unfiled');
  await page.getByTestId('candidate').getByRole('button', { name: '不要' }).click();
  await expect(page.getByTestId('candidate-notice')).toHaveText('不要として閉じました。');
  await expect(page.locator('.bot-candidates .empty')).toContainText('未起票の候補はありません。');
  await page.getByLabel('表示', { exact: true }).selectOption('open');
  await expect(page.getByTestId('candidate').filter({ hasText: '看板の掲示を依頼する' })).toHaveCount(1);
});

// Finding candidates is started by hand (2026-12-07): the button in the head, the last run below it, and the list
// fills in when the Bot host's run is done (looked at again every 10 seconds while it is asked for or running).
test('candidates: 今すぐ抽出する starts a run, waits while it runs, and the new candidate appears', async ({ page }) => {
  const fake = await start(page);
  await page.goto('/#/tasks/candidates');
  const status = page.getByTestId('screening-status');
  await expect(status).toContainText('前回の抽出（12/7 18:00）：新着 12 件から候補 3 件（自動起票 1・承認待ち 1・見送り 1）');
  await expect(status).toContainText('まだ読んでいない新着が 4 件あります。もう一度押すと続きを読みます。');
  const button = page.getByTestId('screening-run');
  await expect(button).toHaveText('今すぐ抽出する');
  await button.click();
  await expect(page.getByTestId('screening-result')).toContainText('タスク候補の抽出を依頼しました。');
  await expect(button).toHaveText('抽出中…');
  await expect(button).toBeDisabled();
  await expect(status).toContainText('から抽出しています');
  expect(fake.calls.filter((c) => c === 'POST /screening/run')).toHaveLength(1);
  // The run ends on the host; the list is looked at again without a click.
  await expect(page.getByTestId('candidate').filter({ hasText: '受付の名札を作る' })).toHaveCount(1, { timeout: 15_000 });
  await expect(button).toHaveText('今すぐ抽出する');
  await expect(button).toBeEnabled();
  await expect(status).toContainText('新着 5 件から候補 1 件（自動起票 0・承認待ち 1・見送り 0）');
  await expect(status).not.toContainText('まだ読んでいない新着');
});

test('candidates: a run already asked for holds the button; a stalled one can be asked again', async ({ page }) => {
  const asked = new Date(Date.now() - 60_000).toISOString();
  await start(page, { screening: { canRun: true, state: 'requested', requestedAt: asked, requestedBy: '編集担当C', lastRun: null, backlog: 0 } });
  await page.goto('/#/tasks/candidates');
  await expect(page.getByTestId('screening-status')).toContainText('編集担当C さんが依頼しました。始まるまでお待ちください。');
  await expect(page.getByTestId('screening-run')).toBeDisabled();

  const late = new Date(Date.now() - 20 * 60_000).toISOString();
  await start(page, { screening: { canRun: true, state: 'stalled', requestedAt: late, requestedBy: '編集担当C', lastRun: null, backlog: 0 } });
  await page.goto('/#/tasks/candidates');
  await expect(page.getByTestId('screening-status')).toContainText('15 分たっても抽出が始まっていません');
  await expect(page.getByTestId('screening-status')).toContainText('まだ抽出したことはありません。');
  await expect(page.getByTestId('screening-run')).toBeEnabled();
});

test('candidates: no run button from an older Bot; a Bot that cannot start a run says so', async ({ page }) => {
  await start(page, { screening: null });
  await page.goto('/#/tasks/candidates');
  await expect(page.getByTestId('candidate').first()).toBeVisible();
  await expect(page.getByTestId('screening-run')).toHaveCount(0);
  await expect(page.getByTestId('screening-status')).toHaveCount(0);

  await start(page, { screening: { canRun: false, state: 'idle', requestedAt: null, requestedBy: null, lastRun: { startedAt: '2026-12-07T09:00:05+00:00', finishedAt: '2026-12-07T09:00:06+00:00', status: 'error', messages: 3, candidates: 0, auto: 0, review: 0 }, backlog: 0 } });
  await page.goto('/#/tasks/candidates');
  await expect(page.getByTestId('screening-run')).toHaveCount(0);
  await expect(page.getByTestId('screening-status')).toContainText('抽出を手で始める機能は、いまこの Bot では使えません。');
  await expect(page.getByTestId('screening-status')).toContainText('前回の抽出（12/7 18:00）は失敗しました。');
});

test('image: the picture is shown with a download; the AI usage is said', async ({ page }) => {
  await start(page);
  await page.goto('/#/bot/image');
  await expect(page.getByText('画像を作成すると、Bot が使う AI の利用量を消費します。')).toBeVisible();
  await page.getByLabel('どんな画像か').fill('医薬祭の看板の下絵');
  await page.getByLabel('縦横比').selectOption('16:9');
  await page.getByTestId('image-submit').click();
  const picture = page.locator('.bot-image img');
  await expect(picture).toBeVisible();
  await expect.poll(() => picture.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBeGreaterThan(0);
  await expect(page.getByRole('link', { name: /image\.png をダウンロード/ })).toHaveAttribute('download', 'image.png');
});

test('image: while the picture feature is postponed (off) its tab is absent and its address shows the questions', async ({ page }) => {
  await start(page, { features: { image: false } });
  await page.goto('/#/bot/image');
  await expect(page.getByTestId('bot-section-image')).toHaveCount(0);
  await expect(page.getByTestId('bot-section-ask')).toHaveAttribute('aria-current', 'page');
  await expect(page.getByTestId('ask-question')).toBeVisible();
  await expect(page.getByTestId('image-submit')).toHaveCount(0);
});

test('a Bot host that does not answer keeps the waiting jobs visible and says so', async ({ page }) => {
  const fake = await start(page, { alive: false });
  await page.goto('/#/bot/ask');
  await expect(page.getByTestId('bot-not-alive')).toContainText('Bot が応答していません');
  await page.getByTestId('ask-question').fill('受付の時間を確認したい');
  await page.getByTestId('ask-submit').click();
  await expect(page.getByTestId('bot-waiting').getByTestId('waiting-job')).toContainText('受付の時間を確認したい');
  expect(fake.calls).toContain('GET /jobs?mine=1&limit=20');
});

test('every waiting request is listed, however many there are, the next one to be handled included', async ({ page }) => {
  const fake = await start(page, { alive: false });
  for (let n = 1; n <= 45; n += 1) {
    const id = `j_w${String(n).padStart(19, '0')}`;
    fake.jobs.set(id, {
      id, kind: 'ask', state: 'queued', polls: 0, input: { question: `待っている質問 ${n} 番` }, actor: { id: 'discord-1000000000000000001', name: '合成 編集者' },
      createdAt: '2026-12-31T09:00:00+00:00', result: null, progress: null, discordUrl: null, error: null, startedAt: null, finishedAt: null, op: null,
    });
  }
  await page.goto('/#/bot/ask');
  const waiting = page.getByTestId('bot-waiting').getByTestId('waiting-job');
  await expect(waiting).toHaveCount(45);
  await expect(waiting.first()).toContainText('待っている質問 45 番');
  await expect(waiting.last()).toContainText('待っている質問 1 番');
});

test('home: one request for the Bot card, its counts, and the link into the Bot tab', async ({ page }) => {
  const fake = await start(page);
  await page.goto('/#/home');
  await expect(page.getByTestId('bot-pending')).toHaveText('2件');
  await expect(page.getByTestId('bot-overdue')).toHaveText('1件');
  await expect(page.getByTestId('bot-today')).toHaveText('1件');
  expect(fake.calls.filter((c) => c === 'GET /summary')).toHaveLength(1);
  await page.getByTestId('home-bot').getByRole('button', { name: 'Bot を開く' }).click();
  await expect(page).toHaveURL(/#\/bot\/ask$/);
});

// タスク候補 is a screen of the tasks tab (2026-12-19): the home's count opens it, the switch shows the same count and
// goes back to the tasks, and the Bot tab no longer lists it.
test('home: the waiting candidates open タスク › 候補, whose switch counts them and leads back to the tasks', async ({ page }) => {
  await start(page);
  await page.goto('/#/home');
  await page.getByTestId('home-bot').getByRole('button', { name: /承認待ちのタスク候補/ }).click();
  await expect(page).toHaveURL(/#\/tasks\/candidates$/);
  await expect(page.getByTestId('task-section-candidates')).toHaveAttribute('aria-current', 'page');
  await expect(page.getByTestId('task-section-candidates-count')).toHaveText('2');
  await expect(page.getByTestId('candidate').first()).toBeVisible();
  await page.getByTestId('task-section-tasks').click();
  await expect(page).toHaveURL(/#\/tasks$/);
  await expect(page.getByTestId('task-section-tasks')).toHaveAttribute('aria-current', 'page');
  await page.getByTestId('task-section-candidates').click();
  await expect(page).toHaveURL(/#\/tasks\/candidates$/);
  await page.goto('/#/bot/ask');
  await expect(page.getByTestId('bot-section-candidates')).toHaveCount(0);
});

test('home: the Bot card is hidden while the feature is off', async ({ page }) => {
  await start(page, { failAll: { status: 404, body: { error: 'ASSISTANT_DISABLED', message: 'Bot 機能はこのサーバーでは有効になっていません。' } } });
  await page.goto('/#/home');
  await expect(page.getByRole('heading', { name: 'ホーム', exact: true })).toBeVisible();
  await expect(page.getByTestId('home-bot')).toHaveCount(0);
});

test('home: a failure is shown with retry and never as a zero', async ({ page }) => {
  await start(page, { failAll: { status: 503, body: { error: 'ASSISTANT_UNAVAILABLE', message: 'Bot に接続できません。しばらくしてから再試行してください。' } } });
  await page.goto('/#/home');
  const card = page.getByTestId('home-bot');
  await expect(card.getByRole('alert')).toContainText('Bot の状況を読み込めませんでした');
  await expect(card.getByRole('button', { name: '再試行' })).toBeVisible();
  await expect(page.getByTestId('bot-pending')).toHaveCount(0);
});

test('phone widths: no horizontal scroll on the Bot screens and the module tabs, and 44px touch targets', async ({ page }) => {
  await start(page);
  for (const width of [375, 320]) {
    await page.setViewportSize({ width, height: 740 });
    for (const section of ['ask', 'doc', 'mail', 'image', 'remind'] as const) {
      await page.goto(`/#/bot/${section}`);
      await expect(page.getByTestId('bot')).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `${section} at ${width}px`).toBe(true);
      const sections = await page.locator('.bot-sections a').evaluateAll((els) => els.map((el) => el.getBoundingClientRect().height));
      for (const height of sections) expect(height).toBeGreaterThanOrEqual(44);
    }
    // タスク › 候補 (in the tasks tab since 2026-12-19): the same checks, and the switch's links are 44px high.
    await page.goto('/#/tasks/candidates');
    await expect(page.getByTestId('task-candidates')).toBeVisible();
    await expect(page.getByTestId('candidate').first()).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `candidates at ${width}px`).toBe(true);
    const switches = await page.locator('.task-sections a').evaluateAll((els) => els.map((el) => el.getBoundingClientRect().height));
    expect(switches).toHaveLength(2);
    for (const height of switches) expect(height).toBeGreaterThanOrEqual(44);
    await page.goto('/#/home');
    await expect(page.getByTestId('home-bot')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `home at ${width}px`).toBe(true);
    const tabs = await page.locator('.global-nav > ul > li > a').evaluateAll((els) => els.map((el) => el.getBoundingClientRect().height));
    // On a phone the row of tabs scrolls sideways, the page does not (2026-12-05).
    expect(tabs).toHaveLength(11);
    for (const height of tabs) expect(height).toBeGreaterThanOrEqual(44);
  }
});

// The AI line (2026-11-21): the model and the OpenCode Go allowance the Bot read, under the sections.
function goStatus(percents: [number, number, number], fetchedAt: string) {
  const resets = ['2099-01-01T03:49:00Z', '2099-01-03T00:00:00Z', '2099-01-20T13:00:00Z'];
  return {
    provider: 'opencode_go',
    model: 'gemini-4-argon',
    modelLabel: 'Gemini 4 Argon',
    ok: true,
    stale: false,
    error: null,
    fetchedAt,
    windows: (['rolling', 'weekly', 'monthly'] as const).map((key, i) => ({ key, label: ['5時間', '週', '月'][i], percent: percents[i], status: 'ok', resetsAt: resets[i] })),
  };
}

test('the AI line: model, three windows, and a plain warning near a limit; nothing from an older Bot', async ({ page }) => {
  await start(page, { ai: goStatus([14, 85, 2], new Date().toISOString()) });
  await page.goto('/#/bot/ask');
  const line = page.getByTestId('bot-ai-status');
  await expect(line).toContainText('Gemini 4 Argon');
  await expect(line).toContainText('OpenCode Go');
  await expect(page.getByTestId('bot-ai-window-rolling')).toContainText('14%');
  await expect(page.getByTestId('bot-ai-window-weekly')).toContainText('85%');
  await expect(line).toHaveAttribute('data-level', 'warn');
  await expect(page.getByTestId('bot-ai-note')).toHaveText(/週の枠が残り少なくなっています/);
  // The questions stay the first thing on the screen.
  await expect(page.getByTestId('bot-section-ask')).toBeVisible();

  const older = await page.context().newPage();
  await start(older);
  await older.goto('/#/bot/ask');
  await expect(older.getByTestId('bot-section-ask')).toBeVisible();
  await expect(older.getByTestId('bot-ai-status')).toHaveCount(0);
  await older.close();
});

test('the AI line says the AI is stopped when a window is used up, and fits a phone', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 800 });
  await start(page, { ai: goStatus([100, 60, 30], new Date().toISOString()) });
  await page.goto('/#/bot/ask');
  await expect(page.getByTestId('bot-ai-status')).toHaveAttribute('data-level', 'stopped');
  await expect(page.getByRole('alert')).toContainText('5時間の枠を使い切ったため、AI は止まっています');
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
});

// Switching the model (2026-11-21): officers only, in place, with an undo.
const CHOICES = [
  { model: 'claude-haiku-5-5', label: 'Claude Haiku 5.5' },
  { model: 'gemini-4-argon', label: 'Gemini 4 Argon' },
  { model: 'glm-5.3', label: 'GLM-5.3' },
  { model: 'gpt-5.6-luna', label: 'GPT-5.6 Luna' },
];

test('the AI model: an officer switches in place, sees who switched, and can undo', async ({ page }) => {
  const fake = await start(page, { isAdmin: true, ai: { ...goStatus([14, 35, 17], new Date().toISOString()), choices: CHOICES, lastChange: null } });
  await page.goto('/#/bot/ask');
  const line = page.getByTestId('bot-ai-status');
  await expect(line).toContainText('Gemini 4 Argon');
  await page.getByTestId('bot-ai-switch-open').click();
  const picker = page.getByTestId('bot-ai-picker');
  await expect(picker.getByRole('radio')).toHaveCount(4);
  await expect(picker.getByRole('radio', { name: /Gemini 4 Argon/ })).toBeChecked();
  await expect(picker).toContainText('いま');
  await expect(picker).toContainText('議事録の要約');
  await expect(page.getByTestId('bot-ai-switch-submit')).toBeDisabled();   // the current one is not a switch
  await picker.getByRole('radio', { name: 'Claude Haiku 5.5' }).check();
  await page.getByTestId('bot-ai-switch-submit').click();
  await expect(page.getByTestId('bot-ai-switch-result')).toContainText('既定を Claude Haiku 5.5 に切り替えました');
  await expect(line.locator('.bot-ai-model')).toContainText('Claude Haiku 5.5');
  await expect(page.getByTestId('bot-ai-changed')).toContainText('委員長が切り替え（前は Gemini 4 Argon）');
  await expect(picker).toHaveCount(0);
  await page.getByTestId('bot-ai-switch-undo').click();
  await expect(line.locator('.bot-ai-model')).toContainText('Gemini 4 Argon');
  expect(fake.calls.filter((c) => c === 'POST /ai-model')).toHaveLength(2);
  // The questions stay the first thing on the screen.
  await expect(page.getByTestId('bot-section-ask')).toBeVisible();
});

test('the AI model: members who are not officers see the last switch but no way to switch', async ({ page }) => {
  await start(page, {
    ai: { ...goStatus([14, 35, 17], new Date().toISOString()), choices: CHOICES, lastChange: { model: 'gemini-4-argon', previous: 'claude-haiku-5-5', at: new Date().toISOString(), byName: '委員長' } },
  });
  await page.goto('/#/bot/ask');
  await expect(page.getByTestId('bot-ai-changed')).toContainText('委員長が切り替え（前は Claude Haiku 5.5）');
  await expect(page.getByTestId('bot-ai-switch-open')).toHaveCount(0);
});

test('the AI model: a refusal is said beside the list, which stays open; it fits a phone', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 800 });
  await start(page, {
    isAdmin: true,
    ai: { ...goStatus([14, 35, 17], new Date().toISOString()), choices: CHOICES, lastChange: null },
    aiModelAnswer: { status: 409, body: { error: 'BUSY', message: 'ほかの切り替えを処理しています。少し待ってから、もう一度押してください。' } },
  });
  await page.goto('/#/bot/ask');
  await page.getByTestId('bot-ai-switch-open').click();
  await page.getByTestId('bot-ai-picker').getByRole('radio', { name: 'GLM-5.3' }).check();
  await page.getByTestId('bot-ai-switch-submit').click();
  await expect(page.getByTestId('bot-ai-picker').getByRole('alert')).toContainText('ほかの切り替えを処理しています');
  await expect(page.getByTestId('bot-ai-status').locator('.bot-ai-model')).toContainText('Gemini 4 Argon');
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
  for (const radio of await page.getByTestId('bot-ai-picker').locator('label.bot-ai-choice').all()) {
    expect((await radio.boundingBox())!.height).toBeGreaterThanOrEqual(24);
  }
});
