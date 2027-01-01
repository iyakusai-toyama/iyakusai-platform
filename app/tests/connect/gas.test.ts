import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SmtpError } from '../../src/server/mailbox/smtp.js';
import type { GasQueueResponse, GasSettings } from '../../src/shared/gasConnect.js';
import { MEMBER, OTHER } from '../discord-auth/helpers.js';
import { TEST_HOST } from '../helpers.js';
import { Harness, LINE_USERS, textOf, type Json, type Person } from './harness.js';

// Mail and official LINE messages a program asks for with the key of a connection (2027-01-01), over HTTP with a
// recording mail server and LINE. Synthetic names, addresses (.example) and keys only.

let h: Harness;
afterEach(() => h.end());
const open = async (options: ConstructorParameters<typeof Harness>[0] = {}) => {
  h = new Harness(options);
  await h.start();
};

const PATH = '/api/connect/integrations';
const refused = (code: number, temporary = false) => new SmtpError('recipient', code, 'no', temporary ? '合成の一時的な拒否' : '合成の拒否');
const eventually = <T>(check: () => T | Promise<T>) => vi.waitFor(check, { timeout: 2000, interval: 10 });

const make = async (who: Person, changes: Record<string, unknown> = {}): Promise<{ id: string; key: string }> => {
  const res = await h.call('POST', PATH, { cookie: who.cookie, body: { name: '出展申込の受付', kind: 'mail', accountId: 'sponsorship', mode: 'automatic', ...changes } });
  expect(res.status).toBe(201);
  return { id: res.json.connection.id, key: res.json.key };
};
const settings = async (who: Person) => (await h.call('GET', PATH, { cookie: who.cookie })).json as GasSettings;
const change = (who: Person, id: string, body: unknown) => h.call('POST', `${PATH}/${id}`, { cookie: who.cookie, body });
const queue = async (who: Person, kind = 'mail') => (await h.call('GET', `/api/connect/waiting?kind=${kind}`, { cookie: who.cookie })).json as GasQueueResponse;
const send = (who: Person, w: { id: string; version: number }, message: unknown) => h.call('POST', `/api/connect/waiting/${w.id}`, { cookie: who.cookie, body: { version: w.version, message } });
const many = (who: Person, action: 'send' | 'discard' | 'seen', items: { id: string; version: number }[]) => h.call('POST', '/api/connect/waiting', { cookie: who.cookie, body: { action, items: items.map(({ id, version }) => ({ id, version })) } });

/** As the script does: no cookie, no CSRF header, from elsewhere. */
async function ask(kind: 'mail' | 'line', key: string | null, body: unknown): Promise<{ status: number; json: Json }> {
  const res = await h.app.inject({ method: 'POST', url: `/v1/connect/${kind}`, headers: { host: TEST_HOST, 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) }, payload: JSON.stringify(body) });
  return { status: res.statusCode, json: res.json() };
}
let asked = 0;
const MAIL = { to: 'dantai@partner.example', subject: '受付のお知らせ', body: '合成商店 様\n\n受け付けました。' };
const mail = (key: string, changes: Record<string, unknown> = {}) => ask('mail', key, { requestId: `request ${(asked += 1)}`, ...MAIL, ...changes });
const until = (key: string, request: Record<string, unknown>, status: string) =>
  eventually(async () => {
    const again = await ask('mail', key, request);
    expect(again.json.status).toBe(status);
    return again.json;
  });

describe('a connection', () => {
  beforeEach(() => open());

  it('shows its key once, keeps only its hash, and is the business of its member', async () => {
    const { chair, member } = await h.people('direct');
    const made = await h.call('POST', PATH, { cookie: member.cookie, body: { name: '出展申込の受付', kind: 'mail', accountId: 'sponsorship', mode: 'confirm' } });
    expect(made.headers['cache-control']).toBe('no-store');
    expect(made.json.key).toMatch(/^gc_[0-9a-f]{24}\.[A-Za-z0-9_-]{43}$/);
    const mine = await settings(member);
    expect(mine.accounts).toEqual([{ kind: 'mail', id: 'sponsorship', name: expect.any(String), automatic: true }]);
    expect(mine.connections).toMatchObject([{ name: '出展申込の受付', mode: 'confirm', mine: true, active: true, mayAutomatic: true, mayTakeOver: false, mayDelete: true, reason: null, waiting: 0, recent: [] }]);
    expect(JSON.stringify(mine)).not.toContain(made.json.key.split('.')[1]);
    const other = await h.signIn(OTHER, '21000003');
    expect((await settings(other)).connections).toEqual([]);
    for (const body of [{ action: 'rotate' }, { action: 'delete' }, { action: 'takeover' }, { action: 'mode', mode: 'automatic' }]) expect((await change(other, made.json.connection.id, body)).status).toBe(404);
    // Those who give the rights see it and may stop it, and nothing else.
    expect((await settings(chair)).connections).toMatchObject([{ id: made.json.connection.id, mine: false, active: true, mayTakeOver: false, mayDelete: true, recent: null }]);
    for (const body of [{ action: 'rotate' }, { action: 'takeover' }, { action: 'mode', mode: 'automatic' }]) expect((await change(chair, made.json.connection.id, body)).status).toBe(404);
    // Nobody makes one for a mailbox they cannot send from.
    expect((await h.call('POST', PATH, { cookie: member.cookie, body: { name: 'x', kind: 'mail', accountId: 'contact', mode: 'confirm' } })).status).toBe(403);
  });

  it('gives every wrong key the same answer', async () => {
    const { member } = await h.people('direct');
    const { id, key } = await make(member);
    const other = `${id}.${'A'.repeat(43)}`;
    for (const wrong of [null, 'x', other, key.slice(0, -1), `gc_${'0'.repeat(24)}.${key.split('.')[1]}`]) {
      const res = await ask('mail', wrong, { requestId: '1', ...MAIL });
      expect(res).toMatchObject({ status: 401, json: { error: 'bad_key' } });
    }
    expect((await ask('line', key, { requestId: '1', name: '合成商店', body: '合成' })).status).toBe(401);
    expect(h.sent).toHaveLength(0);
  });

  it('stops the key from before when a new one is made, and every key when it is deleted', async () => {
    const { member } = await h.people('direct');
    const { id, key } = await make(member, { mode: 'confirm' });
    const { json } = await change(member, id, { action: 'rotate' });
    expect((await mail(key)).status).toBe(401);
    expect((await mail(json.key)).status).toBe(202);
    expect((await change(member, id, { action: 'delete' })).json).toEqual({ connection: null });
    expect((await mail(json.key)).status).toBe(401);
    // What waited is still there to be sent.
    const [left] = (await queue(member)).waiting;
    expect((await send(member, left!, { ...MAIL, to: [MAIL.to] })).status).toBe(200);
    await eventually(() => expect(h.sent).toHaveLength(1));
  });

  it('is stopped by those who give the rights when its key got out, and what waited stays', async () => {
    const { chair, member } = await h.people('direct');
    const { id, key } = await make(member, { mode: 'confirm' });
    expect((await mail(key)).status).toBe(202);
    expect((await change(chair, id, { action: 'delete' })).json).toEqual({ connection: null });
    expect((await mail(key)).status).toBe(401);
    expect((await settings(member)).connections).toEqual([]);
    expect((await queue(member)).waiting).toHaveLength(1);
    expect(h.sent).toHaveLength(0);
  });

  it('says what is wrong with a request, in words for its log', async () => {
    const { member } = await h.people('direct');
    const { key } = await make(member);
    for (const [changes, words] of [[{ to: '' }, '宛先（to）が空です'], [{ to: 3 }, '宛先（to）を、文字列か'], [{ subject: ' ' }, '件名が空です'], [{ body: undefined }, '本文を文字列で'], [{ requestId: '' }, 'requestIdが空です']] as const) {
      const res = await mail(key, changes);
      expect(res.status).toBe(400);
      expect(JSON.stringify(res.json)).toContain(words);
    }
    expect((await queue(member)).waiting).toEqual([]);
  });
});

describe('sent by itself', () => {
  beforeEach(() => open());

  it('goes out as it was written, once for each request, and is told from a mail a person wrote', async () => {
    const { member } = await h.people('direct');
    const { key } = await make(member);
    const request = { requestId: 'form 12', to: ['dantai@partner.example', '合成 花子 <hanako@partner.example>'], subject: '{団体名} の受付', body: '{団体名} 様\n受け付けました。' };
    const first = await ask('mail', key, request);
    expect(first).toMatchObject({ status: 202, json: { id: expect.stringMatching(/^gr_/), reason: null } });
    const done = await until(key, request, 'sent');
    expect(done.id).toBe(first.json.id);
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]!.to).toEqual(expect.arrayContaining(['dantai@partner.example', 'hanako@partner.example']));
    expect(textOf(h.sent[0]!.raw)).toBe('{団体名} 様\n受け付けました。');
    expect(h.sent[0]!.raw).toContain('Auto-Submitted: auto-generated');
    const box = await h.call('GET', '/api/mail/sent?mailboxId=sponsorship', { cookie: member.cookie });
    expect(box.body).toContain('連携：出展申込の受付');
    // Not among the 差し込み送信: the settings have it.
    expect((await h.call('GET', '/api/connect/batches?kind=mail', { cookie: member.cookie })).json).toEqual({ review: [], open: [], done: [], doneMore: false });
    expect((await settings(member)).connections[0]!.recent).toMatchObject([{ status: 'sent', to: 'dantai@partner.example、合成 花子 <hanako@partner.example>', reason: null }]);
    expect(h.notices).toEqual([]);
  });

  it('comes back with the reason when it is refused, and is sent once it is corrected', async () => {
    const { member } = await h.people('direct');
    const { key } = await make(member);
    h.answers.push(refused(550));
    const request = { requestId: 'form 13', ...MAIL };
    await ask('mail', key, request);
    expect(await until(key, request, 'waiting')).toMatchObject({ reason: expect.stringContaining('合成の拒否') });
    const [w] = (await queue(member)).waiting;
    expect(w).toMatchObject({ connectionName: '出展申込の受付', needsApproval: false, message: { to: ['dantai@partner.example'], subject: MAIL.subject, body: MAIL.body } });
    expect((await send(member, w!, { ...MAIL, to: ['right@partner.example'] })).status).toBe(200);
    await until(key, request, 'sent');
    expect(h.sent.map((m) => m.to[0])).toEqual(['right@partner.example']);
    // A person sent it: it is that person's mail.
    expect(h.sent[0]!.raw).not.toContain('Auto-Submitted');
  });

  it('takes a text as long as a mail may have, and says so of a longer one', async () => {
    const { member } = await h.people('direct');
    const { key } = await make(member, { mode: 'confirm' });
    const long = '長'.repeat(100_000);
    expect((await mail(key, { body: long })).status).toBe(202);
    const over = await mail(key, { body: `${long}長` });
    expect(over.status).toBe(400);
    expect(JSON.stringify(over.json)).toContain('100,000 文字以内');
    const [w] = (await queue(member)).waiting;
    expect((await send(member, w!, { ...MAIL, to: [MAIL.to], body: `直${long.slice(1)}` })).status).toBe(200);
    await eventually(() => expect(h.sent).toHaveLength(1));
    // Thousands chosen at once are one request too.
    expect((await many(member, 'discard', Array.from({ length: 5000 }, (_, i) => ({ id: `gr_${i.toString(16).padStart(32, '0')}`, version: 1 })))).json).toEqual({ done: 0 });
  });

  it('keeps one with an address nobody can read for a person', async () => {
    const { member } = await h.people('direct');
    const { key } = await make(member);
    expect((await mail(key, { to: '住所ではない' })).json).toMatchObject({ status: 'waiting', reason: expect.stringContaining('メールアドレス') });
    expect((await queue(member)).waiting).toHaveLength(1);
    expect(h.sent).toHaveLength(0);
  });

  it('waits and goes on by itself when the mail server refuses for now', async () => {
    const { member } = await h.people('direct');
    const { key } = await make(member);
    h.answers.push(refused(421, true));
    const request = { requestId: 'form 14', ...MAIL };
    await ask('mail', key, request);
    await eventually(async () => expect((await queue(member)).sending).toMatchObject([{ to: MAIL.to, reason: expect.stringContaining('合成の一時的な拒否') }]));
    h.ctx.clock.now += 61_000;
    await until(key, request, 'sent');
    expect(h.sent).toHaveLength(1);
    expect(await queue(member)).toEqual({ waiting: [], sending: [], unknown: [] });
  });

  it('never sends again what may have gone out', async () => {
    const { member } = await h.people('direct');
    const { key } = await make(member);
    h.answers.push(new SmtpError('data', null, 'unknown', '応答が途切れました'));
    const request = { requestId: 'form 15', ...MAIL };
    await ask('mail', key, request);
    await until(key, request, 'unknown');
    const { unknown, ...rest } = await queue(member);
    expect(rest).toEqual({ waiting: [], sending: [] });
    // It stays in sight, and is told of, until someone says that they looked into it.
    expect(unknown).toMatchObject([{ to: MAIL.to, title: MAIL.subject, connectionName: '出展申込の受付' }]);
    expect((await h.call('GET', '/api/mail/status', { cookie: member.cookie })).json.approvals.asked).toBe(1);
    await eventually(() => expect(h.notices.map((x) => x.text)).toEqual([expect.stringContaining('届いたか確認できない')]));
    expect((await many(member, 'send', unknown)).json).toEqual({ done: 0 });
    expect((await many(member, 'seen', unknown)).json).toEqual({ done: 1 });
    expect((await queue(member)).unknown).toEqual([]);
    expect((await h.call('GET', '/api/mail/status', { cookie: member.cookie })).json.approvals.asked).toBeUndefined();
    expect((await ask('mail', key, request)).json.status).toBe('unknown');
    expect(h.sent).toHaveLength(0);
  });

  it('stops what is on its way when a person is to look first from now on', async () => {
    const { member } = await h.people('direct');
    const { id, key } = await make(member);
    h.answers.push(refused(421, true));
    for (const n of [1, 2, 3]) await ask('mail', key, { requestId: `switch ${n}`, ...MAIL });
    await eventually(() => expect(h.answers).toHaveLength(0));
    await change(member, id, { action: 'mode', mode: 'confirm' });
    h.ctx.clock.now += 61_000;
    await eventually(async () => {
      const { waiting, sending } = await queue(member);
      expect(sending).toEqual([]);
      expect(waiting.length + h.sent.length).toBe(3);
    });
    expect((await queue(member)).waiting.some((w) => w.reason?.includes('「人が確認して送信」に変更した'))).toBe(true);
  });

  it('leaves the finished merges of its member in their list', async () => {
    const { member } = await h.people('direct');
    const made = await h.create(member);
    await h.until(member, made.json.id, 'done');
    const { key } = await make(member);
    for (let i = 0; i < 31; i += 1) await ask('mail', key, { requestId: `many ${i}`, ...MAIL });
    await eventually(() => expect(h.sent).toHaveLength(33));
    expect((await h.call('GET', '/api/connect/batches?kind=mail', { cookie: member.cookie })).json.done.map((b: { id: string }) => b.id)).toEqual([made.json.id]);
  });

  it('goes on after a restart, and nobody gets it twice', async () => {
    const { member } = await h.people('direct');
    const { key } = await make(member);
    h.answers.push(refused(421, true));
    const request = { requestId: 'form 16', ...MAIL };
    await ask('mail', key, request);
    await eventually(async () => expect((await queue(member)).sending[0]?.reason).toBeTruthy());
    await h.stop();
    h.ctx.clock.now += 61_000;
    await h.start();
    await until(key, request, 'sent');
    expect(h.sent).toHaveLength(1);
  });

  it('is held for a person once more than 300 came within an hour, and nothing is lost', { timeout: 60_000 }, async () => {
    const { member } = await h.people('direct');
    const { id, key } = await make(member, { mode: 'confirm' });
    for (let i = 0; i < 300; i += 1) expect((await mail(key)).status).toBe(202);
    await change(member, id, { action: 'mode', mode: 'automatic' });
    expect((await mail(key)).json).toMatchObject({ status: 'waiting', reason: expect.stringContaining('300 件を超える依頼') });
    h.ctx.clock.now += 3_601_000;
    const request = { requestId: 'later', ...MAIL };
    expect((await ask('mail', key, request)).status).toBe(202);
    await until(key, request, 'sent');
    const { waiting } = await queue(member);
    expect(waiting).toHaveLength(301);
    // All of them at once.
    expect((await many(member, 'discard', waiting)).json).toEqual({ done: 301 });
    expect((await queue(member)).waiting).toEqual([]);
    expect(h.sent).toHaveLength(1);
  });
});

describe('looked at by a person first', () => {
  beforeEach(() => open());

  it('waits, is said once, and counts beside 「承認待ち・予約」', async () => {
    const { member } = await h.people('direct');
    const { key } = await make(member, { mode: 'confirm' });
    expect((await mail(key)).json).toMatchObject({ status: 'waiting', reason: null });
    await mail(key, { subject: '2 通目' });
    await eventually(() => expect(h.notices).toHaveLength(1));
    expect(h.notices[0]!.text).toContain('連携「出展申込の受付」');
    // Whom it is for, and what it says, are not in the notice.
    expect(h.notices[0]!.text).not.toContain('partner.example');
    const status = (await h.call('GET', '/api/mail/status', { cookie: member.cookie })).json;
    expect(status.approvals.asked).toBe(2);
    expect(h.sent).toHaveLength(0);
  });

  it('is sent or discarded one by one or together; who comes second is told', async () => {
    const { member } = await h.people('direct');
    const { key } = await make(member, { mode: 'confirm' });
    for (const subject of ['1 通目', '2 通目', '3 通目', '4 通目']) await mail(key, { subject });
    const { waiting } = await queue(member);
    const [a, b, c, d] = waiting as [(typeof waiting)[0], (typeof waiting)[0], (typeof waiting)[0], (typeof waiting)[0]];
    expect((await send(member, a, { ...MAIL, to: [MAIL.to], subject: '直した 1 通目' })).status).toBe(200);
    expect((await send(member, a, { ...MAIL, to: [MAIL.to] })).status).toBe(409);
    expect((await many(member, 'discard', [b])).json).toEqual({ done: 1 });
    // The two that changed meanwhile are left as they are.
    expect((await many(member, 'send', [a, b, c, d])).json).toEqual({ done: 2 });
    await eventually(() => expect(h.sent).toHaveLength(3));
    expect((await queue(member)).waiting).toEqual([]);
    await eventually(async () => expect((await settings(member)).connections[0]!.recent!.map((r) => r.status).sort()).toEqual(['discarded', 'sent', 'sent', 'sent']));
  });

  it('is there for everyone who sends from the mailbox, and for nobody else', async () => {
    const { chair, member } = await h.people('direct');
    const other = await h.signIn(OTHER, '21000003');
    const { key } = await make(member, { mode: 'confirm' });
    await mail(key);
    expect((await queue(other)).waiting).toEqual([]);
    const [w] = (await queue(member)).waiting;
    expect((await send(other, w!, { ...MAIL, to: [MAIL.to] })).status).toBe(404);
    expect((await many(other, 'discard', [w!])).json).toEqual({ done: 0 });
    await h.grant(chair, { userId: other.id, mailboxId: 'sponsorship', send: true });
    expect((await queue(other)).waiting).toHaveLength(1);
    expect((await send(other, w!, { ...MAIL, to: [MAIL.to] })).status).toBe(200);
    await eventually(() => expect(h.sent).toHaveLength(1));
  });
});

describe('a member whose mail needs an approval', () => {
  let chair: Person;
  let member: Person;
  let key: string;
  beforeEach(async () => {
    await open();
    ({ chair, member } = await h.people('approval'));
    ({ key } = await make(member, { mode: 'confirm' }));
  });
  const submit = async () => {
    const request = { requestId: `approval ${(asked += 1)}`, ...MAIL };
    await ask('mail', key, request);
    const [w] = (await queue(member)).waiting;
    expect(w!.needsApproval).toBe(true);
    expect((await send(member, w!, { ...MAIL, to: [MAIL.to] })).json.status).toBe('approval');
    const review = (await h.call('GET', '/api/connect/batches?kind=mail', { cookie: chair.cookie })).json.review;
    expect(review).toMatchObject([{ asked: true, title: MAIL.subject, state: 'pending', source: '連携：出展申込の受付' }]);
    return { request, batch: review[0] as { id: string; version: number } };
  };

  it('cannot have it send by itself', async () => {
    expect((await h.call('POST', PATH, { cookie: member.cookie, body: { name: 'x', kind: 'mail', accountId: 'sponsorship', mode: 'automatic' } })).status).toBe(403);
    const { id } = (await settings(member)).connections[0]!;
    expect((await change(member, id, { action: 'mode', mode: 'automatic' })).status).toBe(403);
  });

  it('asks the reviewer, whose yes sends it', async () => {
    const { request, batch } = await submit();
    expect((await h.step(chair, batch.id, 'approve', { expectedVersion: batch.version })).status).toBe(200);
    await until(key, request, 'sent');
    expect(h.sent).toHaveLength(1);
  });

  it('has it back with the words of the reviewer, or when it takes it back', async () => {
    const { request, batch } = await submit();
    expect((await h.step(chair, batch.id, 'return', { expectedVersion: batch.version, comment: '敬称を付けてください' })).status).toBe(200);
    expect(await until(key, request, 'waiting')).toMatchObject({ reason: expect.stringContaining('敬称を付けてください') });
    const [w] = (await queue(member)).waiting;
    expect((await send(member, w!, { ...MAIL, to: [MAIL.to], body: '合成商店 御中' })).json.status).toBe('approval');
    const [again] = (await h.call('GET', '/api/connect/batches?kind=mail', { cookie: chair.cookie })).json.review;
    expect((await h.step(member, again.id, 'withdraw', { expectedVersion: again.version })).status).toBe(200);
    expect((await queue(member)).waiting).toMatchObject([{ message: { body: '合成商店 御中' } }]);
    expect(h.sent).toHaveLength(0);
  });
});

it('waits for a person as soon as its member’s mail needs an approval', async () => {
  await open();
  const { chair, member } = await h.people('direct');
  const { key } = await make(member);
  h.answers.push(refused(421, true));
  const before = { requestId: 'before', ...MAIL };
  await ask('mail', key, before);
  await eventually(async () => expect((await queue(member)).sending[0]?.reason).toBeTruthy());
  await h.grant(chair, { userId: member.id, mailboxId: 'sponsorship', send: false });
  // The one on its way is asked about again before each try.
  h.ctx.clock.now += 61_000;
  await until(key, before, 'waiting');
  expect((await mail(key)).json).toMatchObject({ status: 'waiting', reason: expect.stringContaining('承認が必要') });
  expect((await settings(member)).connections[0]).toMatchObject({ active: true, mayAutomatic: false, mode: 'automatic', reason: expect.stringContaining('承認が必要'), waiting: 2 });
  expect((await queue(member)).waiting.map((w) => w.needsApproval)).toEqual([true, true]);
  expect(h.sent).toHaveLength(0);
});

it('goes on with one who sends without an approval when its member has left, and is nobody else’s business', async () => {
  await open();
  const { chair, member } = await h.people('direct');
  const other = await h.signIn(OTHER, '21000003');
  const { id, key } = await make(member, { mode: 'confirm' });
  await mail(key);
  h.ctx.store.transact((s) => {
    Object.assign(s.accounts[MEMBER]!, { status: 'retired', password: null, pending: null });
  });
  expect((await mail(key)).status).toBe(403);
  // One whose own mail needs an approval neither sees it nor takes it over.
  expect((await settings(other)).connections).toEqual([]);
  expect((await change(other, id, { action: 'takeover' })).status).toBe(404);
  expect((await queue(other)).waiting).toEqual([]);
  // Nobody sends without one: whoever gives the right is told, and sees that it stands still.
  await eventually(() => expect(h.notices.at(-1)!.text).toContain('担当を引き継ぐと'));
  expect((await settings(chair)).connections).toMatchObject([{ id, active: false, mayTakeOver: false, mayDelete: true, waiting: 1 }]);
  expect((await change(chair, id, { action: 'takeover' })).status).toBe(404);
  await h.grant(chair, { userId: other.id, mailboxId: 'sponsorship', send: true });
  expect((await queue(other)).waiting).toHaveLength(1);
  expect((await change(other, id, { action: 'takeover' })).json).toMatchObject({ connection: { mine: true, active: true }, key: expect.any(String) });
});

describe('a member who left the committee', () => {
  beforeEach(() => open());

  it('has nothing sent any more, though nobody else asked about them', async () => {
    const { member } = await h.people('direct');
    const { key } = await make(member);
    const request = { requestId: 'before' };
    await mail(key, request);
    await until(key, { ...MAIL, ...request }, 'sent');
    h.ctx.host.members.get(MEMBER)!.active = false;
    h.ctx.clock.now += 11 * 60_000;
    expect(await mail(key, { requestId: 'after' })).toMatchObject({ status: 403, json: { message: expect.stringContaining('停止しています') } });
    const check = await h.app.inject({ method: 'GET', url: '/v1/connect/mail', headers: { host: TEST_HOST, authorization: `Bearer ${key}` } });
    expect(check.statusCode).toBe(403);
    expect(h.sent).toHaveLength(1);
  });

  it('is not guessed at: while nobody can say, what is asked for waits for a person', async () => {
    const { member } = await h.people('direct');
    const { key } = await make(member);
    h.ctx.host.down = true;
    h.ctx.clock.now += 47 * 60 * 60_000;
    expect((await mail(key)).json.status).not.toBe('waiting');
    h.ctx.clock.now += 2 * 60 * 60_000;
    expect((await mail(key)).json).toMatchObject({ status: 'waiting', reason: expect.stringContaining('メンバーかどうかを確認できない') });
  });
});

describe('the official LINE', () => {
  let chair: Person;
  let member: Person;
  let id: string;
  let ids: Record<string, string>;
  let key: string;
  beforeEach(async () => {
    h = new Harness({ line: true });
    h.linePeople(['合成商店', '合成薬局', '合成薬局']);
    await h.start();
    ({ chair, member } = await h.people('direct'));
    await right(member, true);
    ids = await eventually(async () => {
      const { recipients } = (await h.call('GET', '/api/line/accounts/oa/broadcast', { cookie: member.cookie })).json as { recipients: { conversationId: string; title: string }[] };
      expect(recipients).toHaveLength(3);
      return Object.fromEntries(recipients.map((r) => [r.title, r.conversationId]));
    });
    ({ id, key } = await make(member, { name: '当日の連絡', kind: 'line', accountId: 'oa' }));
  });
  const right = async (who: Person, send: boolean) => expect((await h.call('PUT', '/api/line/admin/access', { cookie: chair.cookie, body: { userId: who.id, mailboxId: 'oa', send } })).status).toBe(200);
  const line = (name: string, requestId = `line ${(asked += 1)}`) => ask('line', key, { requestId, name, body: '搬入は {時刻} からです。' });

  it('goes to the one whose name it is, as it was written', async () => {
    await line('合成商店', 'line a');
    await eventually(async () => expect((await line('合成商店', 'line a')).json.status).toBe('sent'));
    expect(h.pushes.map((p) => [p.to, p.text])).toEqual([[LINE_USERS[0], '搬入は {時刻} からです。']]);
    expect((await h.call('GET', `/api/line/conversations/${ids['合成商店']}`, { cookie: member.cookie })).body).toContain('搬入は {時刻} からです。');
  });

  it('waits for a person when the name is nobody’s or several people’s', async () => {
    expect((await line('合成薬局')).json).toMatchObject({ status: 'waiting', reason: expect.stringContaining('複数ある') });
    expect((await line('居ない人')).json).toMatchObject({ status: 'waiting', reason: expect.stringContaining('ありません') });
    expect(h.pushes).toHaveLength(0);
    const { waiting } = await queue(member, 'line');
    expect(waiting.map((w) => w.message)).toMatchObject([{ name: '合成薬局' }, { name: '居ない人' }]);
    expect((await queue(member, 'mail')).waiting).toEqual([]);
    expect((await send(member, waiting[0]!, { conversationId: ids['合成薬局'], body: '直した文' })).json).toMatchObject({ status: 'sending', reason: null });
    await eventually(() => expect(h.pushes.map((p) => p.text)).toEqual(['直した文']));
    // Sending all as they are leaves the one nobody is known for.
    await many(member, 'send', [waiting[1]!]);
    await eventually(async () => expect((await queue(member, 'line')).waiting).toMatchObject([{ id: waiting[1]!.id, version: waiting[1]!.version + 2 }]));
  });

  it('asks a lost one again with the same retry key', async () => {
    h.lineAnswers.push('lost', 409);
    await line('合成商店', 'line b');
    await eventually(() => expect(h.pushes).toHaveLength(1));
    await eventually(async () => expect((await queue(member, 'line')).sending[0]?.reason).toBeTruthy());
    h.ctx.clock.now += 61_000;
    await eventually(async () => expect((await line('合成商店', 'line b')).json.status).toBe('sent'));
    expect(new Set(h.pushes.map((p) => p.retryKey)).size).toBe(1);
  });

  it('stops when its member may no longer send, and one who may goes on with it', async () => {
    await right(chair, true);
    expect((await change(chair, id, { action: 'takeover' })).status).toBe(404);
    await right(member, false);
    expect(await line('合成商店')).toMatchObject({ status: 403, json: { message: expect.stringContaining('停止しています') } });
    // Those who may take it over are told, once.
    await line('合成商店');
    await eventually(() => expect(h.notices.map((x) => x.targetIds.length)).toEqual([1]));
    expect(h.notices[0]!.text).toContain('担当を引き継ぐと');
    expect((await settings(chair)).connections).toMatchObject([{ id, mine: false, active: false, mayTakeOver: true }]);
    const { json } = await change(chair, id, { action: 'takeover' });
    expect(json.connection).toMatchObject({ mine: true, active: true, mode: 'automatic' });
    expect((await line('合成商店')).status).toBe(401);
    key = json.key;
    await line('合成商店', 'line c');
    await eventually(async () => expect((await line('合成商店', 'line c')).json.status).toBe('sent'));
    expect((await settings(member)).connections).toEqual([]);
  });

  it('is not sent a second time from the conversation once it waits for a person again', async () => {
    // LINE says 429 and its count of the month is full: a record that could be tried again, handed back.
    h.lineAnswers.push(429);
    const counted = eventually(() => expect(h.pushes).toHaveLength(1)).then(() => void (h.lineUsed = 200));
    await line('合成商店', 'line d');
    await counted;
    await right(chair, true);
    for (let i = 0; i < 3 && (await queue(member, 'line')).waiting.length === 0; i += 1) {
      await change(member, id, { action: 'mode', mode: 'confirm' });
      h.ctx.clock.now += 11 * 60_000;
      await new Promise((done) => setTimeout(done, 80));
    }
    const [w] = await eventually(async () => {
      const { waiting } = await queue(member, 'line');
      expect(waiting).toHaveLength(1);
      return waiting;
    });
    h.lineUsed = 0;
    const url = `/api/line/conversations/${ids['合成商店']}`;
    const [record] = (await h.call('GET', url, { cookie: member.cookie })).json.outbox;
    expect(record).toMatchObject({ status: 'failed', retryable: false, statusNote: expect.stringContaining('連携からの送信待ち') });
    const again = await h.call('POST', `/api/line/outbox/${record.id}/retry`, { cookie: member.cookie, body: { expectedAttempts: record.attempts.length } });
    expect(again.status).toBe(409);
    expect((await send(member, w!, { conversationId: ids['合成商店'], body: '送り直し' })).status).toBe(200);
    await eventually(() => expect(h.pushes.filter((p) => p.text === '送り直し')).toHaveLength(1));
    expect(h.pushes).toHaveLength(2);
  });

  it('comes back when the month is used up', async () => {
    h.lineUsed = 200;
    expect((await line('合成商店')).json).toMatchObject({ status: 'waiting', reason: expect.not.stringContaining('行目') });
    expect((await queue(member, 'line')).waiting[0]!.reason).toContain('上限');
    expect((await h.call('GET', '/api/mail/status', { cookie: member.cookie })).json.approvals.askedLine).toBe(1);
    expect(h.pushes).toHaveLength(0);
  });
});

it('is not there on a server without connect.json', async () => {
  await open({ connect: false });
  const { member } = await h.people('direct');
  expect((await ask('mail', `gc_${'0'.repeat(24)}.${'A'.repeat(43)}`, { requestId: '1', ...MAIL })).status).toBe(404);
  expect((await h.call('GET', PATH, { cookie: member.cookie })).status).toBe(404);
});
