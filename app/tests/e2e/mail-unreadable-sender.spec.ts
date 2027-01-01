import type { Page } from '@playwright/test';
import type { ReceiptView } from '../../src/shared/api.js';
import type { MailSendOptions } from '../../src/shared/mailbox.js';
import { draftsFake } from './drafts-fake.js';
import { expect, test } from './fixtures.js';

// Mail whose sender's address could not be read (2027-01-01, src/shared/mailAddress.ts): shown as written and said to be so;
// a reply leaves To empty until the person picks an address of it. Synthetic responses; the server is covered by
// tests/mailbox/store.test.ts and http.test.ts.
const box = { id: 'contact', name: '問い合わせ', address: 'contact@committee.example' };
const WRITTEN = 'office@committee.example <sender@partner.example>';
const BOSS = 'Boss@Shop <boss@partner.example>';

async function mailbox(page: Page, over: Partial<ReceiptView> = {}) {
  const receipt: ReceiptView = {
    receiptId: 'rc_0000000000000001', threadId: 'th_0000000000000001', mailbox: box, mailboxes: [box],
    access: 'read', canEditAssignmentAndLabels: true, canEditStatus: true,
    receivedAt: '2026-10-14T01:00:00Z', subject: '合成メールの問い合わせ',
    from: { name: WRITTEN, address: '' }, to: [{ name: null, address: box.address }], cc: [{ name: BOSS, address: '' }, { name: null, address: 'desk@partner.example' }],
    text: '合成テストの本文です。', hasHtml: false, sanitizedHtml: null, blockedRemoteResources: 0,
    attachments: [], triage: { version: 1, status: 'unhandled', assignee: null, labels: [] }, notes: [], history: [],
    ...over,
  };
  const options: MailSendOptions = {
    enabled: true, from: [{ mailboxId: box.id, name: box.name, address: box.address }], fromName: '合成 医学薬学祭実行委員会', bcc: 'archive@committee.example',
    maxAttachmentBytes: 15 * 1024 * 1024, maxRecipients: 30, senderName: '合成 太郎',
  };
  const drafts = draftsFake({ [box.id]: box.name });
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    const respond = (json: unknown, status = 200) => route.fulfill({ status, json });
    if (path === '/api/session') return respond({
      demoAuthentication: false, authMode: 'discord', user: { id: 'iy-000001', displayName: '合成 太郎', roleLabel: '委員', canManageAccess: false },
      account: { initialLoginId: 'iy-000001', studentId: '21000001', departments: [], signIn: { previousLoginAt: null, failedSince: 0 } },
      degraded: false, passwordPolicy: { minLength: 12, maxLength: 128 }, sessionDays: 14,
    });
    if (path === '/api/mail/status') return respond({ enabled: true, canOpen: true, reauthRequired: false, idleHours: 12, unhandledTotal: 1 });
    if (path === '/api/mail/send/options') return respond(options);
    if (path === '/api/mailboxes') return respond([{ ...box, access: 'read', threadCount: 1, unhandledCount: 1 }]);
    if (path === '/api/tasks/context') return respond({ enabled: false, bound: false, memberships: [] });
    if (path === '/api/rental/me') return respond({ permissions: [] });
    if (path === '/api/line/accounts' || path === '/api/inbox/labels') return respond([]);
    if (path === '/api/inbox') return respond({
      items: [{ source: 'email', threadId: receipt.threadId, mailbox: box, mailboxes: [box], subject: receipt.subject, latestReceivedAt: receipt.receivedAt, receiptCount: 1, matchCount: 1, snippet: receipt.text, senders: [`アドレス不明：${WRITTEN}`], statuses: ['unhandled'], labels: [], assignees: [], canSetStatus: true }],
      total: 1, page: 1, pageSize: 5, counts: { email: 1, line: 0 }, lineEnabled: false,
    });
    if (path === `/api/threads/${receipt.threadId}`) return respond({ threadId: receipt.threadId, mailbox: box, mailboxes: [box], subject: receipt.subject, receipts: [receipt] });
    if (path.startsWith('/api/mail/drafts') && (await drafts.handle(route))) return;
    return respond({ error: 'not_found' }, 404);
  });
  return drafts;
}

for (const [size, viewport] of [['desktop', { width: 1280, height: 860 }], ['mobile', { width: 375, height: 812 }]] as const) {
  test(`shows the sender as written and lets the person pick the address to answer (${size})`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await mailbox(page);
    await page.goto('/#/all?thread=th_0000000000000001');
    const mail = page.locator('[data-receipt-id="rc_0000000000000001"]');
    await expect(mail.getByText(WRITTEN, { exact: true })).toBeVisible();
    await expect(mail.getByTestId('sender-unreadable')).toContainText('差出人のアドレスを読み取れませんでした');
    await expect(mail.locator('.receipt-from')).not.toContainText('<>');
    await expect(mail.locator('.receipt-addresses')).toContainText(`${BOSS}（アドレスを読み取れませんでした）`);
    await page.screenshot({ path: `.tmp/mail-unreadable-${size}.png` });

    await page.getByRole('button', { name: '全員に返信', exact: true }).click();
    const compose = page.getByTestId('compose-dock').getByRole('region', { name: '全員に返信' });
    const to = compose.getByLabel('宛先', { exact: true });
    await expect(to).toHaveValue('');
    await expect(compose.getByTestId('compose-notice')).toContainText('次の表記を確認して、宛先に相手のアドレスを入力してください。');
    const unread = compose.getByTestId('compose-unread');
    await expect(unread).toContainText(`元のメールの差出人の表記${WRITTEN}`);
    await page.screenshot({ path: `.tmp/mail-unreadable-reply-${size}.png` });
    for (const button of await unread.getByRole('button').all()) expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);

    // By keyboard: the address goes in the field, the button says so and keeps the focus; pressed again it does nothing.
    await unread.getByRole('button', { name: 'sender@partner.example を宛先に入力' }).focus();
    await page.keyboard.press('Enter');
    await expect(to).toHaveValue('sender@partner.example');
    const done = unread.getByRole('button', { name: '✓ sender@partner.example は宛先に入力済み' });
    await expect(done).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(to).toHaveValue('sender@partner.example');
    await unread.getByRole('button', { name: 'boss@partner.example を CC に入力' }).click();
    await expect(compose.getByLabel('CC', { exact: true })).toHaveValue('desk@partner.example, boss@partner.example');
    await page.screenshot({ path: `.tmp/mail-unreadable-picked-${size}.png` });
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);

    // Taken out of the field again, it can be put in again.
    await to.fill('');
    await expect(unread.getByRole('button', { name: 'sender@partner.example を宛先に入力' })).toBeEnabled();
  });
}

test('a reply an AI assistant wrote to it asks to check To when it is opened', async ({ page }) => {
  const drafts = await mailbox(page, { replyTo: [{ name: null, address: 'desk@partner.example' }] });
  const draft = (id: string, to: string, subject: string) =>
    drafts.drafts.set(id, {
      id, version: 1, createdAt: '2026-12-04T10:00:00Z', updatedAt: '2026-12-04T10:00:00Z',
      content: { mailboxId: box.id, to, cc: '', bcc: '', replyTo: '', subject, body: '草案です。', replyDue: '', dueSentence: false, note: '', clientToken: 'ai-draft-token-00000000', attachments: [], reply: { receiptId: 'rc_0000000000000001', threadId: 'th_0000000000000001', mode: 'reply' } },
    });
  draft('md_0000000000000001', 'desk@partner.example', '返信先のまま');
  draft('md_0000000000000002', 'sender@partner.example', '宛先を変えた');
  await page.goto('/#/all');
  await page.getByTestId('drafts-open').click();
  for (const [subject, notice] of [
    ['返信先のまま', '元のメールの差出人に、読み取れなかったアドレスがあります。宛先には、そのメールの返信先のアドレスが入っています。相手のアドレスか確認してください。'],
    ['宛先を変えた', '元のメールに、読み取れなかったアドレスがあります。次の表記を見て、宛先が相手のアドレスになっているか確認してください。'],
  ] as const) {
    await page.getByTestId('draft-list').getByText(subject).click();
    const compose = page.getByRole('dialog', { name: subject });
    await expect(compose.getByTestId('compose-notice')).toHaveText(notice);
    await expect(compose.getByTestId('compose-unread')).toContainText(WRITTEN);
    await expect(compose.getByRole('button', { name: '✓ sender@partner.example は宛先に入力済み' })).toHaveCount(subject === '宛先を変えた' ? 1 : 0);
    await compose.getByRole('button', { name: '閉じる（下書きに保存）' }).click();
    await expect(compose).toHaveCount(0);
  }
});

test('marks the sender in the list, before a cut can hide it', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await mailbox(page);
  await page.goto('/#/all');
  await expect(page.locator('.mail-row-from .senders').first()).toHaveText(/^アドレス不明：/);
  await page.screenshot({ path: '.tmp/mail-unreadable-list.png' });
});
