import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AvailabilityStore } from '../../src/server/availability/store.js';
import { FreeBusyError, type CalendarFreeBusy, type FreeBusySource } from '../../src/server/availability/google.js';
import { NameRoster } from '../../src/server/discord-auth/names.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp } from '../../src/server/http/app.js';
import { CommitteeAddresses } from '../../src/server/mailbox/addresses.js';
import { SIGN_IN_MAIL_SUBJECT } from '../../src/server/mailbox/restricted.js';
import { MailboxStore } from '../../src/server/mailbox/store.js';
import { MinutesStore, newMeetingId } from '../../src/server/minutes/store.js';
import { FeatureStatusBoard } from '../../src/server/ops/feature-status.js';
import { FEATURE_SETTINGS_FILE, FeatureSettings } from '../../src/server/ops/feature-settings.js';
import { WatchService } from '../../src/server/ops/watch.js';
import type { MinutesDraft } from '../../src/shared/minutes.js';
import { CHAIR, makeSetters, MEMBER, OTHER, PASSWORD, register, ROLE_GENERAL_AFFAIRS, ROLE_PLANNING, setup } from '../discord-auth/helpers.js';
import { seedState, TEST_HOST, TEST_PORT } from '../helpers.js';
import { CONTACT, ingest, rawMail, testMailboxConfig } from '../mailbox/helpers.js';

// 設定 › 機能の設定 (2026-12-11) over HTTP: the access administrators see and change the values (404 for the others), a
// value looser than the file's is refused (422), a stale version is 409, a sender added hides that sender's mail from
// the members at once (the mail already kept too), fewer days for the recordings say first how many go and change the
// consent text, the calendar check answers in words, and a broken file shows on 期限と見張り. Synthetic data only.

const DAY = 86_400_000;
const ORIGIN = `http://${TEST_HOST}`;

let dir: string;
let ctx: ReturnType<typeof setup>;
let app: FastifyInstance;
let mail: MailboxStore;
let minutes: MinutesStore;
let availabilityStore: AvailabilityStore;
let settings: FeatureSettings;
let key: Buffer;
let calendars: Map<string, CalendarFreeBusy>;
let failure: FreeBusyError | null;
/** The stores a test opened, closed after it. */
const closing: (() => void)[] = [];

/** Google, as the tests answer it. */
const source: FreeBusySource = {
  async query(ids) {
    if (failure) throw failure;
    return new Map(ids.map((id) => [id, calendars.get(id) ?? { kind: 'not_shared' }]));
  },
};

const emptyDraft: MinutesDraft = { summary: '', topics: [], decisions: [], todos: [], carryOver: [], unclear: [] };

/** One meeting confirmed `daysAgo` days before the test clock, its audio still kept. */
function confirmedMeeting(daysAgo: number): string {
  const at = new Date(ctx.clock.now - daysAgo * DAY).toISOString();
  const id = newMeetingId();
  minutes.create(id, { title: '合成の役員会', heldOn: '2026-11-02', visibility: 'members', viewers: [], audioExt: 'webm', audioBytes: 10, audioSha256: 'a'.repeat(64) }, 'u1', at);
  const t = minutes.claim(['transcribe'], Date.parse(at), at)!;
  minutes.completeTranscript(id, t.leaseToken, { segments: [{ start: 0, end: 2, text: '合成の発言です。' }], durationSec: 2, model: 'large-v3' }, at);
  const s = minutes.claim(['summarize'], Date.parse(at), at)!;
  minutes.completeDraft(id, s.leaseToken, emptyDraft, '# 合成\n', at);
  minutes.confirm(id, minutes.get(id)!.version, '', 'u1', at);
  return id;
}

async function build(o: { line?: { monthlyLimit: number; allowGroups: boolean } | null; restricted?: string[]; availability?: boolean } = {}) {
  key = randomBytes(32);
  const base = testMailboxConfig(path.join(dir, 'mail'), { restrictedSenderDomains: o.restricted ?? ['bank.example.jp'] }, key);
  const config = { ...base, minutes: { workerKey: randomBytes(32), audioRetentionDays: 14, dataDir: base.dataDir } };
  mkdirSync(config.dataDir, { recursive: true });
  settings = new FeatureSettings(config.dataDir, {
    line: o.line === undefined ? { monthlyLimit: 200, allowGroups: true } : o.line,
    minutes: { audioRetentionDays: 14 },
    restrictedSenderDomains: config.restrictedSenderDomains,
    ownDomains: ['committee.example', 'committee-alias.example'],
  });
  mail = new MailboxStore(config.dataDir, settings.effective().restrictedSenderDomains);
  settings.onChange((e) => mail.setSignInSenders(e.restrictedSenderDomains));
  minutes = new MinutesStore(config.dataDir);
  availabilityStore = new AvailabilityStore(dir);
  const opened = [mail, minutes, availabilityStore];
  closing.push(() => opened.forEach((s) => s.close()));
  const features = new FeatureStatusBoard([{ key: 'minutes', state: 'read', reason: null }], new Date(ctx.clock.now).toISOString());
  const watch = new WatchService({ dir: config.dataDir, features, featureSettings: settings, tlsTargets: [], backupDir: path.join(dir, 'backups'), link: null, now: () => ctx.clock.now });
  app = await buildApp({
    store: new StateStore({ ...(await seedState()), users: [], grants: [] }, null),
    listenPort: TEST_PORT,
    staticDir: dir,
    clock: () => new Date(ctx.clock.now).toISOString(),
    auth: { mode: 'discord', publicOrigin: 'https://app.example.invalid', publicHost: 'app.example.invalid', trustedProxies: new Set() },
    discord: { service: ctx.service, store: ctx.store, config: ctx.config, names: new NameRoster(path.join(dir, 'names.json')), publicOrigin: null, publicHost: null, trustedProxies: new Set() },
    mailbox: { store: mail, config, addresses: new CommitteeAddresses(config.mailboxes, config.domainAliases), minutes, settings, features },
    featureSettings: settings,
    watch,
    ...(o.availability === false ? {} : { availability: { store: availabilityStore, source, serviceAccount: 'iyakusai-test@synthetic-project.iam.gserviceaccount.com', refreshMinutes: 15, horizonDays: 42, autoRefresh: false } }),
  });
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-feature-settings-http-'));
  writeFileSync(path.join(dir, 'names.json'), JSON.stringify({ version: 1, names: { [CHAIR]: '合成 委員長', [MEMBER]: '合成 総務', [OTHER]: '合成 企画' } }));
  ctx = setup();
  calendars = new Map();
  failure = null;
});
afterEach(async () => {
  await app?.close();
  for (const close of closing.splice(0)) close();
  rmSync(dir, { recursive: true, force: true });
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Res = { status: number; json: any };

async function call(cookie: string, method: 'GET' | 'PUT' | 'POST', url: string, body?: unknown): Promise<Res> {
  const res = await app.inject({
    method,
    url,
    headers: { host: TEST_HOST, cookie, ...(method !== 'GET' ? { origin: ORIGIN, 'x-smm-csrf': '1' } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { payload: JSON.stringify(body) } : {}),
  });
  let json: unknown = null;
  try {
    json = res.json();
  } catch {
    // not JSON
  }
  return { status: res.statusCode, json };
}

const cookieOf = (setCookie: string | string[] | undefined) => String(Array.isArray(setCookie) ? setCookie[0] : setCookie).split(';')[0]!;

async function signIn(uid: string, studentId: string, roles: string[] = []): Promise<string> {
  await register(ctx, uid, studentId, roles);
  const res = await app.inject({ method: 'POST', url: '/api/auth/login', headers: { host: TEST_HOST, origin: ORIGIN, 'x-smm-csrf': '1', 'content-type': 'application/json' }, payload: JSON.stringify({ loginId: studentId, password: PASSWORD }) });
  expect(res.statusCode).toBe(200);
  return cookieOf(res.headers['set-cookie']);
}

/** The chair (a master administrator), an access administrator who is not a master, and a member. */
async function people() {
  const chair = await signIn(CHAIR, '21000001');
  const setter = await signIn(MEMBER, '21000002', [ROLE_GENERAL_AFFAIRS]);
  makeSetters(ctx, MEMBER);
  const member = await signIn(OTHER, '21000003', [ROLE_PLANNING]);
  return { chair, setter, member };
}

describe('who', () => {
  it('the access administrators see and change it; everyone else is answered 404', async () => {
    await build();
    const { chair, setter, member } = await people();
    const seen = await call(chair, 'GET', '/api/feature-settings');
    expect(seen.status).toBe(200);
    expect(seen.json).toMatchObject({
      version: 0,
      canEdit: true,
      unreadable: null,
      line: { monthlyLimit: { source: 'file', value: 200, file: 200, saved: null }, groups: { source: 'file', allowed: true, file: true } },
      minutes: { retention: { source: 'file', value: 14, file: 14, min: 1, max: 14 } },
      restrictedSenders: { file: ['bank.example.jp'], added: [], own: ['committee.example', 'committee-alias.example'] },
      availability: { serviceAccount: 'iyakusai-test@synthetic-project.iam.gserviceaccount.com' },
      history: [],
    });
    // An access administrator who is not a master changes them too (the chair's choice, 2026-12-12).
    expect((await call(setter, 'GET', '/api/feature-settings')).json.canEdit).toBe(true);
    expect((await call(setter, 'PUT', '/api/feature-settings/line-monthly-limit', { value: 150, expectedVersion: 0 })).status).toBe(200);
    expect((await call(member, 'GET', '/api/feature-settings')).status).toBe(404);
    expect((await call(member, 'PUT', '/api/feature-settings/line-monthly-limit', { value: 100, expectedVersion: 1 })).status).toBe(404);
    expect((await call(member, 'POST', '/api/feature-settings/restricted-senders', { domain: 'pay.example.net', expectedVersion: 1 })).status).toBe(404);
    expect((await call(member, 'POST', '/api/feature-settings/availability-check', { calendarId: 'someone@example.com' })).status).toBe(404);
    expect((await call(member, 'GET', '/api/feature-settings/restricted-senders/preview?domain=pay.example.net')).status).toBe(404);
    const after = (await call(chair, 'GET', '/api/feature-settings')).json;
    expect(after.line.monthlyLimit).toMatchObject({ source: 'saved', value: 150, saved: 150, updatedByName: '合成 総務' });
    expect(after.history).toEqual([{ at: expect.any(String), actorName: '合成 総務', item: 'lineMonthlyLimit', before: '200', after: '150', reset: false }]);
  });

  it('does not exist without the settings (no mail configuration)', async () => {
    ctx = setup();
    app = await buildApp({
      store: new StateStore({ ...(await seedState()), users: [], grants: [] }, null),
      listenPort: TEST_PORT,
      clock: () => new Date(ctx.clock.now).toISOString(),
      auth: { mode: 'discord', publicOrigin: 'https://app.example.invalid', publicHost: 'app.example.invalid', trustedProxies: new Set() },
      discord: { service: ctx.service, store: ctx.store, config: ctx.config, names: new NameRoster(path.join(dir, 'names.json')), publicOrigin: null, publicHost: null, trustedProxies: new Set() },
    });
    const chair = await signIn(CHAIR, '21000001');
    expect((await call(chair, 'GET', '/api/feature-settings')).status).toBe(404);
  });
});

describe('saving', () => {
  it('refuses a value that cannot be (422), recordings kept longer than the file says (422) and a stale version (409), and writes nothing then', async () => {
    await build();
    const { chair } = await people();
    const refused = await call(chair, 'PUT', '/api/feature-settings/line-monthly-limit', { value: 0, expectedVersion: 0 });
    expect(refused.status).toBe(422);
    expect(refused.json.message).toMatch(/1〜100,000 通/);
    expect((await call(chair, 'PUT', '/api/feature-settings/minutes-retention', { value: 30, expectedVersion: 0 })).status).toBe(422);
    expect((await call(chair, 'PUT', '/api/feature-settings/line-monthly-limit', { value: '100', expectedVersion: 0 })).status).toBe(400);
    expect((await call(chair, 'PUT', '/api/feature-settings/line-monthly-limit', { value: 100, expectedVersion: 3 })).status).toBe(409);
    expect(settings.state().version).toBe(0);
  });

  it('raises the monthly limit above the file, and goes back to it', async () => {
    await build();
    const { chair } = await people();
    const raised = await call(chair, 'PUT', '/api/feature-settings/line-monthly-limit', { value: 5000, expectedVersion: 0 });
    expect(raised.status).toBe(200);
    expect(raised.json.line.monthlyLimit).toMatchObject({ source: 'saved', value: 5000, file: 200, saved: 5000 });
    expect(settings.effective().line?.monthlyLimit).toBe(5000);
    expect((await call(chair, 'PUT', '/api/feature-settings/line-monthly-limit', { value: null, expectedVersion: 1 })).json.line.monthlyLimit).toMatchObject({ source: 'file', value: 200 });
  });

  it('stops sending to groups, and allows it again', async () => {
    await build();
    const { chair } = await people();
    const stopped = await call(chair, 'PUT', '/api/feature-settings/line-groups', { stopped: true, expectedVersion: 0 });
    expect(stopped.status).toBe(200);
    expect(stopped.json.line.groups).toMatchObject({ source: 'saved', allowed: false, file: true, updatedByName: '合成 委員長' });
    expect(settings.effective().line?.allowGroups).toBe(false);
    const back = await call(chair, 'PUT', '/api/feature-settings/line-groups', { stopped: false, expectedVersion: 1 });
    expect(back.json.line.groups).toMatchObject({ source: 'file', allowed: true });
    expect(back.json.history[0]).toMatchObject({ item: 'lineGroupSending', before: 'stopped', after: 'allowed', reset: true });
  });

  it('allows group sending that line.json stops, and stops it again', async () => {
    await build({ line: { monthlyLimit: 200, allowGroups: false } });
    const { chair } = await people();
    expect((await call(chair, 'GET', '/api/feature-settings')).json.line.groups).toMatchObject({ allowed: false, file: false, source: 'file' });
    // As it is already: nothing is saved.
    expect((await call(chair, 'PUT', '/api/feature-settings/line-groups', { stopped: true, expectedVersion: 0 })).json.version).toBe(0);
    const allowed = await call(chair, 'PUT', '/api/feature-settings/line-groups', { stopped: false, expectedVersion: 0 });
    expect(allowed.status).toBe(200);
    expect(allowed.json.line.groups).toMatchObject({ allowed: true, file: false, source: 'saved', updatedByName: '合成 委員長' });
    expect(settings.effective().line?.allowGroups).toBe(true);
    const stopped = await call(chair, 'PUT', '/api/feature-settings/line-groups', { stopped: true, expectedVersion: 1 });
    expect(stopped.json.line.groups).toMatchObject({ allowed: false, file: false, source: 'file' });
    expect(stopped.json.history.map((h: { before: string; after: string }) => [h.before, h.after])).toEqual([['allowed', 'stopped'], ['stopped', 'allowed']]);
  });

  it('has no LINE part without sending (404 for its saves)', async () => {
    await build({ line: null });
    const { chair } = await people();
    expect((await call(chair, 'GET', '/api/feature-settings')).json.line).toBeNull();
    expect((await call(chair, 'PUT', '/api/feature-settings/line-monthly-limit', { value: 10, expectedVersion: 0 })).status).toBe(404);
  });
});

describe('the senders shown to the access administrators only', () => {
  it('says how much mail a sender would hide, then hides it from the members at once, the mail already kept included', async () => {
    await build();
    const { chair, member } = await people();
    await ingest(app, key, TEST_HOST, rawMail({ messageId: 'pay@mail.pay.example.net', from: '"合成決済" <notice@mail.pay.example.net>', to: CONTACT, subject: 'ご利用明細のお知らせ' }), { now: ctx.clock.now });
    await ingest(app, key, TEST_HOST, rawMail({ messageId: 'other@partner.example', to: CONTACT, subject: '見積書の送付' }), { now: ctx.clock.now });
    const subjects = async (cookie: string) => ((await call(cookie, 'GET', '/api/inbox')).json.items as { subject: string }[]).map((t) => t.subject).sort();
    expect(await subjects(member)).toEqual(['ご利用明細のお知らせ', '見積書の送付'].sort());

    const preview = await call(chair, 'GET', '/api/feature-settings/restricted-senders/preview?domain=%40Pay.Example.NET');
    expect(preview.json).toEqual({ domain: 'pay.example.net', problem: null, messages: 1 });
    expect((await call(chair, 'GET', '/api/feature-settings/restricted-senders/preview?domain=committee.example')).json.problem).toMatch(/委員会のドメイン/);
    expect((await call(chair, 'GET', '/api/feature-settings/restricted-senders/preview?domain=gmail.com')).json).toMatchObject({ problem: expect.stringMatching(/個人/), messages: 0 });

    const added = await call(chair, 'POST', '/api/feature-settings/restricted-senders', { domain: 'pay.example.net', expectedVersion: 0 });
    expect(added.status).toBe(200);
    expect(added.json.restrictedSenders).toMatchObject({ file: ['bank.example.jp'], added: ['pay.example.net'], updatedByName: '合成 委員長' });
    expect(await subjects(member)).toEqual([SIGN_IN_MAIL_SUBJECT, '見積書の送付'].sort());
    expect(await subjects(chair)).toEqual(['ご利用明細のお知らせ', '見積書の送付'].sort());
    // Searching does not find it for members either.
    expect((await call(member, 'GET', '/api/inbox?q=%E6%98%8E%E7%B4%B0')).json.total).toBe(0);

    // The file's cannot be added again, nor removed from the screen.
    expect((await call(chair, 'POST', '/api/feature-settings/restricted-senders', { domain: 'bank.example.jp', expectedVersion: 1 })).status).toBe(422);
    expect((await call(chair, 'POST', '/api/feature-settings/restricted-senders', { domain: 'committee.example', expectedVersion: 1 })).status).toBe(422);
    expect(JSON.parse(readFileSync(path.join(dir, 'mail', FEATURE_SETTINGS_FILE), 'utf8')).restrictedSenderDomains.added).toEqual(['pay.example.net']);
    expect((await call(chair, 'POST', '/api/feature-settings/restricted-senders/remove', { domain: 'bank.example.jp', expectedVersion: 1 })).json.message).toMatch(/設定ファイル/);
    expect((await call(member, 'POST', '/api/feature-settings/restricted-senders/remove', { domain: 'pay.example.net', expectedVersion: 1 })).status).toBe(404);

    // One added here can be removed: the members see its mail again at once.
    const removed = await call(chair, 'POST', '/api/feature-settings/restricted-senders/remove', { domain: 'pay.example.net', expectedVersion: 1 });
    expect(removed.status).toBe(200);
    expect(removed.json.restrictedSenders).toMatchObject({ file: ['bank.example.jp'], added: [] });
    expect(removed.json.history[0]).toMatchObject({ item: 'restrictedSenderDomains', before: 'pay.example.net', after: null });
    expect(await subjects(member)).toEqual(['ご利用明細のお知らせ', '見積書の送付'].sort());
  });
});

describe('the days the recordings are kept', () => {
  it('say how many recordings fewer days remove, and change what the recording screen says', async () => {
    await build();
    const { chair, member } = await people();
    confirmedMeeting(10);
    confirmedMeeting(3);
    expect((await call(chair, 'GET', '/api/feature-settings/minutes-retention/preview?days=7')).json).toEqual({ days: 7, deleted: 1 });
    expect((await call(chair, 'GET', '/api/feature-settings/minutes-retention/preview?days=2')).json).toEqual({ days: 2, deleted: 2 });
    expect((await call(chair, 'GET', '/api/feature-settings/minutes-retention/preview?days=15')).status).toBe(422);
    expect((await call(member, 'GET', '/api/feature-settings/minutes-retention/preview?days=7')).status).toBe(404);

    const before = (await call(member, 'GET', '/api/minutes/meta')).json;
    expect(before).toMatchObject({ audioRetentionDays: 14, consentText: expect.stringContaining('確定から14日で消します') });
    expect((await call(chair, 'PUT', '/api/feature-settings/minutes-retention', { value: 7, expectedVersion: 0 })).status).toBe(200);
    expect((await call(member, 'GET', '/api/minutes/meta')).json).toMatchObject({ audioRetentionDays: 7, consentText: expect.stringContaining('確定から7日で消します') });
    expect((await call(chair, 'PUT', '/api/feature-settings/minutes-retention', { value: null, expectedVersion: 1 })).json.minutes.retention).toMatchObject({ source: 'file', value: 14 });
  });

  it('are what the deletion uses: fewer days remove the older recordings at the next run (here the start)', async () => {
    await build();
    const { chair } = await people();
    const older = confirmedMeeting(10);
    const newer = confirmedMeeting(3);
    expect((await call(chair, 'PUT', '/api/feature-settings/minutes-retention', { value: 7, expectedVersion: 0 })).status).toBe(200);
    // The run every hour reads the same days; a new start runs it at once.
    await app.close();
    await build();
    expect(minutes.get(older)?.audioDeletedAt).not.toBeNull();
    expect(minutes.get(newer)?.audioDeletedAt).toBeNull();
  });
});

describe('the calendar check', () => {
  it('asks Google once and answers in words, never the times', async () => {
    await build();
    const { chair, setter } = await people();
    calendars.set('member@example.com', { kind: 'ok', busy: [{ start: ctx.clock.now, end: ctx.clock.now + 3_600_000 }] });
    const ok = await call(chair, 'POST', '/api/feature-settings/availability-check', { calendarId: ' Member@Example.com ' });
    expect(ok.json).toEqual({ outcome: 'ok', busyCount: 1, message: expect.stringMatching(/1 件/), serviceAccount: 'iyakusai-test@synthetic-project.iam.gserviceaccount.com' });
    expect((await call(chair, 'POST', '/api/feature-settings/availability-check', { calendarId: 'other@example.com' })).json.outcome).toBe('not_shared');
    // An access administrator who is not a master may run it too.
    expect((await call(setter, 'POST', '/api/feature-settings/availability-check', { calendarId: 'third@example.com' })).json.outcome).toBe('not_shared');
    failure = new FreeBusyError('forbidden');
    expect((await call(chair, 'POST', '/api/feature-settings/availability-check', { calendarId: 'member@example.com' })).json).toMatchObject({ outcome: 'forbidden', busyCount: null, message: expect.stringMatching(/Calendar API/) });
    expect((await call(chair, 'POST', '/api/feature-settings/availability-check', { calendarId: 'not an id' })).status).toBe(422);
  });

  it('is limited to a hundred in ten minutes, far over what is pressed by hand', async () => {
    await build();
    const { chair } = await people();
    for (let i = 0; i < 100; i += 1) expect((await call(chair, 'POST', '/api/feature-settings/availability-check', { calendarId: 'member@example.com' })).status).toBe(200);
    expect((await call(chair, 'POST', '/api/feature-settings/availability-check', { calendarId: 'member@example.com' })).status).toBe(429);
  });

  it('does not exist without スケジュールの共有', async () => {
    await build({ availability: false });
    const { chair } = await people();
    expect((await call(chair, 'GET', '/api/feature-settings')).json.availability).toBeNull();
    expect((await call(chair, 'POST', '/api/feature-settings/availability-check', { calendarId: 'member@example.com' })).status).toBe(404);
  });
});

describe('期限と見張り', () => {
  it('says when the saved values cannot be read, and that the files apply meanwhile', async () => {
    mkdirSync(path.join(dir, 'mail'), { recursive: true });
    writeFileSync(path.join(dir, 'mail', FEATURE_SETTINGS_FILE), '{ not json');
    const said = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await build();
    } finally {
      said.mockRestore();
    }
    const { chair } = await people();
    const watch = (await call(chair, 'GET', '/api/system/watch')).json;
    expect(watch.features.screen).toEqual({ file: FEATURE_SETTINGS_FILE, unreadable: 'JSON として読めません。', problems: [] });
    expect((await call(chair, 'GET', '/api/feature-settings')).json).toMatchObject({ unreadable: 'JSON として読めません。', line: { monthlyLimit: { value: 200, source: 'file' } } });
    // Saving puts it right.
    expect((await call(chair, 'PUT', '/api/feature-settings/line-monthly-limit', { value: 100, expectedVersion: 0 })).status).toBe(200);
    expect((await call(chair, 'GET', '/api/system/watch')).json.features.screen).toEqual({ file: FEATURE_SETTINGS_FILE, unreadable: null, problems: [] });
  });
});
