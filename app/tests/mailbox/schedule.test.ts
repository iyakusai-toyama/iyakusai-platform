import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AssistantServiceClient } from '../../src/server/assistant/client.js';
import { NameRoster } from '../../src/server/discord-auth/names.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp } from '../../src/server/http/app.js';
import { CommitteeAddresses } from '../../src/server/mailbox/addresses.js';
import { parseRawMail } from '../../src/server/mailbox/parse.js';
import { SmtpError, type MailTransport } from '../../src/server/mailbox/smtp.js';
import { MailboxStore } from '../../src/server/mailbox/store.js';
import { sendAtFromLocal, sendAtLabel, sendAtToLocal } from '../../src/shared/mailSchedule.js';
import { seedState, TEST_HOST, TEST_PORT } from '../helpers.js';
import { CHAIR, MEMBER, OTHER, PASSWORD, register, setup } from '../discord-auth/helpers.js';
import { COLLECTOR, DOMAIN, OUTSIDE, testMailboxConfig } from './helpers.js';

// Sending at a chosen time, the reviewer's words with an approval, and no limit on how many requests wait (2026-12-31).
// The HTTP routes with a recording transport, as in approval.test.ts. Synthetic addresses only (.example).

const SEND = { smtpHost: 'smtp.example.invalid', smtpPort: 465, smtpUser: COLLECTOR, smtpPasswordFile: '/not/read/in/tests', fromName: '合成 医学薬学祭実行委員会', mailboxes: ['contact', 'sponsorship'] };
const ORIGIN = `http://${TEST_HOST}`;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

let dir: string;
let ctx: ReturnType<typeof setup>;
let mail: MailboxStore;
let app: FastifyInstance;
let config: ReturnType<typeof testMailboxConfig>;
const sent: { to: string[]; raw: string }[] = [];
/** What the mail server answers next, in order; empty: it takes the mail. */
const answers: (SmtpError | null)[] = [];
let attempts = 0;
/** While set, the mail server keeps the connection open and answers only when this settles. */
let answering: Promise<void> | null = null;

const notices: { actor: string; body: { clientOperationId: string; targetIds: string[]; text: string } }[] = [];
const actors = new Map<string, string>();
const botHost = new AssistantServiceClient({
  baseUrl: 'https://bot.example.invalid',
  key: randomBytes(32),
  fetchImpl: async (_input, init) => {
    notices.push({ actor: new Headers(init?.headers).get('x-svc-actor') ?? '', body: JSON.parse(String(init?.body)) });
    return new Response(JSON.stringify({ job: { id: 'j_00000000000000000000', kind: 'remind', state: 'queued' } }), { status: 202, headers: { 'content-type': 'application/json' } });
  },
});

const recording: MailTransport = {
  async send(envelope, raw) {
    attempts += 1;
    await answering;
    const answer = answers.shift();
    if (answer) throw answer;
    sent.push({ to: envelope.to, raw: raw.toString('utf8') });
  },
};

async function start(): Promise<FastifyInstance> {
  const seed = await seedState();
  return buildApp({
    store: new StateStore({ ...seed, users: [], grants: [] }, null),
    listenPort: TEST_PORT,
    staticDir: dir,
    clock: () => new Date(ctx.clock.now).toISOString(),
    auth: { mode: 'discord', publicOrigin: 'https://app.example.invalid', publicHost: 'app.example.invalid', trustedProxies: new Set() },
    discord: { service: ctx.service, store: ctx.store, config: ctx.config, names: new NameRoster(path.join(dir, 'names.json')), publicOrigin: null, publicHost: null, trustedProxies: new Set() },
    mailbox: { store: mail, config, addresses: new CommitteeAddresses(config.mailboxes, config.domainAliases), transport: recording, sendDueIntervalMs: 15 },
    assistant: { client: botHost, bridge: { taskUserFor: (id) => actors.get(id) ?? null, taskUsers: () => [...actors.values()] } },
  });
}

beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-mail-schedule-'));
  writeFileSync(path.join(dir, 'names.json'), JSON.stringify({ version: 1, names: { [CHAIR]: '合成 委員長', [MEMBER]: '合成 太郎', [OTHER]: '合成 花子' } }));
  ctx = setup();
  sent.length = 0;
  answers.length = 0;
  attempts = 0;
  answering = null;
  notices.length = 0;
  actors.clear();
  config = testMailboxConfig(path.join(dir, 'mail'), { draftBccAddress: `archive@${DOMAIN}`, send: SEND }, randomBytes(32), 'abcdabcdabcdabcd');
  mail = new MailboxStore(config.dataDir);
  app = await start();
});
afterEach(async () => {
  await app?.close();
  mail?.close();
  rmSync(dir, { recursive: true, force: true });
});

async function call(method: 'GET' | 'POST' | 'PUT' | 'PATCH', url: string, options: { body?: unknown; cookie?: string; raw?: { payload: Buffer; contentType: string } } = {}) {
  const res = await app.inject({
    method,
    url,
    headers: {
      host: TEST_HOST,
      ...(method !== 'GET' ? { origin: ORIGIN, 'x-smm-csrf': '1' } : {}),
      ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(options.raw ? { 'content-type': options.raw.contentType } : {}),
      ...(options.cookie ? { cookie: options.cookie } : {}),
    },
    ...(options.body !== undefined ? { payload: JSON.stringify(options.body) } : options.raw ? { payload: options.raw.payload } : {}),
  });
  let json: unknown = null;
  try {
    json = res.json();
  } catch {
    // not JSON
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { status: res.statusCode, headers: res.headers, json: json as any };
}

const cookieOf = (setCookie: string | string[] | undefined) => String(Array.isArray(setCookie) ? setCookie[0] : setCookie).split(';')[0]!;

async function signIn(uid: string, studentId: string) {
  const { initialLoginId } = await register(ctx, uid, studentId, []);
  const login = await call('POST', '/api/auth/login', { body: { loginId: studentId, password: PASSWORD } });
  expect(login.status).toBe(200);
  return { cookie: cookieOf(login.headers['set-cookie']), id: initialLoginId };
}

function form(message: unknown, files: { name: string; content: string }[] = []): { payload: Buffer; contentType: string } {
  const boundary = `----form${randomBytes(8).toString('hex')}`;
  const file = files.map((f) => `--${boundary}\r\nContent-Disposition: form-data; name="attachments"; filename="${f.name}"\r\nContent-Type: application/pdf\r\n\r\n${f.content}\r\n`).join('');
  return { payload: Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="message"\r\n\r\n${JSON.stringify(message)}\r\n${file}--${boundary}--\r\n`, 'utf8'), contentType: `multipart/form-data; boundary=${boundary}` };
}

const message = (changes: Record<string, unknown> = {}) => ({
  clientToken: randomBytes(12).toString('base64url'),
  mailboxId: 'sponsorship',
  to: [OUTSIDE],
  cc: [],
  bcc: [],
  subject: '合成の年始の挨拶',
  body: '取引先 ご担当者様\n\n合成の本文です。',
  replyToReceiptId: null,
  markThreadDone: false,
  ...changes,
});
const PDF = { name: 'card.pdf', content: '%PDF-synthetic' };
const grant = (cookie: string, body: Record<string, unknown>) => call('PUT', '/api/mail/admin/access', { cookie, body });
const submit = (cookie: string, changes: Record<string, unknown> = {}, files: { name: string; content: string }[] = []) => call('POST', '/api/mail/approvals', { cookie, raw: form({ ...message(), note: '', ...changes }, files) });
const send = (cookie: string, changes: Record<string, unknown> = {}, files: { name: string; content: string }[] = []) => call('POST', '/api/mail/send', { cookie, raw: form(message(changes), files) });
const act = (cookie: string, id: string, what: 'approve' | 'return' | 'withdraw' | 'schedule' | 'unschedule', body: Record<string, unknown>) => call('POST', `/api/mail/approvals/${id}/${what}`, { cookie, body });
const read = async (cookie: string, id: string) => (await call('GET', `/api/mail/approvals/${id}`, { cookie })).json;
const inMs = (ms: number) => new Date(ctx.clock.now + ms).toISOString();
const actions = (detail: { history: { action: string }[] }) => detail.history.map((h) => h.action);
/** Several rounds of the timer pass. */
const rounds = () => new Promise((resolve) => setTimeout(resolve, 90));
const eventually = (check: () => void | Promise<void>) => vi.waitFor(check, { timeout: 5000, interval: 10 });
const stateOf = (id: string) => (mail.db.prepare('SELECT state FROM send_requests WHERE id=?').get(id) as { state: string }).state;

/** The chair reviews 協賛; the member's mail from it waits for an approval. */
async function people() {
  const chair = await signIn(CHAIR, '21000001');
  const member = await signIn(MEMBER, '21000002');
  expect((await grant(chair.cookie, { userId: chair.id, mailboxId: 'sponsorship', review: true })).status).toBe(200);
  return { chair, member };
}

/** The member also sends from 協賛 without an approval. */
async function sender() {
  const { chair, member } = await people();
  expect((await grant(chair.cookie, { userId: member.id, mailboxId: 'sponsorship', send: true })).status).toBe(200);
  return { chair, member };
}

describe('the time as people type and read it', () => {
  it('reads the field as Japan time and writes it back, and refuses what is no real time', () => {
    expect(sendAtFromLocal('2027-01-01T00:00')).toBe('2026-12-31T15:00:00.000Z');
    expect(sendAtFromLocal('2027-01-01T08:30:00')).toBe('2026-12-31T23:30:00.000Z');
    expect(sendAtToLocal('2026-12-31T15:00:00.000Z')).toBe('2027-01-01T00:00');
    for (const bad of ['', '2027-02-30T09:00', '2027-01-01', '2027-01-01T24:00', '2027-01-01T10:60', 'あした']) expect(sendAtFromLocal(bad)).toBeNull();
    expect(sendAtToLocal('いつか')).toBe('');
  });

  it('names the year only when it is another one, in Japan time', () => {
    // 23:30 on New Year's Eve in Japan: the send is next year; an hour later it is this year.
    expect(sendAtLabel('2026-12-31T15:00:00.000Z', new Date('2026-12-31T14:30:00Z'))).toMatch(/^2027年1月1日（金）\s*0:00$/);
    expect(sendAtLabel('2026-12-31T15:00:00.000Z', new Date('2026-12-31T15:30:00Z'))).toMatch(/^1月1日（金）\s*0:00$/);
  });
});

describe('how many requests wait', () => {
  it('takes far more than ten waiting requests of one person', async () => {
    const { chair, member } = await people();
    for (let i = 0; i < 25; i += 1) expect((await submit(member.cookie, { subject: `合成の挨拶 ${i}` })).status).toBe(201);
    expect((await call('GET', '/api/mail/approvals', { cookie: chair.cookie })).json.review).toHaveLength(25);
    expect((await call('GET', '/api/mail/approvals', { cookie: member.cookie })).json.mine).toHaveLength(25);
  });

  it('refuses no mail for how many went out this hour, and tells the sender above 30 of their own', async () => {
    const { chair, member } = await people();
    for (let i = 0; i < 33; i += 1) {
      const asked = (await submit(member.cookie)).json;
      expect((await act(chair.cookie, asked.id, 'approve', { expectedVersion: 1, sendAt: null })).json.state).toBe('sent');
    }
    expect(sent).toHaveLength(33);
    await grant(chair.cookie, { userId: member.id, mailboxId: 'sponsorship', send: true });
    // The approved ones were looked at one by one: they are not in the count.
    for (let i = 0; i < 30; i += 1) {
      const res = await send(member.cookie);
      expect(res.status).toBe(200);
      expect(res.json).not.toHaveProperty('recentSends');
    }
    for (const count of [31, 32]) {
      const res = await send(member.cookie);
      expect(res.status).toBe(200);
      expect(res.json.recentSends).toBe(count);
    }
    expect(sent).toHaveLength(65);
  }, 60_000);
});

describe('the words to the author with an approval', () => {
  it('shows them to the author and the reviewers and keeps them in the history, not in a notice', async () => {
    const { chair, member } = await people();
    const outsider = await signIn(OTHER, '21000003');
    actors.set(chair.id, 'discord-1000000000000000001').set(member.id, 'discord-1000000000000000002');
    const asked = (await submit(member.cookie)).json;
    const approved = await act(chair.cookie, asked.id, 'approve', { expectedVersion: 1, sendAt: null, comment: '  次からは敬称を「様」にそろえてください。\n' });
    expect(approved.json).toMatchObject({ state: 'sent', approvalComment: '次からは敬称を「様」にそろえてください。' });
    const seen = await read(member.cookie, asked.id);
    expect(seen.approvalComment).toBe('次からは敬称を「様」にそろえてください。');
    expect(seen.history.find((h: { action: string }) => h.action === 'approved')).toMatchObject({ actorName: '合成 委員長', detail: '次からは敬称を「様」にそろえてください。' });
    expect((await call('GET', `/api/mail/approvals/${asked.id}`, { cookie: outsider.cookie })).status).toBe(404);
    // The other side gets the mail only.
    expect(sent[0]!.raw).not.toContain('敬称');
    await eventually(() => expect(notices).toHaveLength(2));
    expect(notices[1]!.body.text).toContain('申し送りがあります');
    expect(JSON.stringify(notices)).not.toContain('敬称');
  });

  it('is left out when the reviewer writes none', async () => {
    const { chair, member } = await people();
    actors.set(chair.id, 'discord-1000000000000000001').set(member.id, 'discord-1000000000000000002');
    const asked = (await submit(member.cookie)).json;
    expect((await act(chair.cookie, asked.id, 'approve', { expectedVersion: 1, sendAt: null, comment: '  ' })).json.approvalComment).toBeNull();
    await eventually(() => expect(notices).toHaveLength(2));
    expect(notices[1]!.body.text).not.toContain('申し送り');
  });
});

describe('the words to the reviewers with a request', () => {
  it('shows them to the reviewers, keeps them in the history, and the notice says they are there without them', async () => {
    const { chair, member } = await people();
    actors.set(chair.id, 'discord-1000000000000000001').set(member.id, 'discord-1000000000000000002');
    const note = `昨年と同じ相手先です。${'あ'.repeat(9_000)}`;
    const asked = await submit(member.cookie, { note: `  ${note}\n` });
    expect(asked.status).toBe(201);
    const seen = await read(chair.cookie, asked.json.id);
    expect(seen.note).toBe(note);
    expect(seen.history[0]).toMatchObject({ action: 'submitted', actorName: '合成 太郎', detail: note });
    await eventually(() => expect(notices).toHaveLength(1));
    expect(notices[0]!.body.text).toContain('合成 太郎 さんからの申し送りがあります。');
    expect(JSON.stringify(notices)).not.toContain('昨年と同じ');
    // The other side gets the mail only.
    expect((await act(chair.cookie, asked.json.id, 'approve', { expectedVersion: 1, sendAt: null })).json.state).toBe('sent');
    expect((await parseRawMail(Buffer.from(sent[0]!.raw))).text).not.toContain('昨年と同じ');
  });

  it('are left out of the notice and the history when the author writes none', async () => {
    const { chair, member } = await people();
    actors.set(chair.id, 'discord-1000000000000000001').set(member.id, 'discord-1000000000000000002');
    const asked = (await submit(member.cookie, { note: '  ' })).json;
    expect((await read(chair.cookie, asked.id)).history[0]).toMatchObject({ action: 'submitted', detail: null });
    await eventually(() => expect(notices).toHaveLength(1));
    expect(notices[0]!.body.text).not.toContain('申し送り');
  });
});

describe('approving for a time', () => {
  it('keeps the approved mail until its time and sends it once, with its files', async () => {
    const { chair, member } = await people();
    const wish = inMs(2 * HOUR);
    const asked = (await submit(member.cookie, { sendAt: wish }, [PDF])).json;
    expect(asked).toMatchObject({ state: 'pending', sendAt: wish, message: { sendAt: wish } });
    expect(await read(chair.cookie, asked.id)).toMatchObject({ sendAt: wish, canReview: true });

    const approved = await act(chair.cookie, asked.id, 'approve', { expectedVersion: 1, sendAt: wish, comment: '良い文面です。' });
    expect(approved.json).toMatchObject({ state: 'scheduled', sendAt: wish, decidedByName: '合成 委員長', approvalComment: '良い文面です。', canReschedule: true, attachments: [{ filename: 'card.pdf' }] });
    expect(actions(approved.json)).toEqual(['submitted', 'approved', 'scheduled']);
    for (const cookie of [chair.cookie, member.cookie]) {
      expect((await call('GET', '/api/mail/approvals', { cookie })).json).toMatchObject({ review: [], mine: [], scheduled: [{ id: asked.id, sendAt: wish }], done: [] });
    }
    expect((await call('GET', '/api/mail/status', { cookie: chair.cookie })).json.approvals).toEqual({ toReview: 0, returned: 0 });

    ctx.clock.now += 2 * HOUR - 1000;
    await rounds();
    expect(sent).toHaveLength(0);
    ctx.clock.now += 1000;
    await eventually(() => expect(stateOf(asked.id)).toBe('sent'));
    await rounds();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.to[0]).toBe(OUTSIDE);
    expect(sent[0]!.raw).toContain('card.pdf');
    const done = await read(member.cookie, asked.id);
    expect(done).toMatchObject({ state: 'sent', attachments: [], approvalComment: '良い文面です。' });
    expect(done.sentThreadId).toBeTruthy();
    expect(actions(done)).toEqual(['submitted', 'approved', 'scheduled', 'sent_on_time']);
    expect(mail.db.prepare('SELECT user_id, status FROM outgoing').all()).toEqual([{ user_id: member.id, status: 'sent' }]);
  });

  it('lets the reviewer choose another time than the author’s, give one where there was none, or send at once', async () => {
    const { chair, member } = await people();
    const wish = inMs(HOUR);
    const later = inMs(5 * HOUR);
    const first = (await submit(member.cookie, { sendAt: wish })).json;
    const second = (await submit(member.cookie)).json;
    const third = (await submit(member.cookie, { sendAt: wish })).json;
    expect((await act(chair.cookie, first.id, 'approve', { expectedVersion: 1, sendAt: later })).json).toMatchObject({ state: 'scheduled', sendAt: later, message: { sendAt: wish } });
    expect((await act(chair.cookie, second.id, 'approve', { expectedVersion: 1, sendAt: later })).json).toMatchObject({ state: 'scheduled', sendAt: later });
    expect((await act(chair.cookie, third.id, 'approve', { expectedVersion: 1, sendAt: null })).json.state).toBe('sent');
    ctx.clock.now += 2 * HOUR;
    await rounds();
    expect(sent).toHaveLength(1);
    ctx.clock.now += 3 * HOUR;
    await eventually(() => expect(sent).toHaveLength(3));
  });

  it('refuses a time that has passed, and an approval from a screen that does not know the author’s wish', async () => {
    const { chair, member } = await people();
    expect((await submit(member.cookie, { sendAt: inMs(-MINUTE) })).status).toBe(422);
    expect((await submit(member.cookie, { sendAt: '2027-01-01T00:00' })).status).toBe(400);
    const asked = (await submit(member.cookie, { sendAt: inMs(HOUR) })).json;
    expect((await act(chair.cookie, asked.id, 'approve', { expectedVersion: 1 })).status).toBe(409);
    ctx.clock.now += 2 * HOUR;
    // Waiting mail is never sent because its wished time came.
    await rounds();
    expect(sent).toHaveLength(0);
    expect((await act(chair.cookie, asked.id, 'approve', { expectedVersion: 1, sendAt: asked.sendAt })).status).toBe(422);
    expect(await read(chair.cookie, asked.id)).toMatchObject({ state: 'pending', version: 1 });
    // Without a wish an older screen approves as before.
    const plain = (await submit(member.cookie)).json;
    expect((await act(chair.cookie, plain.id, 'approve', { expectedVersion: 1 })).json.state).toBe('sent');
  });

  it('keeps the author’s wish when a reviewer changes the mail', async () => {
    const { chair, member } = await people();
    const wish = inMs(HOUR);
    const asked = (await submit(member.cookie, { sendAt: wish })).json;
    const m = message();
    const edited = await call('PATCH', `/api/mail/approvals/${asked.id}`, { cookie: chair.cookie, body: { expectedVersion: 1, to: m.to, cc: [], bcc: [], subject: '直した件名', body: m.body, replyTo: null, replyDue: null } });
    expect(edited.json).toMatchObject({ sendAt: wish, subject: '直した件名' });
  });
});

describe('a scheduled mail before it goes', () => {
  async function scheduled(ms = 2 * HOUR) {
    const { chair, member } = await people();
    const asked = (await submit(member.cookie, { sendAt: inMs(ms) }, [PDF])).json;
    const detail = (await act(chair.cookie, asked.id, 'approve', { expectedVersion: 1, sendAt: inMs(ms) })).json;
    return { chair, member, id: asked.id as string, version: detail.version as number };
  }

  it('gets another time from its author or a reviewer', async () => {
    const { chair, member, id, version } = await scheduled();
    const outsider = await signIn(OTHER, '21000003');
    const later = inMs(6 * HOUR);
    expect((await act(outsider.cookie, id, 'schedule', { expectedVersion: version, sendAt: later })).status).toBe(404);
    expect((await act(member.cookie, id, 'schedule', { expectedVersion: version, sendAt: inMs(-MINUTE) })).status).toBe(422);
    const moved = (await act(member.cookie, id, 'schedule', { expectedVersion: version, sendAt: later })).json;
    expect(moved).toMatchObject({ state: 'scheduled', sendAt: later });
    // Someone who read the earlier version has to look again.
    expect((await act(chair.cookie, id, 'schedule', { expectedVersion: version, sendAt: inMs(3 * HOUR) })).status).toBe(409);
    const again = (await act(chair.cookie, id, 'schedule', { expectedVersion: moved.version, sendAt: inMs(3 * HOUR) })).json;
    expect(actions(again)).toEqual(['submitted', 'approved', 'scheduled', 'rescheduled', 'rescheduled']);
    ctx.clock.now += 2 * HOUR;
    await rounds();
    expect(sent).toHaveLength(0);
    ctx.clock.now += HOUR;
    await eventually(() => expect(sent).toHaveLength(1));
  });

  it('is sent now when asked, and then never again at its time', async () => {
    const { member, id, version } = await scheduled();
    const now = (await act(member.cookie, id, 'schedule', { expectedVersion: version, sendAt: null })).json;
    expect(now.state).toBe('sent');
    expect(actions(now)).toEqual(['submitted', 'approved', 'scheduled', 'rescheduled', 'sent']);
    ctx.clock.now += 3 * HOUR;
    await rounds();
    expect(sent).toHaveLength(1);
  });

  it('goes back to the author who cancels it: they ask again, with its files, and it needs a new approval', async () => {
    const { chair, member, id, version } = await scheduled();
    const stopped = (await act(member.cookie, id, 'unschedule', { expectedVersion: version })).json;
    expect(stopped).toMatchObject({ state: 'stopped', attachments: [{ filename: 'card.pdf' }], decidedByName: null, approvalComment: null });
    ctx.clock.now += 3 * HOUR;
    await rounds();
    expect(sent).toHaveLength(0);
    expect((await call('GET', '/api/mail/approvals', { cookie: member.cookie })).json).toMatchObject({ mine: [{ id, state: 'stopped' }], scheduled: [] });
    const again = await call('PUT', `/api/mail/approvals/${id}`, { cookie: member.cookie, raw: form({ ...message(), note: '', expectedVersion: stopped.version, keepAttachments: [0], sendAt: inMs(HOUR) }) });
    expect(again.json).toMatchObject({ state: 'pending', attachments: [{ filename: 'card.pdf' }] });
    expect((await act(chair.cookie, id, 'approve', { expectedVersion: again.json.version, sendAt: null })).json.state).toBe('sent');
    expect(sent).toHaveLength(1);
  });

  it('goes back among the waiting ones when a reviewer cancels it, and the author is told', async () => {
    const { chair, member, id, version } = await scheduled();
    actors.set(chair.id, 'discord-1000000000000000001').set(member.id, 'discord-1000000000000000002');
    const back = (await act(chair.cookie, id, 'unschedule', { expectedVersion: version })).json;
    expect(back).toMatchObject({ state: 'pending', canReview: true, decidedByName: null });
    await eventually(() => expect(notices).toHaveLength(1));
    expect(notices[0]!.body.targetIds).toEqual(['discord-1000000000000000002']);
    expect(notices[0]!.body.text).toContain('取り消し、承認待ちに戻しました');
    ctx.clock.now += 3 * HOUR;
    await rounds();
    expect(sent).toHaveLength(0);
  });

  it('may be withdrawn after its author cancelled it', async () => {
    const { member, id, version } = await scheduled();
    const stopped = (await act(member.cookie, id, 'unschedule', { expectedVersion: version })).json;
    expect((await act(member.cookie, id, 'withdraw', { expectedVersion: stopped.version })).json.state).toBe('withdrawn');
    expect(mail.db.prepare('SELECT count(*) AS n FROM send_request_attachments').get()).toEqual({ n: 0 });
  });
});

describe('when its time comes', () => {
  async function approvedFor(ms: number, count = 1) {
    const { chair, member } = await people();
    const ids: string[] = [];
    for (let i = 0; i < count; i += 1) {
      const asked = (await submit(member.cookie, { subject: `合成の挨拶 ${i}` })).json;
      expect((await act(chair.cookie, asked.id, 'approve', { expectedVersion: 1, sendAt: inMs(ms) })).json.state).toBe('scheduled');
      ids.push(asked.id);
    }
    return { chair, member, ids };
  }

  it('sends every one of many mails of the same minute, each once', async () => {
    const { ids } = await approvedFor(HOUR, 40);
    ctx.clock.now += HOUR;
    await eventually(() => expect(ids.map(stateOf).every((s) => s === 'sent')).toBe(true));
    await rounds();
    expect(attempts).toBe(40);
    expect(new Set(sent.map((s) => /^Message-ID: (.+)$/im.exec(s.raw)?.[1])).size).toBe(40);
  }, 60_000);

  it('sends it after the app was down past its time, however late', async () => {
    const { ids } = await approvedFor(HOUR);
    await app.close();
    ctx.clock.now += 3 * 24 * HOUR;
    app = await start();
    await eventually(() => expect(stateOf(ids[0]!)).toBe('sent'));
    expect(sent).toHaveLength(1);
  });

  it('tries again while the mail server is away, and sends it once it is back', async () => {
    const { member, ids } = await approvedFor(HOUR);
    answers.push(new SmtpError('connect', null, 'no', 'メールサーバーに接続できませんでした。'), new SmtpError('sender', 421, 'no', 'メールサーバーが混み合っています。'));
    ctx.clock.now += HOUR;
    await eventually(() => expect(attempts).toBe(1));
    await rounds();
    // Not at once again: a minute later, then two.
    expect(attempts).toBe(1);
    expect(await read(member.cookie, ids[0]!)).toMatchObject({ state: 'scheduled', sendError: 'メールサーバーに接続できませんでした。' });
    ctx.clock.now += MINUTE;
    await eventually(() => expect(attempts).toBe(2));
    ctx.clock.now += MINUTE;
    await rounds();
    expect(attempts).toBe(2);
    ctx.clock.now += MINUTE;
    await eventually(() => expect(stateOf(ids[0]!)).toBe('sent'));
    expect(sent).toHaveLength(1);
    expect((await read(member.cookie, ids[0]!)).sendError).toBeNull();
  });

  it('keeps a mail scheduled while the mail server refuses the sign-in: that is not about this mail', async () => {
    const { chair, member, ids } = await approvedFor(HOUR);
    const waiting = async () => (await call('GET', '/api/mail/approvals', { cookie: chair.cookie })).json.scheduled;
    expect((await waiting())[0].delayed).toBeUndefined();
    answers.push(new SmtpError('auth', 535, 'no', 'メールサーバーにログインできませんでした。'));
    ctx.clock.now += HOUR;
    await eventually(async () => expect(await read(member.cookie, ids[0]!)).toMatchObject({ state: 'scheduled', sendError: 'メールサーバーにログインできませんでした。' }));
    // Seen before it goes: in the author's count, and in the row.
    expect((await call('GET', '/api/mail/status', { cookie: member.cookie })).json.approvals).toEqual({ toReview: 0, returned: 0, failed: 1 });
    expect(await waiting()).toMatchObject([{ id: ids[0], delayed: true }]);
    ctx.clock.now += MINUTE;
    await eventually(() => expect(stateOf(ids[0]!)).toBe('sent'));
    expect((await call('GET', '/api/mail/status', { cookie: member.cookie })).json.approvals).toEqual({ toReview: 0, returned: 0 });
  });

  it('sends a mail with a reply deadline although that day has passed meanwhile', async () => {
    const { chair, member } = await people();
    await grant(chair.cookie, { userId: member.id, mailboxId: 'sponsorship', edit: true });
    const day = (ms: number) => new Date(ctx.clock.now + ms + 9 * HOUR).toISOString().slice(0, 10);
    // Checked against the day it is to be sent.
    const early = await submit(member.cookie, { sendAt: inMs(72 * HOUR), replyDue: day(24 * HOUR) });
    expect(early.status).toBe(422);
    const asked = (await submit(member.cookie, { sendAt: inMs(HOUR), replyDue: day(48 * HOUR) })).json;
    expect((await act(chair.cookie, asked.id, 'approve', { expectedVersion: 1, sendAt: inMs(HOUR) })).json.state).toBe('scheduled');
    await app.close();
    ctx.clock.now += 5 * 24 * HOUR;
    app = await start();
    await eventually(() => expect(stateOf(asked.id)).toBe('sent'));
    expect(sent).toHaveLength(1);
  });

  it('waits for the mail being handed over when the app closes, and keeps that it was sent', async () => {
    const { ids } = await approvedFor(HOUR, 2);
    await app.close();
    app = await start();
    // As runtime.ts does it: the store closes with the app, in a hook added after the routes.
    app.addHook('onClose', async () => mail.close());
    let answer = () => {};
    answering = new Promise((resolve) => {
      answer = resolve;
    });
    ctx.clock.now += HOUR;
    await eventually(() => expect(attempts).toBe(1));
    const closing = app.close();
    await rounds();
    answer();
    await closing;
    mail = new MailboxStore(config.dataDir);
    // One is known as sent; the other was not begun.
    expect(ids.map(stateOf).sort()).toEqual(['scheduled', 'sent']);
    expect(attempts).toBe(1);
    app = await start();
    await eventually(() => expect(ids.map(stateOf)).toEqual(['sent', 'sent']));
    expect(attempts).toBe(2);
  });

  it('puts a mail refused for good back among the waiting ones and tells its author and its reviewer; the others still go', async () => {
    const { chair, member, ids } = await approvedFor(HOUR, 3);
    actors.set(chair.id, 'discord-1000000000000000001').set(member.id, 'discord-1000000000000000002');
    answers.push(new SmtpError('recipient', 550, 'no', 'メールサーバーが宛先を受け付けませんでした。'));
    ctx.clock.now += HOUR;
    await eventually(() => expect(sent).toHaveLength(2));
    const id = ids.find((i) => stateOf(i) !== 'sent')!;
    const failed = await read(chair.cookie, id);
    expect(failed).toMatchObject({ state: 'pending', canReview: true, sendError: 'メールサーバーが宛先を受け付けませんでした。' });
    expect(actions(failed)).toEqual(['submitted', 'approved', 'scheduled', 'send_failed']);
    await eventually(() => expect(notices).toHaveLength(1));
    expect([...notices[0]!.body.targetIds].sort()).toEqual(['discord-1000000000000000001', 'discord-1000000000000000002']);
    expect(notices[0]!.body.text).toContain('送信できませんでした');
    expect(JSON.stringify(notices)).not.toContain(OUTSIDE);
    ctx.clock.now += HOUR;
    await rounds();
    expect(attempts).toBe(3);
    // Approved again, it goes.
    expect((await act(chair.cookie, id, 'approve', { expectedVersion: failed.version, sendAt: null })).json).toMatchObject({ state: 'sent', sendError: null });
  });

  it('never sends again after the connection was cut, and tells both', async () => {
    const { chair, member, ids } = await approvedFor(HOUR);
    actors.set(chair.id, 'discord-1000000000000000001').set(member.id, 'discord-1000000000000000002');
    answers.push(new SmtpError('data', null, 'unknown', '送信の途中で接続が切れました。'));
    ctx.clock.now += HOUR;
    await eventually(() => expect(stateOf(ids[0]!)).toBe('unknown'));
    ctx.clock.now += HOUR;
    await rounds();
    expect(attempts).toBe(1);
    await eventually(() => expect(notices).toHaveLength(1));
    expect(notices[0]!.body.text).toContain('再送信せず');
  });

  it('does not send for an author who left the committee: the reviewers have it again', async () => {
    const { chair, member, ids } = await approvedFor(HOUR);
    ctx.host.members.get(MEMBER)!.active = false;
    ctx.clock.now += 50 * MINUTE;
    await eventually(async () => expect((await call('GET', '/api/mail/status', { cookie: member.cookie })).status).toBe(401));
    ctx.clock.now += 10 * MINUTE;
    await eventually(() => expect(stateOf(ids[0]!)).toBe('pending'));
    expect(attempts).toBe(0);
    expect((await read(chair.cookie, ids[0]!)).sendError).toContain('書いた人のアカウント');
  });

  it('takes up mail that was being handed over when the app stopped: only what surely did not go is sent', async () => {
    const { ids } = await approvedFor(HOUR, 3);
    await app.close();
    const at = inMs(HOUR);
    mail.db.prepare("UPDATE send_requests SET state='sending', updated_at=?").run(at);
    // One was being handed over (it may have gone), one was accepted before the stop, one had not begun.
    const token = (id: string) => (mail.db.prepare('SELECT send_token FROM send_requests WHERE id=?').get(id) as { send_token: string }).send_token;
    const columns = (mail.db.prepare('PRAGMA table_info(outgoing)').all() as { name: string; notnull: number; dflt_value: string | null; type: string; pk: number }[]).filter((c) => c.notnull && c.dflt_value === null && !c.pk);
    const put = (id: string, status: string) => {
      const values: Record<string, string | number> = Object.fromEntries(columns.map((c) => [c.name, c.type === 'INTEGER' ? 1 : '']));
      Object.assign(values, { client_token: token(id), status, created_at: at });
      const names = Object.keys(values);
      const pk = (mail.db.prepare('PRAGMA table_info(outgoing)').all() as { name: string; pk: number; type: string }[]).find((c) => c.pk);
      if (pk && pk.type !== 'INTEGER') {
        names.push(pk.name);
        values[pk.name] = `og_${id}`;
      }
      mail.db.prepare(`INSERT INTO outgoing (${names.join(',')}) VALUES (${names.map(() => '?').join(',')})`).run(...names.map((n) => values[n]!));
    };
    put(ids[0]!, 'sending');
    put(ids[1]!, 'sent');
    ctx.clock.now += HOUR + 5 * MINUTE;
    app = await start();
    await rounds();
    // For ten minutes it may still be on its way.
    expect(ids.map(stateOf)).toEqual(['sending', 'sending', 'sending']);
    ctx.clock.now += 6 * MINUTE;
    await eventually(() => expect(ids.map(stateOf)).toEqual(['unknown', 'sent', 'sent']));
    expect(sent).toHaveLength(1);
  });
});

describe('mail that needs no approval', () => {
  it('is kept until its time, read by its author alone', async () => {
    const { chair, member } = await sender();
    const at = inMs(HOUR);
    const m = message({ sendAt: at });
    const kept = await call('POST', '/api/mail/send', { cookie: member.cookie, raw: form(m, [PDF]) });
    expect(kept.json).toMatchObject({ status: 'scheduled', sendAt: at });
    const id = kept.json.requestId as string;
    // The same form again (its answer was lost): the same mail, not a second one.
    expect((await call('POST', '/api/mail/send', { cookie: member.cookie, raw: form(m, [PDF]) })).json).toEqual(kept.json);
    expect(await read(member.cookie, id)).toMatchObject({ state: 'scheduled', direct: true, canReschedule: true, decidedByName: null });
    expect((await call('GET', `/api/mail/approvals/${id}`, { cookie: chair.cookie })).status).toBe(404);
    expect((await call('GET', '/api/mail/approvals', { cookie: chair.cookie })).json.scheduled).toEqual([]);
    ctx.clock.now += HOUR;
    await eventually(() => expect(stateOf(id)).toBe('sent'));
    expect(sent).toHaveLength(1);
    expect((await call('POST', '/api/mail/send', { cookie: member.cookie, raw: form(m, [PDF]) })).status).toBe(200);
    expect(sent).toHaveLength(1);
  });

  it('is changed and scheduled again, or sent at once, after its author cancelled it; without the right it asks', async () => {
    const { chair, member } = await sender();
    const id = (await send(member.cookie, { sendAt: inMs(HOUR) }, [PDF])).json.requestId as string;
    const put = (version: number, changes: Record<string, unknown>) => call('PUT', `/api/mail/approvals/${id}`, { cookie: member.cookie, raw: form({ ...message(), note: '', expectedVersion: version, keepAttachments: [0], ...changes }) });
    const stop = async () => (await act(member.cookie, id, 'unschedule', { expectedVersion: (await read(member.cookie, id)).version })).json;
    let stopped = await stop();
    expect(stopped).toMatchObject({ state: 'stopped', direct: true });
    expect((await put(stopped.version, { sendAt: inMs(2 * HOUR), subject: '直した件名' })).json).toMatchObject({ state: 'scheduled', subject: '直した件名', sendAt: inMs(2 * HOUR), attachments: [{ filename: 'card.pdf' }] });
    stopped = await stop();
    expect((await put(stopped.version, {})).json).toMatchObject({ state: 'sent' });
    expect(sent).toHaveLength(1);
    // The right was taken away meanwhile: the same mail then waits for a reviewer.
    const other = (await send(member.cookie, { sendAt: inMs(HOUR) })).json.requestId as string;
    const halted = (await act(member.cookie, other, 'unschedule', { expectedVersion: 1 })).json;
    await grant(chair.cookie, { userId: member.id, mailboxId: 'sponsorship', send: false });
    const asked = await call('PUT', `/api/mail/approvals/${other}`, { cookie: member.cookie, raw: form({ ...message(), note: '', expectedVersion: halted.version }) });
    expect(asked.json).toMatchObject({ state: 'pending' });
    expect(asked.json.direct).toBeUndefined();
    expect((await call('GET', '/api/mail/status', { cookie: chair.cookie })).json.approvals).toEqual({ toReview: 1, returned: 0 });
  });

  it('says that it was not sent when the same form is pressed again after the mail server refused it', async () => {
    const { member } = await sender();
    const id = (await send(member.cookie, { sendAt: inMs(HOUR) }, [PDF])).json.requestId as string;
    const stopped = (await act(member.cookie, id, 'unschedule', { expectedVersion: 1 })).json;
    const again = { ...message(), note: '', expectedVersion: stopped.version, keepAttachments: [0] };
    const put = (body: Record<string, unknown>) => call('PUT', `/api/mail/approvals/${id}`, { cookie: member.cookie, raw: form(body) });
    answers.push(new SmtpError('recipient', 550, 'no', 'メールサーバーが宛先を受け付けませんでした。'));
    expect((await put(again)).status).toBe(502);
    const refused = await put(again);
    expect(refused.status).toBe(409);
    expect(refused.json.message).toContain('未送信');
    expect(attempts).toBe(1);
    // Opened again from the list, it goes with its files.
    const kept = await read(member.cookie, id);
    expect(kept).toMatchObject({ state: 'stopped', attachments: [{ idx: 0, filename: 'card.pdf' }] });
    expect((await put({ ...again, clientToken: message().clientToken, expectedVersion: kept.version })).json).toMatchObject({ state: 'sent' });
    expect(attempts).toBe(2);
    // The first form of a mail cancelled since does not say it is scheduled.
    const m = message({ sendAt: inMs(HOUR) });
    const other = (await call('POST', '/api/mail/send', { cookie: member.cookie, raw: form(m) })).json.requestId as string;
    await act(member.cookie, other, 'unschedule', { expectedVersion: 1 });
    expect((await call('POST', '/api/mail/send', { cookie: member.cookie, raw: form(m) })).status).toBe(409);
  });

  it('goes to BCC only with the From address in To, shown to its author before it is sent', async () => {
    const { member } = await sender();
    const id = (await send(member.cookie, { sendAt: inMs(HOUR), to: [], bcc: [OUTSIDE] })).json.requestId as string;
    const kept = await read(member.cookie, id);
    expect(kept.message.to).toHaveLength(1);
    expect(kept.message).toMatchObject({ to: [expect.stringMatching(/^sponsor/)], bcc: [OUTSIDE] });
    ctx.clock.now += HOUR;
    await eventually(() => expect(stateOf(id)).toBe('sent'));
    expect(sent[0]!.to).toEqual(expect.arrayContaining([kept.message.to[0], OUTSIDE]));
  });

  it('shows the last time it was scheduled for when its author cancels it', async () => {
    const { member } = await sender();
    const id = (await send(member.cookie, { sendAt: inMs(HOUR) })).json.requestId as string;
    const moved = (await act(member.cookie, id, 'schedule', { expectedVersion: 1, sendAt: inMs(3 * HOUR) })).json;
    expect((await act(member.cookie, id, 'unschedule', { expectedVersion: moved.version })).json).toMatchObject({ state: 'stopped', sendAt: inMs(3 * HOUR), message: { sendAt: inMs(3 * HOUR) } });
  });

  it('is not sent when the right to send was taken away before its time: its author is told', async () => {
    const { chair, member } = await sender();
    actors.set(member.id, 'discord-1000000000000000002');
    const id = (await send(member.cookie, { sendAt: inMs(HOUR) })).json.requestId as string;
    await grant(chair.cookie, { userId: member.id, mailboxId: 'sponsorship', send: false });
    ctx.clock.now += HOUR;
    await eventually(() => expect(stateOf(id)).toBe('stopped'));
    expect(attempts).toBe(0);
    expect((await call('GET', '/api/mail/status', { cookie: member.cookie })).json.approvals).toEqual({ toReview: 0, returned: 0, failed: 1 });
    const detail = await read(member.cookie, id);
    expect(detail.sendError).toBeTruthy();
    await eventually(() => expect(notices).toHaveLength(1));
    expect(notices[0]!.body.targetIds).toEqual(['discord-1000000000000000002']);
    // Withdrawn, it no longer counts.
    await act(member.cookie, id, 'withdraw', { expectedVersion: detail.version });
    expect((await call('GET', '/api/mail/status', { cookie: member.cookie })).json.approvals).toEqual({ toReview: 0, returned: 0 });
  });

  it('refuses a mailbox the person cannot send from, and a time that has passed', async () => {
    const { member } = await people();
    expect((await send(member.cookie, { sendAt: inMs(HOUR) })).status).toBe(403);
    expect((await send(member.cookie, { sendAt: inMs(HOUR), mailboxId: 'contact' })).status).toBe(403);
    const chair = await call('POST', '/api/auth/login', { body: { loginId: '21000001', password: PASSWORD } });
    await grant(cookieOf(chair.headers['set-cookie']), { userId: member.id, mailboxId: 'sponsorship', send: true });
    expect((await send(member.cookie, { sendAt: inMs(-MINUTE) })).status).toBe(422);
    expect((await send(member.cookie, { sendAt: inMs(HOUR), to: [] })).status).toBe(422);
    expect(mail.db.prepare('SELECT count(*) AS n FROM send_requests').get()).toEqual({ n: 0 });
    expect(sent).toHaveLength(0);
  });
});
