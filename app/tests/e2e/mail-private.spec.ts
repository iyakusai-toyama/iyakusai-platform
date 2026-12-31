import { mkdirSync } from 'node:fs';
import type { Page } from '@playwright/test';
import type { ReceiptView } from '../../src/shared/api.js';
import type { MailApprovalApproveRequest, MailApprovalDetail, MailApprovalSubmitRequest, MailSendOptions, MailSendRequest, MailSentItem } from '../../src/shared/mailbox.js';
import { draftsFake } from './drafts-fake.js';
import { expect, test } from './fixtures.js';

// 個人情報送信モード (2026-12-31, docs/mail-private.md) on the production UI with synthetic responses: the switch and what it
// turns off, the draft that goes, the record in 送信箱 and in the thread, and the approval. The server is covered by
// tests/mailbox/private-send.test.ts.
const box = { id: 'contact', name: '問い合わせ', address: 'contact@committee.example' };
const ME = '合成 太郎';
const CHAIR = '合成 委員長';
const LICENSE = { name: 'license-front.jpg', mimeType: 'image/jpeg', buffer: Buffer.from('synthetic') };

const receipt: ReceiptView = {
  receiptId: 'rc_0000000000000001', threadId: 'th_0000000000000001', mailbox: box, mailboxes: [box],
  access: 'read', canEditAssignmentAndLabels: true, canEditStatus: true,
  receivedAt: '2026-12-30T01:00:00Z', subject: '車両のご予約について',
  from: { name: 'レンタカー会社 予約係', address: 'reserve@rentacar.example' }, to: [{ name: null, address: box.address }], cc: [],
  text: '運転される方の免許証の写しをお送りください。', hasHtml: false, sanitizedHtml: null, blockedRemoteResources: 0,
  attachments: [], triage: { version: 1, status: 'unhandled', assignee: null, labels: [] }, notes: [], history: [],
};

const record = (changes: Partial<MailSentItem> = {}): MailSentItem => ({
  id: 'og_0000000000000001', state: 'sent', at: '2026-12-31T02:00:00Z', mailbox: { id: box.id, name: box.name }, via: 'app', senderName: ME,
  threadId: null, subject: '免許証の写しの送付', to: ['reserve@rentacar.example'], recipients: 3, attachments: 2, replyTo: { threadId: receipt.threadId, subject: receipt.subject }, reason: null,
  privateSend: { to: ['reserve@rentacar.example'], cc: ['branch@rentacar.example'], bcc: ['driver@member.example'], memo: '前日搬入の車の予約。運転する委員 2 名分' },
  ...changes,
});

function readForm(body: Buffer): { message: MailApprovalSubmitRequest & MailSendRequest; files: number } {
  const text = body.toString('utf8');
  return { message: JSON.parse(/name="message"\r\n\r\n([\s\S]*?)\r\n--/.exec(text)![1]!) as MailApprovalSubmitRequest & MailSendRequest, files: [...text.matchAll(/name="attachments"; filename=/g)].length };
}

function request(message: MailApprovalSubmitRequest, changes: Partial<MailApprovalDetail>): MailApprovalDetail {
  return {
    id: 'ar_0000000000000001', state: 'pending', version: 1, mailbox: box, subject: message.subject, to: message.to, authorName: ME, mine: true, canReview: false,
    createdAt: '2026-12-31T01:00:00Z', updatedAt: '2026-12-31T01:00:00Z', decidedByName: null, decidedAt: null, privateSend: true,
    message: { to: message.to, cc: message.cc, bcc: message.bcc, subject: message.subject, body: message.body, replyTo: null, replyDue: null, replyToReceiptId: null, markThreadDone: false, sendAt: null, privateSend: message.privateSend ?? null },
    submitted: null, changedFields: [], note: message.note, returnComment: null, attachments: [{ idx: 0, filename: LICENSE.name, contentType: 'image/jpeg', size: 2048 }], replyThread: null, sentThreadId: null, canSetDue: false,
    history: [{ at: '2026-12-31T01:00:00Z', actorName: ME, action: 'submitted', detail: null }],
    ...changes,
  };
}

async function mailbox(page: Page, o: { mode?: boolean; approvalFrom?: boolean; reviewer?: boolean; requests?: MailApprovalDetail[]; sent?: MailSentItem[] } = {}) {
  const options: MailSendOptions = {
    enabled: true, from: [{ mailboxId: box.id, name: box.name, address: box.address }], approvalMailboxIds: o.approvalFrom ? [box.id] : [], dueMailboxIds: [box.id],
    fromName: '合成 医学薬学祭実行委員会', bcc: 'archive@committee.example', maxAttachmentBytes: 15 * 1024 * 1024, maxRecipients: 30, senderName: ME,
    ...(o.mode === false ? {} : { privateSend: { committeeDomains: ['committee.example'] } }),
  };
  const drafts = draftsFake({ [box.id]: box.name });
  const seen = { sent: [] as { message: MailSendRequest; files: number }[], approvals: [] as MailApprovalApproveRequest[], refuseDelete: 0 };
  const requests = o.requests ?? [];
  const sentItems = o.sent ?? [];
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    const method = route.request().method();
    const respond = (json: unknown, status = 200) => route.fulfill({ status, json });
    if (path === '/api/session') return respond({
      demoAuthentication: false, authMode: 'discord', user: { id: 'iy-000001', displayName: o.reviewer ? CHAIR : ME, roleLabel: '委員', canManageAccess: false },
      account: { initialLoginId: 'iy-000001', studentId: '21000001', departments: [], signIn: { previousLoginAt: null, failedSince: 0 } },
      degraded: false, passwordPolicy: { minLength: 12, maxLength: 128 }, sessionDays: 14,
    });
    if (path === '/api/mail/status') return respond({ enabled: true, canOpen: true, reauthRequired: false, idleHours: 12, unhandledTotal: 1, sentBox: true, approvals: { toReview: o.reviewer ? requests.length : 0, returned: 0 } });
    if (path === '/api/mail/send/options') return respond(options);
    if (path === '/api/mailboxes') return respond([{ ...box, access: 'read', threadCount: 1, unhandledCount: 1 }]);
    if (path === '/api/tasks/context') return respond({ enabled: false, bound: false, memberships: [] });
    if (path === '/api/rental/me') return respond({ permissions: [] });
    if (path === '/api/line/accounts' || path === '/api/inbox/labels') return respond([]);
    if (path === '/api/inbox') {
      return respond({
        items: [{ source: 'email', threadId: receipt.threadId, mailbox: box, mailboxes: [box], subject: receipt.subject, latestReceivedAt: receipt.receivedAt, receiptCount: 1, matchCount: 1, snippet: receipt.text, senders: [receipt.from.name], statuses: ['unhandled'], labels: [], assignees: [], canSetStatus: true }],
        total: 1, page: 1, pageSize: 20, counts: { email: 1, line: 0 }, lineEnabled: false,
      });
    }
    if (path === `/api/threads/${receipt.threadId}`) return respond({ threadId: receipt.threadId, mailbox: box, mailboxes: [box], subject: receipt.subject, receipts: [receipt], ...(sentItems.length > 0 ? { privateReplies: sentItems } : {}) });
    if (path === '/api/mail/sent') return respond({ items: sentItems, total: sentItems.length, page: 1, pageSize: 20 });
    if (path === '/api/mail/send' && method === 'POST') {
      const form = readForm(route.request().postDataBuffer()!);
      seen.sent.push(form);
      const m = form.message;
      if (!m.privateSend) return respond({ status: 'sent', receiptId: 'rc_0000000000000009', threadId: 'th_0000000000000009', threadDone: false });
      sentItems.unshift(record({ subject: m.subject, to: m.to, recipients: m.to.length, attachments: form.files, replyTo: null, privateSend: { to: m.to, cc: m.cc, bcc: m.bcc, memo: m.privateSend.memo } }));
      return respond({ status: 'sent', receiptId: null, threadId: null, threadDone: false, replyWait: 'none', privateSend: true });
    }
    if (path === '/api/mail/approvals' && method === 'GET') {
      const open = (r: MailApprovalDetail) => r.state === 'pending';
      return respond({ reviewer: !!o.reviewer, review: requests.filter((r) => r.canReview && open(r)), mine: requests.filter((r) => r.mine && open(r)), scheduled: [], done: requests.filter((r) => !open(r)) });
    }
    if (path === '/api/mail/approvals' && method === 'POST') {
      const form = readForm(route.request().postDataBuffer()!);
      const made = request(form.message, {});
      requests.push(made);
      return respond(made, 201);
    }
    const one = /^\/api\/mail\/approvals\/(ar_[0-9a-f]{16})(?:\/(approve))?$/.exec(path);
    const r = one ? requests.find((x) => x.id === one[1]) : undefined;
    if (r && method === 'GET') return respond(r);
    if (r && one?.[2] === 'approve') {
      seen.approvals.push(route.request().postDataJSON() as MailApprovalApproveRequest);
      Object.assign(r, { state: 'sent', version: 2, canReview: false, decidedByName: CHAIR, decidedAt: '2026-12-31T02:00:00Z', attachments: [], message: { ...r.message, body: '' } });
      return respond(r);
    }
    if (path.startsWith('/api/mail/drafts')) {
      if (method === 'DELETE' && seen.refuseDelete > 0) {
        seen.refuseDelete -= 1;
        return respond({ error: 'internal', message: 'サーバーでエラーが発生しました。' }, 500);
      }
      if (await drafts.handle(route)) return;
    }
    return respond({ error: 'not_found' }, 404);
  });
  return { seen, drafts, requests, sentItems };
}

const noSidewaysScroll = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
const SHOTS = '.tmp/mail-private';
test.beforeAll(() => mkdirSync(SHOTS, { recursive: true }));

test('a mail in 個人情報送信モード: its draft goes, what would keep it is not offered, and 送信箱 has the record', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const { seen, drafts } = await mailbox(page);
  await page.goto('/#/all');
  await page.getByRole('button', { name: 'メールを送信' }).click();
  const dock = page.getByTestId('compose-dock');
  await expect(dock.getByTestId('compose-reply-due')).toBeVisible();
  await expect(dock.getByTestId('compose-send-at')).toBeVisible();
  await page.screenshot({ path: `${SHOTS}/off-1440.png` });

  // Written as any mail first: a draft is saved.
  await dock.getByLabel('宛先', { exact: true }).fill('レンタカー会社 予約係 <reserve@rentacar.example>');
  await dock.getByLabel('件名').fill('免許証の写しの送付');
  await expect(dock.getByTestId('compose-dock-state')).toHaveText(/^下書き保存/);
  expect(drafts.drafts.size).toBe(1);

  // On: the draft goes at once, and nothing written afterwards is saved.
  await dock.getByLabel('個人情報送信モード').check();
  await expect(dock.getByTestId('compose-dock-state')).toHaveText('下書きは保存されません');
  await expect.poll(() => drafts.drafts.size).toBe(0);
  const calls = [...drafts.calls];
  expect(calls.at(-1)).toBe('DELETE md_0000000000000001');
  const facts = dock.getByTestId('compose-private-facts');
  await expect(facts).toBeHidden();
  const details = dock.getByText('保存される内容と注意');
  await details.click();
  await expect(facts).toBeVisible();
  await expect(facts).toContainText('用件のメモを委員が閲覧できます');
  await details.click();
  await expect(dock.getByTestId('compose-reply-due')).toHaveCount(0);
  await expect(dock.getByTestId('compose-send-at')).toHaveCount(0);
  await expect(dock.getByTestId('compose-private-subject')).toHaveText('件名は記録に残り、委員全員に見えます。');
  await dock.getByLabel('用件のメモ（任意）').fill('前日搬入の車の予約。運転する委員 1 名分');
  await dock.getByLabel('本文', { exact: true }).fill('レンタカー会社 予約係 様\n\n免許証の写しを添付でお送りします。\n\n合成 医学薬学祭実行委員会\n合成 太郎');
  await dock.getByTestId('compose-files').setInputFiles(LICENSE);
  await page.screenshot({ path: `${SHOTS}/on-1440.png` });
  await page.waitForTimeout(2000);
  expect(drafts.calls).toEqual(calls);

  await dock.getByRole('button', { name: '送信内容を確認' }).click();
  const preview = dock.getByTestId('compose-preview');
  await expect(preview.getByTestId('preview-private')).toContainText('個人情報送信モードで送信します。');
  await expect(preview).not.toContainText('archive@committee.example');
  await expect(preview.getByTestId('preview-private-memo')).toHaveText('前日搬入の車の予約。運転する委員 1 名分');
  await expect(preview).toContainText('license-front.jpg');
  await page.screenshot({ path: `${SHOTS}/preview-1440.png` });
  await expect(preview.getByText('この宛先と内容で、個人情報送信モードで委員会のアドレスから送信します')).toBeVisible();
  await preview.getByRole('button', { name: '送信する' }).click();
  await expect(dock).toHaveCount(0);
  expect(seen.sent).toHaveLength(1);
  expect(seen.sent[0]).toMatchObject({ files: 1, message: { subject: '免許証の写しの送付', replyDue: null, privateSend: { memo: '前日搬入の車の予約。運転する委員 1 名分' } } });
  expect(seen.sent[0]!.message).not.toHaveProperty('sendAt');

  const notice = page.getByTestId('dock-notice');
  await expect(notice).toContainText('本文と添付は残していません。');
  await notice.getByRole('button', { name: '送信箱を開く' }).click();
  await expect(page).toHaveURL(/sent=1$/);
  const row = page.getByTestId('sent-private');
  await expect(row).toContainText('免許証の写しの送付');
  await expect(row).toContainText('個人情報送信');
  await expect(row).toContainText('添付 1');
  await expect(row).toContainText('用件: 前日搬入の車の予約。運転する委員 1 名分');
  await expect(row.getByRole('button')).toHaveCount(0);
  await page.screenshot({ path: `${SHOTS}/sent-1440.png` });
});

test('off again, the mail is saved as before; a mail to the committee itself is pointed out', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const { seen, drafts } = await mailbox(page);
  await page.goto('/#/all');
  await page.getByRole('button', { name: 'メールを送信' }).click();
  const dock = page.getByTestId('compose-dock');
  await dock.getByLabel('個人情報送信モード').check();
  await dock.getByLabel('用件のメモ（任意）').fill('あとで消えないメモ');
  await dock.getByLabel('宛先', { exact: true }).fill('sponsorship@committee.example');
  await dock.getByLabel('件名').fill('合成の件名');
  await dock.getByRole('button', { name: '送信内容を確認' }).click();
  await expect(dock.getByTestId('compose-screen')).toContainText('sponsorship@committee.example は委員会のアドレスです。');
  await dock.getByRole('button', { name: '編集に戻る' }).click();
  expect(drafts.calls).toEqual([]);

  await dock.getByLabel('個人情報送信モード').uncheck();
  await expect(dock.getByTestId('compose-dock-state')).toHaveText(/^下書き保存/);
  expect(drafts.calls).toEqual(['POST']);
  // The memo is not part of a draft; the form keeps it for the mode turned on again.
  expect(JSON.stringify([...drafts.drafts.values()])).not.toContain('あとで消えないメモ');
  await expect(dock.getByTestId('compose-send-at')).toBeVisible();

  // The draft cannot be deleted: said so, with a way to try again.
  seen.refuseDelete = 1;
  await dock.getByLabel('個人情報送信モード').check();
  await expect(dock.getByLabel('用件のメモ（任意）')).toHaveValue('あとで消えないメモ');
  const left = dock.getByTestId('compose-dock-private-left');
  await expect(left).toContainText('先に保存した下書きを削除できませんでした。');
  expect(drafts.drafts.size).toBe(1);
  await left.getByRole('button', { name: 'もう一度削除する' }).click();
  await expect(left).toHaveCount(0);
  await expect.poll(() => drafts.drafts.size).toBe(0);

  // 破棄 needs no question; 元に戻す opens it in the mode again, still unsaved.
  await dock.getByRole('button', { name: '破棄' }).click();
  await page.getByTestId('dock-notice').getByRole('button', { name: '元に戻す' }).click();
  await expect(dock.getByLabel('個人情報送信モード')).toBeChecked();
  await expect(dock.getByLabel('用件のメモ（任意）')).toHaveValue('あとで消えないメモ');
  await expect(dock.getByLabel('件名')).toHaveValue('合成の件名');
  await page.waitForTimeout(2000);
  expect(drafts.drafts.size).toBe(0);
});

test('closing a mail in the mode asks first, for it is not saved', async ({ page, dialogs }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const { drafts } = await mailbox(page);
  await page.goto('/#/all');
  await page.getByRole('button', { name: 'メールを送信' }).click();
  const dock = page.getByTestId('compose-dock');
  // Only turned on: nothing to lose, no question.
  await dock.getByLabel('個人情報送信モード').check();
  await dock.getByRole('button', { name: '閉じる', exact: true }).click();
  await expect(dock).toHaveCount(0);
  expect(dialogs).toEqual([]);

  await page.getByRole('button', { name: 'メールを送信' }).click();
  await dock.getByLabel('個人情報送信モード').check();
  await dock.getByLabel('件名').fill('合成の件名');
  await dock.getByRole('button', { name: '閉じる', exact: true }).click();
  await expect.poll(() => dialogs.length).toBe(1);
  expect(dialogs[0]).toContain('個人情報送信モードのメールは、下書きに保存されません。');
  // Answered "no": the mail stays.
  await expect(dock.getByLabel('件名')).toHaveValue('合成の件名');
  expect(drafts.calls).toEqual([]);
  dialogs.length = 0; // asked on purpose here (the fixture refuses any dialog left at the end)
});

test('a server without the mode does not offer it', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await mailbox(page, { mode: false });
  await page.goto('/#/all');
  await page.getByRole('button', { name: 'メールを送信' }).click();
  await expect(page.getByTestId('compose-dock').getByLabel('件名')).toBeVisible();
  await expect(page.getByTestId('compose-private')).toHaveCount(0);
});

test('the thread it answered shows the record at its place, with every recipient and the memo', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await mailbox(page, { sent: [record()] });
  await page.goto(`/#/all?thread=${receipt.threadId}`);
  const row = page.locator('.detail-pane').getByTestId('sent-private');
  await expect(row).toContainText('宛先: reserve@rentacar.example');
  await expect(row).toContainText('CC: branch@rentacar.example');
  await expect(row).toContainText('BCC: driver@member.example');
  await expect(row).toContainText('添付 2');
  await expect(row).toContainText('用件: 前日搬入の車の予約。運転する委員 2 名分');
  await expect(row).toContainText('本文と添付は残していません。');
  await row.scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${SHOTS}/thread-1440.png` });
});

test('on a phone: asked for approval, approved at once, and gone afterwards', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  const { requests, seen } = await mailbox(page, { approvalFrom: true });
  await page.goto('/#/all');
  await page.getByTestId('compose-new-list').click();
  const dock = page.getByTestId('compose-dock');
  const toggle = dock.locator('.private-mode .confirm-check').first();
  await dock.getByLabel('個人情報送信モード').check();
  await expect(dock.getByText('承認待ちの間は校閲者が本文と添付を閲覧できます。', { exact: false })).toBeVisible();
  expect(await noSidewaysScroll(page)).toBeLessThanOrEqual(0);
  expect((await toggle.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await page.screenshot({ path: `${SHOTS}/on-375.png` });
  await dock.getByLabel('宛先', { exact: true }).fill('reserve@rentacar.example');
  await dock.getByLabel('件名').fill('免許証の写しの送付');
  await dock.getByLabel('本文', { exact: true }).fill('レンタカー会社 予約係 様\n\n免許証の写しを添付でお送りします。\n\n合成 医学薬学祭実行委員会\n合成 太郎');
  await dock.getByTestId('compose-files').setInputFiles(LICENSE);
  await dock.getByRole('button', { name: '依頼内容を確認' }).click();
  await expect(dock.getByText('この宛先と内容で、承認を依頼します（校閲者が承認すると、個人情報送信モードで送信されます）')).toBeVisible();
  await page.screenshot({ path: `${SHOTS}/preview-375.png` });
  await dock.getByRole('button', { name: '承認を依頼する' }).click();
  await expect(dock).toHaveCount(0);
  expect(requests).toHaveLength(1);

  // The reviewer (the same page for the test's sake): no time to choose, and after the approval no text and no files.
  Object.assign(requests[0]!, { mine: false, canReview: true });
  await page.goto('/#/all?approval=ar_0000000000000001');
  await page.reload();
  const detail = page.getByTestId('approval-detail');
  await expect(detail.getByTestId('approval-private')).toContainText('個人情報送信モードのメールです。');
  await expect(detail.getByText('送信する日時')).toHaveCount(0);
  await expect(detail.getByTestId('approval-body')).toContainText('免許証の写しを添付でお送りします。');
  expect(await noSidewaysScroll(page)).toBeLessThanOrEqual(0);
  await page.screenshot({ path: `${SHOTS}/approval-375.png`, fullPage: true });
  // Nothing to warn about: no box to tick before the button.
  await expect(detail.getByTestId('approval-confirm')).toHaveCount(0);
  await detail.getByRole('button', { name: '承認して送信' }).click();
  await expect(detail.getByTestId('approval-wiped')).toHaveText('本文と添付は残していません。');
  await expect(detail.getByTestId('approval-body')).toHaveCount(0);
  await expect(detail).toContainText('本文と添付はこのシステムから消しました。');
  expect(seen.approvals).toEqual([{ expectedVersion: 1, sendAt: null, comment: '' }]);
  await page.screenshot({ path: `${SHOTS}/approved-375.png`, fullPage: true });
});

test('on a phone, the record in 送信箱 wraps long addresses instead of scrolling sideways', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  const long = 'a-very-long-local-part-of-an-address.for-the-reservation-desk@very-long-subdomain.rentacar.example';
  await mailbox(page, { sent: [record({ replyTo: null, privateSend: { to: [long, 'reserve@rentacar.example'], cc: [], bcc: [], memo: '' } }), record({ id: 'og_0000000000000002', state: 'unknown' }), record({ id: 'og_0000000000000003', state: 'failed', reason: '宛先が受け付けられませんでした（550）' })] });
  await page.goto('/#/all?sent=1');
  const rows = page.getByTestId('sent-private');
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(0)).toContainText(long);
  await expect(rows.nth(0)).not.toContainText('用件');
  await expect(rows.nth(1)).toContainText('もう一度は送信せず、相手に確認してください。');
  await expect(rows.nth(2)).toContainText('宛先が受け付けられませんでした（550）。相手には届いていません。');
  await expect(rows.nth(2).getByRole('button', { name: '返信先のスレッドを開く' })).toBeVisible();
  expect(await noSidewaysScroll(page)).toBeLessThanOrEqual(0);
  await page.screenshot({ path: `${SHOTS}/sent-375.png`, fullPage: true });
});
