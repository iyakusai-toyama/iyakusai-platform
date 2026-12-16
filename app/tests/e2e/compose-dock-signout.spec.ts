import type { Page } from '@playwright/test';
import type { ReceiptView } from '../../src/shared/api.js';
import type { MailSendOptions } from '../../src/shared/mailbox.js';
import type { MailDraftView } from '../../src/shared/mailDrafts.js';
import { draftsFake, type DraftsFake } from './drafts-fake.js';
import { expect, test } from './fixtures.js';

// The compose window and who is signed in (2026-12-16). The window lives above every screen (ComposeDock.tsx), so it
// outlived a sign-out: on a shared computer the next member to sign in on the same tab got the mail the one before
// was writing (and saved it as their own draft). The production sign-in (Discord accounts, the committee mailbox),
// answered by the test with synthetic data; each person has their own drafts, as on the server (another person's
// draft answers 404, src/server/mailbox/drafts.ts).

const box = { id: 'contact', name: '問い合わせ', address: 'contact@committee.example' };

const PEOPLE = {
  a: { id: 'iy-00000001', loginId: '21000001', displayName: '合成 太郎', roleLabel: '企画部' },
  b: { id: 'iy-00000002', loginId: '21000002', displayName: '合成 花子', roleLabel: '渉外課' },
} as const;
type Who = keyof typeof PEOPLE;

const signedOut = {
  demoAuthentication: false,
  authMode: 'discord',
  user: null,
  account: null,
  degraded: false,
  passwordPolicy: { minLength: 12, maxLength: 128 },
  sessionDays: 14,
  emailLogin: false,
};
const signedIn = (who: Who) => ({
  ...signedOut,
  user: { id: PEOPLE[who].id, displayName: PEOPLE[who].displayName, roleLabel: PEOPLE[who].roleLabel, canManageAccess: false },
  account: { initialLoginId: PEOPLE[who].id, studentId: PEOPLE[who].loginId, temporaryStaff: false, departments: [PEOPLE[who].roleLabel], signIn: { previousLoginAt: null, failedSince: 0 } },
});

const receipt: ReceiptView = {
  receiptId: 'rc_0000000000000001', threadId: 'th_0000000000000001', mailbox: box, mailboxes: [box],
  access: 'read', canEditAssignmentAndLabels: true, canEditStatus: true,
  receivedAt: '2026-12-01T01:00:00Z', subject: '見積もりのご依頼',
  from: { name: '取引先 1', address: 'sender1@partner.example' }, to: [{ name: null, address: box.address }], cc: [],
  text: '発電機の見積もりをお願いします。', hasHtml: false, sanitizedHtml: null, blockedRemoteResources: 0,
  attachments: [], triage: { version: 1, status: 'unhandled', assignee: null, labels: [] }, notes: [], history: [],
};

/** A's own draft, as the server kept it (synthetic). */
function draftOf(id: string, subject: string, body: string): MailDraftView {
  return {
    id, version: 1, createdAt: '2026-12-15T10:00:00Z', updatedAt: '2026-12-15T10:00:00Z',
    content: { mailboxId: box.id, to: '取引先 1 様 <sender1@partner.example>', cc: '', bcc: '', replyTo: '', subject, body, replyDue: '', dueSentence: false, note: '', clientToken: `${id.slice(3)}${'0'.repeat(16)}`, attachments: [] },
  };
}

interface World {
  /** Who the session cookie of this browser belongs to now (null: signed out). */
  who: Who | null;
  drafts: Record<Who, DraftsFake>;
}

async function committee(page: Page): Promise<World> {
  const world: World = { who: 'a', drafts: { a: draftsFake({ [box.id]: box.name }), b: draftsFake({ [box.id]: box.name }) } };
  const optionsOf = (who: Who): MailSendOptions => ({
    enabled: true, from: [{ mailboxId: box.id, name: box.name, address: box.address }],
    fromName: '合成 医学薬学祭実行委員会', bcc: 'archive@committee.example', maxAttachmentBytes: 15 * 1024 * 1024, maxRecipients: 30, senderName: PEOPLE[who].displayName,
  });
  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const respond = (json: unknown, status = 200) => route.fulfill({ status, json });
    if (path === '/api/session') return respond(world.who ? signedIn(world.who) : signedOut);
    if (path === '/api/auth/logout' && request.method() === 'POST') {
      world.who = null;
      return respond({ ok: true });
    }
    if (path === '/api/auth/login' && request.method() === 'POST') {
      const { loginId } = request.postDataJSON() as { loginId: string };
      const who = (Object.keys(PEOPLE) as Who[]).find((k) => PEOPLE[k].loginId === loginId);
      if (!who) return respond({ error: 'invalid_credentials', message: '学籍番号またはパスワードが違います。' }, 401);
      world.who = who;
      return respond({ ok: true, signIn: { previousLoginAt: null, failedSince: 0 } });
    }
    const who = world.who;
    if (!who) return respond({ error: 'unauthenticated', message: 'ログインしてください。' }, 401);
    if (path === '/api/mail/status') return respond({ enabled: true, canOpen: true, reauthRequired: false, idleHours: 12, unhandledTotal: 1 });
    if (path === '/api/mail/send/options') return respond(optionsOf(who));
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
    if (path === `/api/threads/${receipt.threadId}`) return respond({ threadId: receipt.threadId, mailbox: box, mailboxes: [box], subject: receipt.subject, receipts: [receipt] });
    // The thread's status buttons: a change reads the session again (onChanged).
    if (path === `/api/threads/${receipt.threadId}/status` && request.method() === 'PATCH') return respond({ threadId: receipt.threadId, statuses: ['in_progress'], changed: 1 });
    // Each person's own drafts only.
    if (path.startsWith('/api/mail/drafts') && (await world.drafts[who].handle(route))) return;
    return respond({ error: 'not_found' }, 404);
  });
  return world;
}

async function signOut(page: Page) {
  await page.locator('.session').getByRole('button', { name: 'ログアウト' }).click();
  await expect(page.getByTestId('discord-login')).toBeVisible();
}

async function signIn(page: Page, who: Who) {
  const form = page.getByTestId('discord-login');
  await form.getByLabel('学籍番号').fill(PEOPLE[who].loginId);
  await form.getByLabel('パスワード').fill('synthetic-password-0001');
  await form.getByRole('button', { name: 'ログイン', exact: true }).click();
  await expect(page.getByTestId('current-user')).toContainText(PEOPLE[who].displayName);
}

/** Everything typed in a field on the screen (the window's form included, when it is there). */
function fieldValues(page: Page): Promise<string> {
  return page.locator('input, textarea').evaluateAll((els) => els.map((el) => (el as HTMLInputElement | HTMLTextAreaElement).value).join('\n'));
}

/** Longer than the window waits before it keeps what changed (SAVE_AFTER_MS, 1.5 s): a save would have been made. */
const SAVE_WAIT_MS = 2_500;

test('signing out closes the window: the next member to sign in on the tab never sees the mail being written, nor keeps it as theirs', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const world = await committee(page);
  const mine = draftOf('md_00000000000000a1', '合成 太郎の書きかけ', '取引先 1 様\n\n合成 太郎だけが読める未送信の本文です。');
  world.drafts.a.drafts.set(mine.id, mine);

  // A opens their draft and goes on writing; what changed is kept a moment later.
  await page.goto('/#/all');
  await expect(page.getByTestId('current-user')).toContainText('合成 太郎');
  await page.getByTestId('drafts-open').click();
  await page.getByTestId('draft-list').getByText('合成 太郎の書きかけ').click();
  const dock = page.getByRole('dialog', { name: '合成 太郎の書きかけ' });
  const body = dock.getByLabel('本文', { exact: true });
  await expect(body).toHaveValue(/未送信の本文です。$/);
  await body.press('Control+End');
  await body.pressSequentially('追記もあります。');
  await expect(dock.getByTestId('compose-dock-state')).toHaveText(/^下書き保存/);
  expect(world.drafts.a.calls).toEqual([`PUT ${mine.id} v1`]);

  // A signs out, and B signs in on the same tab (no reload in between: the sign-in screen is the app's own).
  await signOut(page);
  await expect(page.getByTestId('compose-dock')).toHaveCount(0);
  await signIn(page, 'b');
  // B's mailbox is there, with B's send options (メールを送信): the window of A does not come back.
  await expect(page.getByTestId('compose-new')).toBeVisible();
  await expect(page.getByTestId('drafts-open')).toBeVisible();
  await page.waitForTimeout(SAVE_WAIT_MS);
  await expect(page.getByTestId('compose-dock')).toHaveCount(0);
  await expect(page.getByText('合成 太郎の書きかけ')).toHaveCount(0);
  expect(await fieldValues(page)).not.toContain('未送信の本文');
  // Nothing of A's was saved as B's, nor was A's draft asked for in B's name.
  expect(world.drafts.b.calls).toEqual([]);
  expect(world.drafts.b.drafts.size).toBe(0);
  // A's draft stays in A's drafts, as it was last kept.
  expect(world.drafts.a.drafts.get(mine.id)?.content.body).toMatch(/未送信の本文です。追記もあります。$/);

  // B's own new mail starts empty.
  await page.getByTestId('compose-new').click();
  const fresh = page.getByRole('dialog', { name: '新しいメール' });
  await expect(fresh.getByLabel('件名')).toHaveValue('');
  await expect(fresh.getByLabel('本文', { exact: true })).not.toHaveValue(/未送信の本文/);
  await expect(page.getByTestId('dock-notice')).toHaveCount(0);
});

test('the line after a discarded mail, with 元に戻す, goes with the member who signs out', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const world = await committee(page);
  await page.goto('/#/all');
  await expect(page.getByTestId('current-user')).toContainText('合成 太郎');

  await page.getByTestId('compose-new').click();
  // The window is named after its subject once one is typed.
  await page.getByRole('dialog', { name: '新しいメール' }).getByLabel('本文', { exact: true }).fill('合成 太郎が破棄した本文です。');
  await page.getByRole('dialog', { name: '新しいメール' }).getByLabel('件名').fill('破棄する前の件名');
  const dock = page.getByRole('dialog', { name: '破棄する前の件名' });
  await expect(dock.getByTestId('compose-dock-state')).toHaveText(/^下書き保存/);
  await dock.getByRole('button', { name: '破棄', exact: true }).click();
  const notice = page.getByTestId('dock-notice');
  await expect(notice).toContainText('メールを破棄しました。');
  await expect(notice.getByRole('button', { name: '元に戻す' })).toBeVisible();

  // Signed out, the line is gone at once (元に戻す would open A's mail again), and it is not there for B either.
  await signOut(page);
  await expect(notice).toHaveCount(0);
  await signIn(page, 'b');
  await expect(page.getByTestId('compose-new')).toBeVisible();
  await expect(notice).toHaveCount(0);
  await expect(page.getByTestId('compose-dock')).toHaveCount(0);
  expect(world.drafts.b.calls).toEqual([]);
});

test('another member signed in meanwhile (another tab of this browser): the window closes before it is shown to them', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const world = await committee(page);
  const mine = draftOf('md_00000000000000a1', '合成 太郎の書きかけ', '合成 太郎だけが読める未送信の本文です。');
  const other = draftOf('md_00000000000000a2', '合成 太郎の古い下書き', '古い下書きです。');
  world.drafts.a.drafts.set(mine.id, mine);
  world.drafts.a.drafts.set(other.id, other);

  await page.goto('/#/all');
  await expect(page.getByTestId('current-user')).toContainText('合成 太郎');
  await page.getByTestId('drafts-open').click();
  await page.getByTestId('draft-list').getByText('合成 太郎の書きかけ').click();
  const dock = page.getByRole('dialog', { name: '合成 太郎の書きかけ' });
  await expect(dock.getByLabel('本文', { exact: true })).toHaveValue(/未送信の本文です。$/);
  // Folded, so the list beside it can be used.
  await dock.getByRole('button', { name: '最小化' }).click();

  // B signs in on another tab: this browser's session is B's now. The next read of the session here (after a draft
  // is discarded from the list) says so, without a sign-out in between.
  world.who = 'b';
  await page.getByRole('button', { name: '下書き「合成 太郎の古い下書き」を破棄' }).click();
  await expect(page.getByTestId('current-user')).toContainText('合成 花子');
  await expect(page.getByTestId('compose-new')).toBeVisible();
  await page.waitForTimeout(SAVE_WAIT_MS);
  await expect(page.getByTestId('compose-dock')).toHaveCount(0);
  expect(await fieldValues(page)).not.toContain('未送信の本文');
  expect(world.drafts.b.calls).toEqual([]);
  expect(world.drafts.b.drafts.size).toBe(0);
  expect(world.drafts.a.drafts.get(mine.id)?.content.body).toBe(mine.content.body);
});

test('a draft discarded from the list: its 元に戻す goes when another member signs in meanwhile, so it never becomes their draft', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const world = await committee(page);
  const old = draftOf('md_00000000000000a2', '合成 太郎の古い下書き', '合成 太郎だけが読める古い下書きの本文です。');
  world.drafts.a.drafts.set(old.id, old);

  // A reads a mail with the drafts beside it, and discards a draft there: the list offers 元に戻す.
  await page.goto(`/#/all?thread=${receipt.threadId}`);
  await expect(page.getByTestId('current-user')).toContainText('合成 太郎');
  await expect(page.getByRole('heading', { name: '見積もりのご依頼' })).toBeVisible();
  await page.getByTestId('drafts-open').click();
  await page.getByRole('button', { name: '下書き「合成 太郎の古い下書き」を破棄' }).click();
  const gone = page.getByTestId('draft-gone');
  await expect(gone).toContainText('下書き「合成 太郎の古い下書き」を破棄しました。');
  await expect(gone.getByRole('button', { name: '元に戻す' })).toBeVisible();
  expect(world.drafts.a.calls).toEqual([`DELETE ${old.id}`]);

  // B signs in on another tab: this browser's session is B's now. The next read of the session here (after the
  // thread's status is changed) says so, without a sign-out in between.
  world.who = 'b';
  await page.getByRole('group', { name: '「見積もりのご依頼」の対応状況' }).getByRole('button', { name: '対応中' }).click();
  await expect(page.getByTestId('current-user')).toContainText('合成 花子');
  await expect(page.getByTestId('draft-list')).toBeVisible();
  await expect(gone).toHaveCount(0);
  await expect(page.getByRole('button', { name: '元に戻す' })).toHaveCount(0);
  expect(world.drafts.b.calls).toEqual([]);
  expect(world.drafts.b.drafts.size).toBe(0);
});
