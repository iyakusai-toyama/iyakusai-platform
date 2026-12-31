import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LineBatchRequest } from '../../src/shared/connect.js';
import { Harness, LINE_USERS, type Json, type Person } from './harness.js';

// 差し込み送信 to people on the official LINE (2026-12-31), over HTTP with a recording LINE. Synthetic people only.

let h: Harness;
let chair: Person;
let member: Person;
let ids: Record<string, string>;
beforeEach(async () => {
  h = new Harness({ line: true });
  h.linePeople(['合成商店', '合成薬局', '合成書店']);
  await h.start();
  ({ chair, member } = await h.people('direct'));
  await grant(member, { send: true });
  ids = await h.conversations(member, 3);
});
afterEach(() => h.end());

const grant = async (who: Person, rights: Record<string, unknown>) => {
  const res = await h.call('PUT', '/api/line/admin/access', { cookie: chair.cookie, body: { userId: who.id, mailboxId: 'oa', ...rights } });
  expect(res.status).toBe(200);
};

const request = (names = ['合成商店', '合成薬局'], changes: Partial<LineBatchRequest> = {}): LineBatchRequest => ({
  clientToken: randomBytes(12).toString('base64url'),
  source: '合成の一覧 › 公式LINE',
  columns: ['団体名', '搬入時刻'],
  skipped: [],
  accountId: 'oa',
  rows: names.map((name, i) => ({ line: i + 2, title: name, conversationId: ids[name]!, cells: [name, `${i + 9}:00`] })),
  body: '{団体名} さん、搬入は {搬入時刻} からです。',
  imageIds: [],
  fileIds: [],
  publicDays: 7,
  ...changes,
});
const create = (who: Person, body: unknown): Promise<{ status: number; json: Json }> => h.call('POST', '/api/connect/batches/line', { cookie: who.cookie, body });

describe('sending one message for each row', () => {
  it('writes each row into its own message, and shows it in the conversation', async () => {
    const made = await create(member, request());
    expect(made.status).toBe(201);
    expect(made.json).toMatchObject({ kind: 'line', state: 'sending', count: 2, from: { id: 'oa', name: '合成 公式LINE' } });
    const done = await h.until(member, made.json.id, 'done');
    expect(done).toMatchObject({ counts: { sent: 2 }, items: [{ to: '合成商店', status: 'sent', conversationId: ids['合成商店'] }, { to: '合成薬局', status: 'sent' }] });
    expect(h.pushes.map((p) => [p.to, p.text])).toEqual([[LINE_USERS[0], '合成商店 さん、搬入は 9:00 からです。'], [LINE_USERS[1], '合成薬局 さん、搬入は 10:00 からです。']]);
    const conversation = await h.call('GET', `/api/line/conversations/${ids['合成薬局']}`, { cookie: member.cookie });
    expect(conversation.body).toContain('搬入は 10:00 からです。');
    // The list of the official LINE, not the mail's; nobody else sees it.
    expect((await h.call('GET', '/api/connect/batches?kind=line', { cookie: member.cookie })).json.done).toHaveLength(1);
    expect((await h.call('GET', '/api/connect/batches?kind=mail', { cookie: member.cookie })).json.done).toEqual([]);
    expect((await h.call('GET', `/api/connect/batches/${done.id}`, { cookie: chair.cookie })).status).toBe(404);
  });

  it('sends an attachment without a text, and reads on in the finished ones', async () => {
    const payload = Buffer.from('--x\r\nContent-Disposition: form-data; name="accountId"\r\n\r\noa\r\n--x\r\nContent-Disposition: form-data; name="file"; filename="map.pdf"\r\nContent-Type: application/pdf\r\n\r\n%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n\r\n--x--\r\n');
    const up = await h.call('POST', '/api/line/files', { cookie: member.cookie, raw: { payload, contentType: 'multipart/form-data; boundary=x' } });
    expect(up.status).toBe(201);
    expect((await create(member, request(['合成商店'], { body: ' ' }))).status).toBe(422);
    const made = await create(member, request(['合成商店'], { body: ' ', fileIds: [up.json.id] }));
    expect(made.json).toMatchObject({ count: 1, title: '（本文なし）' });
    await h.until(member, made.json.id, 'done');
    expect(h.pushes[0]!.text).toContain('https://app.example.invalid/');
    await h.until(member, (await create(member, request(['合成薬局']))).json.id, 'done');
    const list = async (done: number) => (await h.call('GET', `/api/connect/batches?kind=line&done=${done}`, { cookie: member.cookie })).json;
    expect(await list(1)).toMatchObject({ done: [{ count: 1 }], doneMore: true });
    const all = await list(2);
    expect([all.done.length, all.doneMore]).toEqual([2, false]);
  });

  it('answers the same form a second time with the batch it made', async () => {
    const body = request();
    const [a, b] = await Promise.all([create(member, body), create(member, body)]);
    expect(a.json.id).toBe(b.json.id);
    await h.until(member, a.json.id, 'done');
    expect(h.pushes).toHaveLength(2);
    // Changed in between: the first one went, and the change is not sent.
    const changed = await create(member, { ...body, body: '書き直した {団体名} さんへ' });
    expect(changed.status).toBe(409);
    expect(changed.json).toMatchObject({ message: expect.stringContaining('すでに送信を始めています'), details: { batchId: a.json.id } });
    expect(h.pushes).toHaveLength(2);
  });

  it('refuses the whole batch before anything goes out: no right, someone unknown, an empty text, the month', async () => {
    expect((await create(chair, request())).status).toBeGreaterThanOrEqual(400);
    const unknown = await create(member, request(['合成商店'], { rows: [{ line: 7, title: '居ない人', conversationId: 'lc_0123456789abcdef', cells: ['居ない人', ''] }] }));
    expect(unknown.json.message).toMatch(/^7 行目「居ない人」/);
    expect((await create(member, request(undefined, { body: '{団体}' }))).json.message).toContain('{団体} という列は');
    const empty = await create(member, request(['合成商店'], { body: '{搬入時刻}', rows: [{ line: 2, title: '合成商店', conversationId: ids['合成商店']!, cells: ['合成商店', ''] }] }));
    expect(empty.json.message).toMatch(/^2 行目「合成商店」：/);
    h.lineUsed = 199;
    expect((await create(member, request())).json.message).toContain('上限（200 通）');
    expect((await h.call('GET', '/api/connect/line/oa/usage', { cookie: member.cookie })).json).toEqual({ used: 199, limit: 200 });
    expect(h.pushes).toHaveLength(0);
  });
});

describe('when LINE does not say yes', () => {
  it('asks a lost one again with the same retry key, so that it arrives once', async () => {
    h.lineAnswers.push('lost', 409);
    const made = await create(member, request(['合成商店']));
    await h.settled(member, made.json.id, (d) => expect(d.retryAt).not.toBeNull());
    expect(await h.detail(member, made.json.id)).toMatchObject({ state: 'sending', counts: { waiting: 1 } });
    h.ctx.clock.now += 61_000;
    // 409: LINE already has the message of this key.
    expect(await h.until(member, made.json.id, 'done')).toMatchObject({ counts: { sent: 1 } });
    expect(h.pushes).toHaveLength(2);
    expect(h.pushes[1]!.retryKey).toBe(h.pushes[0]!.retryKey);
  });

  it('keeps the retry key of a lost one when LINE then says it is too busy', async () => {
    h.lineAnswers.push('lost', 429);
    const made = await create(member, request(['合成商店']));
    await h.waitOver(member, made.json.id);
    await vi.waitFor(() => expect(h.pushes).toHaveLength(2), { timeout: 5000 });
    // LINE asks for some minutes of quiet after a 429, longer than the batch waits at first.
    for (let i = 0; i < 6 && (await h.waitOver(member, made.json.id)); i += 1);
    expect(h.pushes).toHaveLength(3);
    expect((await h.until(member, made.json.id, 'done')).counts).toMatchObject({ sent: 1 });
    expect(new Set(h.pushes.map((p) => p.retryKey)).size).toBe(1);
  });

  it('keeps one record of a refused message, so that the conversation cannot send it a second time', async () => {
    h.lineAnswers.push(429);
    const made = await create(member, request(['合成商店']));
    for (let i = 0; i < 6 && (await h.waitOver(member, made.json.id)); i += 1);
    await h.until(member, made.json.id, 'done');
    const { outbox } = (await h.call('GET', `/api/line/conversations/${ids['合成商店']}`, { cookie: member.cookie })).json as { outbox: { id: string; attempts: unknown[] }[] };
    expect(outbox).toHaveLength(1);
    expect(outbox[0]!.attempts).toHaveLength(2);
    expect((await h.call('POST', `/api/line/outbox/${outbox[0]!.id}/retry`, { cookie: member.cookie, body: { expectedAttempts: 2 } })).status).toBe(409);
    expect(h.pushes).toHaveLength(2);
  });

  it('says 結果不明 of a lost one when the rest is given up, and does not send it with the rest later', async () => {
    h.lineAnswers.push('lost');
    const made = await create(member, request());
    await h.settled(member, made.json.id, (d) => expect(d.retryAt).not.toBeNull());
    const stopped = await h.step(member, made.json.id, 'stop', { expectedVersion: (await h.detail(member, made.json.id)).version });
    expect(stopped.json).toMatchObject({ state: 'stopped', counts: { unknown: 1, canceled: 1 } });
    await h.step(member, made.json.id, 'resume', { expectedVersion: stopped.json.version });
    expect((await h.until(member, made.json.id, 'done')).counts).toMatchObject({ unknown: 1, sent: 1 });
    expect(h.pushes.map((p) => p.to)).toEqual([LINE_USERS[0], LINE_USERS[1]]);
  });

  it('says 結果不明 when LINE no longer knows the key, and does not send again', async () => {
    h.lineAnswers.push('lost');
    const made = await create(member, request(['合成商店']));
    await h.settled(member, made.json.id, (d) => expect(d.retryAt).not.toBeNull());
    h.ctx.clock.now += 25 * 3_600_000;
    await h.signInAgain(member, '21000002');
    const done = await h.until(member, made.json.id, 'done');
    expect(done).toMatchObject({ counts: { unknown: 1 } });
    expect(done.items[0]!.error).toContain('確認できませんでした');
    expect(h.pushes).toHaveLength(1);
  });

  it('goes on after someone who cannot be reached, and pauses when the month is used up', async () => {
    h.lineAnswers.push(400, 429);
    const made = await create(member, request(['合成商店', '合成薬局', '合成書店']));
    h.lineUsed = 200;
    const paused = await h.until(member, made.json.id, 'paused');
    expect(paused.items.map((i) => i.status)).toEqual(['failed', 'waiting', 'waiting']);
    expect(paused.reason).toContain('今月の通数の上限（200 通）');
    // The next month: the author goes on, and the one LINE refused for the limit goes out.
    h.lineUsed = 0;
    h.ctx.clock.now += 11 * 60_000;
    await h.step(member, made.json.id, 'resume', { expectedVersion: paused.version });
    expect(await h.until(member, made.json.id, 'done')).toMatchObject({ counts: { sent: 2, failed: 1 } });
  });

  it('stops when the author may no longer send', async () => {
    h.lineAnswers.push('lost');
    const made = await create(member, request());
    await h.settled(member, made.json.id, (d) => expect(d.retryAt).not.toBeNull());
    await grant(member, { send: false });
    h.ctx.clock.now += 61_000;
    const paused = await h.until(member, made.json.id, 'paused');
    expect(paused.reason).toContain('権限がなくなった');
    expect(h.pushes).toHaveLength(1);
  });
});

it('goes on after a restart, and nobody gets it twice', async () => {
  h.lineAnswers.push(200, 'lost');
  const made = await create(member, request(['合成商店', '合成薬局', '合成書店']));
  await h.settled(member, made.json.id, (d) => expect(d.retryAt).not.toBeNull());
  await h.stop();
  h.ctx.clock.now += 61_000;
  await h.start();
  expect(await h.until(member, made.json.id, 'done')).toMatchObject({ counts: { sent: 3 } });
  const keys = h.pushes.map((p) => p.retryKey);
  expect(h.pushes.map((p) => p.to)).toEqual([LINE_USERS[0], LINE_USERS[1], LINE_USERS[1], LINE_USERS[2]]);
  expect(keys[1]).toBe(keys[2]);
});
