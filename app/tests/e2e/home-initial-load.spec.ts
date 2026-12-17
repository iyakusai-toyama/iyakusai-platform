import type { Page, Route } from '@playwright/test';
import { expect, test } from './fixtures.js';
import type { TaskSummaryResponse } from '../../src/shared/task-summary.js';

// The first requests of the home (#314, 2026-12-18). With the Discord sign-in the screen used to wait three times in a
// row: /api/session, then /api/tasks/context and /api/mail/status, then the task counts, the mailboxes, the unhandled
// mail and the official LINE. The session now says what this app alone knows (`startup`), so the third row starts with
// the second. The whole API is answered here (synthetic values only); every answer comes back after the same delay.

const D = 400;
const SESSION_USER = { id: 'iy-000002', displayName: '合成 太郎', roleLabel: '企画部', canManageAccess: false };
const SUMMARY: TaskSummaryResponse = {
  today: '2026-12-18', generatedAt: '2026-12-18T01:00:00Z', total: 3,
  deadlines: { overdue: 1, today: 0, tomorrow: 0, upcoming: 1, later: 0, none: 1 },
  departments: [{ workspaceId: 'dept-kikaku', name: '企画課', parentId: null, remaining: 3, overdue: 1, today: 0 }],
  byDate: [{ deadline: '2026-12-17', remaining: 1 }],
};
/** The requests the old order made wait for /api/tasks/context or /api/mail/status. */
const THIRD_ROW = ['/api/tasks/summary', '/api/mailboxes', '/api/inbox', '/api/line/accounts'];

interface World {
  startup?: { tasks: { enabled: boolean; bound: boolean }; mail: { enabled: true; canOpen: boolean; reauthRequired: boolean } | null };
  mail?: { canOpen: boolean; reauthRequired: boolean };
  /** What /api/tasks/context says (default: bound). */
  tasksBound?: boolean;
  /** Answers held back until `release` is called (the rest after the delay). */
  hold?: string[];
}

interface Seen {
  path: string;
  /** 1 + the deepest answer that had arrived when this request started (the session is 1). */
  stage: number;
  startedAt: number;
  answeredAt: number | null;
}

async function serve(page: Page, world: World) {
  const seen: Seen[] = [];
  const held: { route: Route; seen: Seen; body: () => unknown }[] = [];
  let release = false;
  const t0 = Date.now();
  const answered = () => seen.filter((s) => s.answeredAt !== null);
  const answer = (route: Route, s: Seen, body: unknown, status = 200) => {
    s.answeredAt = Date.now() - t0;
    return route.fulfill({ status, json: body });
  };
  const mail = world.mail ?? { canOpen: true, reauthRequired: false };
  const bodyOf = (path: string): { status?: number; json: unknown } => {
    switch (path) {
      case '/api/session':
        return {
          json: {
            demoAuthentication: false, authMode: 'discord', user: SESSION_USER,
            account: { initialLoginId: 'iy-000002', studentId: null, temporaryStaff: false, departments: ['企画部'], signIn: { previousLoginAt: null, failedSince: 0 } },
            degraded: false, passwordPolicy: { minLength: 12, maxLength: 128 }, sessionDays: 14,
            ...(world.startup ? { startup: world.startup } : {}),
          },
        };
      case '/api/tasks/context':
        return { json: world.tasksBound === false ? { enabled: true, bound: false, memberships: [] } : { enabled: true, bound: true, self: 'discord-1', memberships: [{ workspace: { id: 'dept-kikaku', name: '企画課', description: '' }, role: 'editor' }], tagging: true } };
      case '/api/mail/status':
        return { json: { enabled: true, ...mail, idleHours: 12, unhandledTotal: mail.canOpen && !mail.reauthRequired ? 2 : null } };
      case '/api/tasks/summary':
        return { json: SUMMARY };
      case '/api/mailboxes':
        return { json: [{ id: 'contact', name: '問い合わせ', address: 'contact@committee.example', access: 'read', threadCount: 4, unhandledCount: 2 }] };
      case '/api/inbox':
        return { json: { items: [], total: 0, page: 1, pageSize: 5, counts: { email: 0, line: 0 }, lineEnabled: true } };
      case '/api/line/accounts':
        return { json: [{ id: 'oa', name: '公式LINE（合成）', kind: 'official', access: 'read', canReply: false, sending: 'none', conversationCount: 1, unhandledCount: 0, unreadCount: 0 }] };
      case '/api/assistant/summary':
        return { json: { pendingCandidates: 0, reminders: { overdue: 0, today: 0, upcoming7d: 0 } } };
      case '/api/calendar/upcoming':
        return { json: { items: [], tasks: 'ok' } };
      case '/api/mail/due':
        return { json: { counts: { replyOverdue: 0, replyToday: 0, followUpDue: 0 }, replies: [], followUps: [] } };
      default:
        return { status: 404, json: { error: 'not_found', message: 'API が見つかりません。' } };
    }
  };
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    const stage = 1 + Math.max(0, ...answered().map((s) => s.stage));
    const s: Seen = { path, stage, startedAt: Date.now() - t0, answeredAt: null };
    seen.push(s);
    const { status, json } = bodyOf(path);
    if (!release && world.hold?.includes(path)) {
      held.push({ route, seen: s, body: () => json });
      return;
    }
    await new Promise((r) => setTimeout(r, D));
    return answer(route, s, json, status);
  });
  return {
    seen,
    count: (path: string) => seen.filter((s) => s.path === path).length,
    first: (path: string) => seen.find((s) => s.path === path),
    release: async () => {
      release = true;
      for (const h of held.splice(0)) await answer(h.route, h.seen, h.body());
    },
  };
}

const STARTUP = { tasks: { enabled: true, bound: true }, mail: { enabled: true as const, canOpen: true, reauthRequired: false } };

test.use({ server: 'demo' });

test('the task counts, mailboxes, unhandled mail and LINE start before the task context and the mail status answer', async ({ page }) => {
  const api = await serve(page, { startup: STARTUP, hold: ['/api/tasks/context', '/api/mail/status'] });
  await page.goto('/#/home');
  for (const path of THIRD_ROW) await expect.poll(() => api.count(path), { message: path }).toBe(1);
  expect(api.first('/api/tasks/context')?.answeredAt).toBeNull();
  expect(api.first('/api/mail/status')?.answeredAt).toBeNull();
  await api.release();
  await expect(page.getByTestId('task-remaining-total')).toHaveText('3件');
  await expect(page.getByTestId('home-attention')).toContainText('未対応のメール');
  // The answers agree with the session: nothing is read a second time.
  for (const path of [...THIRD_ROW, '/api/tasks/context', '/api/mail/status', '/api/session']) expect(api.count(path), path).toBe(1);
});

test('without `startup` (an older server) the third row still waits for the task context and the mail status', async ({ page }) => {
  const api = await serve(page, { hold: ['/api/tasks/context', '/api/mail/status'] });
  await page.goto('/#/home');
  // The second row is answered and the home is on screen; the third row has not started.
  await expect.poll(() => api.first('/api/calendar/upcoming')?.answeredAt ?? null).not.toBeNull();
  await expect.poll(() => api.first('/api/assistant/summary')?.answeredAt ?? null).not.toBeNull();
  await expect(page.getByRole('heading', { name: 'ホーム' })).toBeVisible();
  for (const path of THIRD_ROW) expect(api.count(path), path).toBe(0);
  await api.release();
  await expect(page.getByTestId('task-remaining-total')).toHaveText('3件');
  for (const path of [...THIRD_ROW, '/api/tasks/context', '/api/mail/status']) await expect.poll(() => api.count(path), { message: path }).toBe(1);
});

test('a locked mailbox and an unbound task identity send none of the new requests', async ({ page }) => {
  const api = await serve(page, {
    startup: { tasks: { enabled: true, bound: false }, mail: { enabled: true, canOpen: true, reauthRequired: true } },
    mail: { canOpen: true, reauthRequired: true },
    tasksBound: false,
    hold: ['/api/mail/status'],
  });
  await page.goto('/#/home');
  await expect.poll(() => api.first('/api/calendar/upcoming')?.answeredAt ?? null).not.toBeNull();
  await expect.poll(() => api.first('/api/tasks/context')?.answeredAt ?? null).not.toBeNull();
  await api.release();
  await expect.poll(() => api.first('/api/mail/status')?.answeredAt ?? null).not.toBeNull();
  await expect(page.getByRole('heading', { name: 'ホーム' })).toBeVisible();
  for (const path of ['/api/tasks/summary', '/api/mailboxes', '/api/inbox', '/api/line/accounts', '/api/mail/due']) expect(api.count(path), path).toBe(0);
});

test('the mail status wins when it disagrees with the session', async ({ page }) => {
  // The session said the mailbox opens; the status (read a moment later) says this device must type the password again.
  const api = await serve(page, { startup: STARTUP, mail: { canOpen: true, reauthRequired: true } });
  await page.goto('/#/home');
  await expect.poll(() => api.first('/api/mail/status')?.answeredAt ?? null).not.toBeNull();
  await expect(page.getByTestId('home-attention')).not.toContainText('未対応のメール');
  await expect(page.locator('main.home')).toContainText('パスワード');
});

for (const startup of [false, true]) {
  test(`counts the rows of waiting with every answer ${D} ms late (${startup ? 'with' : 'without'} startup)`, async ({ page }, info) => {
    const api = await serve(page, startup ? { startup: STARTUP } : {});
    await page.goto('/#/home');
    await expect(page.getByTestId('task-remaining-total')).toHaveText('3件');
    for (const path of THIRD_ROW) await expect.poll(() => api.first(path)?.answeredAt ?? null, { message: path }).not.toBeNull();
    const stages = Object.fromEntries(THIRD_ROW.map((path) => [path, api.first(path)!.stage]));
    const last = Math.max(...THIRD_ROW.map((path) => api.first(path)!.answeredAt!));
    info.annotations.push({ type: 'rows', description: JSON.stringify({ startup, delayMs: D, stages, lastAnsweredMs: last, order: api.seen.map((s) => `${s.stage}:${s.path}`) }) });
    expect(stages).toEqual(Object.fromEntries(THIRD_ROW.map((path) => [path, startup ? 2 : 3])));
  });
}
