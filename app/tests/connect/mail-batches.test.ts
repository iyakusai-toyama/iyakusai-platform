import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SmtpError } from '../../src/server/mailbox/smtp.js';
import { OTHER } from '../discord-auth/helpers.js';
import { Harness, mailBatch, row, textOf, type Person } from './harness.js';

// 差し込み送信 of mail (2026-12-31), over HTTP with a recording mail server. Synthetic addresses (.example) only.

let h: Harness;
beforeEach(async () => {
  h = new Harness();
  await h.start();
});
afterEach(() => h.end());

const PDF = { name: 'map.pdf', content: '%PDF-synthetic' };
const statuses = (d: { items: { status: string }[] }) => d.items.map((i) => i.status);
const actions = (d: { history: { action: string }[] }) => d.history.map((x) => x.action);
const refused = (code: number, temporary = false) => new SmtpError('recipient', code, 'no', temporary ? '合成の一時的な拒否' : '合成の拒否');
const eventually = (check: () => void | Promise<void>) => vi.waitFor(check, { timeout: 5000, interval: 10 });

describe('sending one mail for each row', () => {
  it('writes each row into its own mail, with the shared files, and says what became of each', async () => {
    const { member } = await h.people('direct');
    const made = await h.create(member, { cc: ['cc@partner.example'], skipped: [{ line: 4, title: '合成書店', reason: 'アドレスがありません' }] }, [PDF]);
    expect(made.status).toBe(201);
    expect(made.json).toMatchObject({ kind: 'mail', state: 'sending', count: 2, mine: true, source: '合成の一覧 › シート1', attachments: [{ filename: 'map.pdf' }] });
    const done = await h.until(member, made.json.id, 'done');
    expect(done).toMatchObject({ counts: { sent: 2, waiting: 0, failed: 0 }, reason: null, skipped: [{ line: 4, title: '合成書店', reason: 'アドレスがありません' }] });
    expect(actions(done)).toEqual(['started', 'finished']);
    expect(h.sent).toHaveLength(2);
    expect(h.sent.map((m) => m.to.filter((a) => a.startsWith('dantai')))).toEqual([['dantai2@partner.example'], ['dantai3@partner.example']]);
    // CC and the record's address on every one; nobody sees another row's address.
    for (const m of h.sent) expect(m.to).toEqual(expect.arrayContaining(['cc@partner.example', 'archive@committee.example']));
    expect(h.sent[0]!.raw).not.toContain('dantai3');
    expect(textOf(h.sent[0]!.raw)).toBe('合成商店 ご担当者様\n\n搬入は 2:00 からです。');
    expect(h.sent.every((m) => m.raw.includes('map.pdf'))).toBe(true);
    // Each is in 送信済み like any other mail, and the item opens it.
    const box = (await h.call('GET', '/api/mail/sent?mailboxId=sponsorship', { cookie: member.cookie })).json;
    expect(box.total).toBe(2);
    expect(done.items.every((i) => /^th_[0-9a-f]{16}$/.test(i.threadId ?? ''))).toBe(true);
    // One mail as it went out; the file is no longer kept once all went out.
    expect((await h.call('GET', `/api/connect/batches/${done.id}/items/1`, { cookie: member.cookie })).json).toEqual({ to: 'dantai3@partner.example', subject: '合成薬局 様へ搬入のご案内', body: '合成薬局 ご担当者様\n\n搬入は 3:00 からです。' });
    expect((await h.call('GET', `/api/connect/batches/${done.id}/files/0`, { cookie: member.cookie })).status).toBe(404);
  });

  it('takes the draft of its form with it; a draft keeps which table was used, not its rows', async () => {
    const { member } = await h.people('direct');
    const request = mailBatch();
    const content = { mailboxId: 'sponsorship', to: '', cc: '', bcc: '', replyTo: '', subject: request.subject, body: request.body, replyDue: '', dueSentence: true, note: '', clientToken: request.clientToken, attachments: [], table: { source: request.source, rows: 2 } };
    const draft = await h.call('POST', '/api/mail/drafts', { cookie: member.cookie, body: { content } });
    expect(draft.json).toMatchObject({ content: { table: { source: '合成の一覧 › シート1', rows: 2 } } });
    expect((await h.call('POST', '/api/mail/drafts', { cookie: member.cookie, body: { content: { ...content, table: { ...content.table, cells: ['合成商店'] } } } })).status).toBe(400);
    expect((await h.create(member, request)).status).toBe(201);
    expect((await h.call('GET', '/api/mail/drafts', { cookie: member.cookie })).json.drafts).toEqual([]);
  });

  it('answers the same form a second time with the batch it made', async () => {
    const { chair, member } = await h.people('direct');
    const request = mailBatch();
    const first = await h.create(member, request);
    const again = await h.create(member, request);
    expect(again.json.id).toBe(first.json.id);
    await h.until(member, first.json.id, 'done');
    expect(h.sent).toHaveLength(2);
    // Someone else's token is not answered with it.
    await h.grant(chair, { userId: chair.id, mailboxId: 'sponsorship', send: true });
    expect((await h.create(chair, request)).status).toBe(409);
  });

  it('says so when the form was changed after its first request was taken, and sends nothing of the change', async () => {
    const { member } = await h.people('direct');
    const request = mailBatch();
    const first = await h.create(member, request, [PDF]);
    await h.until(member, first.json.id, 'done');
    for (const [changes, files] of [[{ body: '書き直した {団体名} 様へ' }, [PDF]], [{ cc: ['cc@partner.example'] }, [PDF]], [{ rows: [row(2, '合成商店')] }, [PDF]], [{}, []], [{}, [{ ...PDF, name: 'other.pdf' }]]] as const) {
      const changed = await h.create(member, { ...request, ...changes } as typeof request, [...files]);
      expect(changed.status).toBe(409);
      expect(changed.json).toMatchObject({ message: expect.stringContaining('すでに送信を始めています'), details: { batchId: first.json.id } });
    }
    expect((await h.create(member, request, [PDF])).json.id).toBe(first.json.id);
    expect(h.sent).toHaveLength(2);
  });

  it('takes far more than 30 an hour, and leaves the 30 of the mails sent by hand', { timeout: 60_000 }, async () => {
    const { member } = await h.people('direct');
    const made = await h.create(member, { rows: Array.from({ length: 45 }, (_, i) => row(i + 2, `合成 ${i}`)) });
    await h.until(member, made.json.id, 'done', 40_000);
    expect(h.sent).toHaveLength(45);
    const single = { clientToken: 'single-mail-token-0001', mailboxId: 'sponsorship', to: ['a@partner.example'], cc: [], bcc: [], subject: '合成', body: '合成', replyToReceiptId: null, markThreadDone: false };
    expect((await h.mailRows('POST', '/api/mail/send', member, single)).status).toBe(200);
    // The names of a batch's mails are not for the screen: they would not be counted.
    expect((await h.mailRows('POST', '/api/mail/send', member, { ...single, clientToken: 'connect-0123456789abcdef' })).status).toBe(422);
  });

  it('refuses the whole batch, with the row, before anything goes out', async () => {
    const { member } = await h.people('direct');
    const bad = await h.create(member, { rows: [row(2, '合成商店'), row(3, '合成薬局', ['not an address'])] });
    expect(bad.status).toBe(422);
    expect(bad.json.message).toMatch(/^3 行目「合成薬局」：/);
    expect((await h.create(member, { body: '{ブース} の {団体名}' })).json.message).toContain('{ブース} という列は、読み込んだ表にありません');
    expect((await h.create(member, { rows: [] })).json.message).toContain('1 行以上');
    expect((await h.create(member, { rows: [row(2, '合成商店', undefined, ['合成商店'])] })).json.message).toContain('列の数が合いません');
    // An empty subject made by an empty cell is a mail without a subject.
    expect((await h.create(member, { subject: '{団体名}', rows: [row(2, '（名前なし）', undefined, ['', '9:00'])] })).json.message).toMatch(/^2 行目「（名前なし）」：/);
    // A long cell many times over: too long before it is written.
    const long = await h.create(member, { subject: '合成', body: '{団体名}'.repeat(5000), rows: [row(2, '合成商店', undefined, ['長'.repeat(2000), '9:00'])] });
    expect(long.status).toBe(422);
    expect(long.json.message).toMatch(/^2 行目「合成商店」：本文は、.*100,000 文字以内/);
    expect(h.sent).toHaveLength(0);
    expect((await h.call('GET', '/api/connect/batches?kind=mail', { cookie: member.cookie })).json).toEqual({ review: [], open: [], done: [], doneMore: false });
  });
});

describe('when the mail server refuses', () => {
  it('waits and goes on by itself, the refused mail after the ones not tried yet', async () => {
    const { member } = await h.people('direct');
    h.answers.push(refused(421, true));
    const made = await h.create(member);
    await eventually(async () => expect((await h.detail(member, made.json.id)).retryAt).not.toBeNull());
    const waiting = await h.detail(member, made.json.id);
    expect(waiting).toMatchObject({ state: 'sending', counts: { waiting: 2 } });
    expect(waiting.reason).toContain('合成の一時的な拒否');
    expect(h.sent).toHaveLength(0);
    h.ctx.clock.now += 61_000;
    expect(await h.until(member, made.json.id, 'done')).toMatchObject({ counts: { sent: 2 }, reason: null });
    expect(h.sent.map((m) => m.to[0])).toEqual(['dantai3@partner.example', 'dantai2@partner.example']);
  });

  it('does not let one that is refused every time hold up the others', async () => {
    const { member } = await h.people('direct');
    h.answers.push(refused(452, true), null, null, refused(452, true));
    const made = await h.create(member, { rows: [2, 3, 4].map((n) => row(n, `合成 ${n}`)) });
    await h.waitOver(member, made.json.id);
    await h.settled(member, made.json.id, (d) => expect(d.counts).toMatchObject({ sent: 2, waiting: 1 }));
    await h.waitOver(member, made.json.id);
    expect((await h.until(member, made.json.id, 'done')).counts).toMatchObject({ sent: 3 });
    expect(h.sent.map((m) => m.to[0])).toEqual(['dantai3@partner.example', 'dantai4@partner.example', 'dantai2@partner.example']);
  });

  it('tells the author of each run of refusals, not only of the first', async () => {
    const { member } = await h.people('direct');
    h.answers.push(refused(421, true), refused(421, true), refused(421, true), null, refused(421, true), refused(421, true), refused(421, true));
    const made = await h.create(member);
    for (let i = 0; i < 6; i += 1) await h.waitOver(member, made.json.id);
    await h.until(member, made.json.id, 'done');
    await eventually(() => expect(h.notices).toHaveLength(2));
    expect(new Set(h.notices.map((n) => n.clientOperationId)).size).toBe(2);
  });

  it('keeps the reason of one that was refused for good, goes on, tells the author, and sends it again when asked', async () => {
    const { member } = await h.people('direct');
    h.answers.push(refused(550));
    const made = await h.create(member, {}, [PDF]);
    const done = await h.until(member, made.json.id, 'done');
    expect(statuses(done)).toEqual(['failed', 'sent']);
    expect(done.items[0]!.error).toContain('合成の拒否');
    await eventually(() => expect(h.notices).toHaveLength(1));
    expect(h.notices[0]!.text).toContain('送信できなかった分が 1 件');
    expect(h.notices[0]!.text).toContain(`approval=${made.json.id}`);
    // The file is still there for the second try.
    expect((await h.step(member, made.json.id, 'retry', { expectedVersion: done.version })).status).toBe(200);
    expect(statuses(await h.until(member, made.json.id, 'done'))).toEqual(['sent', 'sent']);
    expect(h.sent.every((m) => m.raw.includes('map.pdf'))).toBe(true);
    expect(h.sent.map((m) => m.to[0])).toEqual(['dantai3@partner.example', 'dantai2@partner.example']);
  });

  it('never sends again what may have gone out', async () => {
    const { member } = await h.people('direct');
    h.answers.push(new SmtpError('data', null, 'unknown', '合成の切断'));
    const made = await h.create(member);
    const done = await h.until(member, made.json.id, 'done');
    expect(statuses(done)).toEqual(['unknown', 'sent']);
    expect((await h.step(member, made.json.id, 'retry', { expectedVersion: done.version })).status).toBe(409);
    expect(h.sent).toHaveLength(1);
  });

  it('pauses after three refusals in a row, and for the day\'s limit at once', async () => {
    const { member } = await h.people('direct');
    const rows = Array.from({ length: 6 }, (_, i) => row(i + 2, `合成 ${i}`));
    h.answers.push(refused(550), refused(550), refused(550));
    const made = await h.create(member, { rows });
    const paused = await h.until(member, made.json.id, 'paused');
    expect(paused.counts).toMatchObject({ failed: 3, waiting: 3 });
    expect(paused.reason).toContain('続けて 3 件');
    expect((await h.call('GET', '/api/mail/status', { cookie: member.cookie })).json.approvals).toMatchObject({ failed: 1 });
    h.answers.push(new SmtpError('data', 550, 'no', '合成の 1 日の上限', true));
    await h.step(member, made.json.id, 'resume', { expectedVersion: paused.version });
    const again = await eventuallyPaused(member, made.json.id, '1 日の上限');
    expect(again.counts).toMatchObject({ failed: 3, waiting: 3 });
    await h.step(member, made.json.id, 'resume', { expectedVersion: again.version });
    expect((await h.until(member, made.json.id, 'done')).counts).toMatchObject({ failed: 3, sent: 3 });
  });

  const eventuallyPaused = (who: Person, id: string, words: string) =>
    vi.waitFor(
      async () => {
        const d = await h.detail(who, id);
        expect(d.reason).toContain(words);
        return d;
      },
      { timeout: 5000, interval: 10 },
    );
});

describe('a person\'s steps', () => {
  it('stops after the mail being handed over, goes on, and ends without the rest', async () => {
    const { member } = await h.people('direct');
    let answer!: () => void;
    h.answering = new Promise((resolve) => (answer = resolve));
    const made = await h.create(member, { rows: Array.from({ length: 4 }, (_, i) => row(i + 2, `合成 ${i}`)) });
    await eventually(async () => expect(statuses(await h.detail(member, made.json.id))[0]).toBe('sending'));
    const paused = await h.step(member, made.json.id, 'pause', { expectedVersion: made.json.version });
    expect(paused.json).toMatchObject({ state: 'paused', reason: null });
    answer();
    await eventually(async () => expect((await h.detail(member, made.json.id)).counts).toMatchObject({ sent: 1, waiting: 3 }));
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(h.sent).toHaveLength(1);
    // An old screen's version is a conflict.
    expect((await h.step(member, made.json.id, 'resume', { expectedVersion: made.json.version })).status).toBe(409);
    const stopped = await h.step(member, made.json.id, 'stop', { expectedVersion: paused.json.version });
    expect(stopped.json).toMatchObject({ state: 'stopped', counts: { sent: 1, canceled: 3 } });
    // The rest can still be sent later.
    await h.step(member, made.json.id, 'resume', { expectedVersion: stopped.json.version });
    expect((await h.until(member, made.json.id, 'done')).counts).toMatchObject({ sent: 4, canceled: 0 });
    expect(new Set(h.sent.map((m) => m.to[0])).size).toBe(4);
  });

  it('sends the refused ones again after the rest was given up, and leaves the rest', async () => {
    const { member } = await h.people('direct');
    h.answers.push(refused(550), refused(421, true));
    const made = await h.create(member, { rows: [2, 3, 4].map((n) => row(n, `合成 ${n}`)) });
    await h.settled(member, made.json.id, (d) => expect(d.retryAt).not.toBeNull());
    const stopped = await h.step(member, made.json.id, 'stop', { expectedVersion: (await h.detail(member, made.json.id)).version });
    expect(stopped.json).toMatchObject({ state: 'stopped', counts: { failed: 1, canceled: 2 } });
    await h.step(member, made.json.id, 'retry', { expectedVersion: stopped.json.version });
    // Over again, with the two still not sent: it neither goes on for ever nor holds up another one.
    expect(await h.until(member, made.json.id, 'stopped')).toMatchObject({ counts: { sent: 1, canceled: 2, waiting: 0 } });
    const other = await h.create(member);
    await h.until(member, other.json.id, 'done');
    expect(h.sent).toHaveLength(3);
  });

  it('is done, not paused, when the last mail went out meanwhile', async () => {
    const { member } = await h.people('direct');
    let answer!: () => void;
    h.answering = new Promise((resolve) => (answer = resolve));
    const made = await h.create(member, { rows: [row(2, '合成商店')] });
    await eventually(async () => expect(statuses(await h.detail(member, made.json.id))).toEqual(['sending']));
    await h.step(member, made.json.id, 'pause', { expectedVersion: made.json.version });
    answer();
    expect((await h.until(member, made.json.id, 'done')).counts).toMatchObject({ sent: 1 });
  });

  it('stops when the author\'s right to send is taken back, and goes on when it is given again', async () => {
    const { chair, member } = await h.people('direct');
    let answer!: () => void;
    h.answering = new Promise((resolve) => (answer = resolve));
    const made = await h.create(member);
    await eventually(async () => expect(statuses(await h.detail(member, made.json.id))[0]).toBe('sending'));
    await h.grant(chair, { userId: member.id, mailboxId: 'sponsorship', send: false });
    answer();
    const paused = await h.until(member, made.json.id, 'paused');
    expect(paused.counts).toMatchObject({ sent: 1, waiting: 1 });
    await h.grant(chair, { userId: member.id, mailboxId: 'sponsorship', send: true });
    await h.step(member, made.json.id, 'resume', { expectedVersion: paused.version });
    await h.until(member, made.json.id, 'done');
    expect(h.sent).toHaveLength(2);
  });
});

describe('after a restart', () => {
  it('goes on with the rest and sends nothing twice', async () => {
    const { member } = await h.people('direct');
    const made = await h.create(member, { rows: Array.from({ length: 3 }, (_, i) => row(i + 2, `合成 ${i}`)) });
    const paused = await h.step(member, made.json.id, 'pause', { expectedVersion: made.json.version });
    // One of them was being handed over; the app closes after its result is kept.
    await h.stop();
    const before = h.sent.length;
    expect(before).toBeLessThan(3);
    await h.start();
    if (paused.status === 200) await h.step(member, made.json.id, 'resume', { expectedVersion: paused.json.version });
    await h.until(member, made.json.id, 'done');
    expect(h.sent.map((m) => m.to[0]).sort()).toEqual(['dantai2@partner.example', 'dantai3@partner.example', 'dantai4@partner.example']);
  });

  it('asks the mailbox what became of one that was cut off, and says 結果不明 when that is not known', async () => {
    const { member } = await h.people('direct');
    const made = await h.create(member, { rows: Array.from({ length: 3 }, (_, i) => row(i + 2, `合成 ${i}`)) });
    await h.until(member, made.json.id, 'done');
    await h.stop();
    // As a power cut would have left it: all three handed over, one recorded as sent, one never reached the mailbox's
    // record, one recorded as being sent.
    const { DatabaseSync } = await import('node:sqlite');
    const path = await import('node:path');
    const connect = new DatabaseSync(path.join(h.dir, 'mail', 'connect.sqlite3'));
    const tokens = (connect.prepare('SELECT token FROM batch_items ORDER BY idx').all() as { token: string }[]).map((t) => t.token);
    connect.exec("UPDATE batch_items SET status='sending', ref=NULL, at=NULL; UPDATE batches SET state='sending', finished_at=NULL");
    connect.close();
    const mail = new DatabaseSync(path.join(h.dir, 'mail', 'mail.sqlite3'));
    mail.prepare('DELETE FROM outgoing WHERE client_token=?').run(tokens[1]!);
    mail.prepare("UPDATE outgoing SET status='sending', message_id=NULL WHERE client_token=?").run(tokens[2]!);
    mail.close();
    h.sent.length = 0;
    await h.start();
    const done = await h.until(member, made.json.id, 'done');
    expect(statuses(done)).toEqual(['sent', 'sent', 'unknown']);
    expect(h.sent.map((m) => m.to[0])).toEqual(['dantai3@partner.example']);
  });
});

describe('mail that needs an approval', () => {
  it('waits as one request; the reviewer reads the text and every row and approves; then all go out', async () => {
    const { chair, member } = await h.people('approval');
    const outsider = await h.signIn(OTHER, '21000003');
    const made = await h.create(member, { note: '初めての案内です。' }, [PDF]);
    expect(made.json).toMatchObject({ state: 'pending', note: '初めての案内です。', canReview: false, canControl: true });
    await eventually(() => expect(h.notices).toHaveLength(1));
    expect(h.notices[0]!.text).toContain('2 通');
    expect((await h.call('GET', '/api/mail/status', { cookie: chair.cookie })).json.approvals).toMatchObject({ toReview: 1 });
    const list = (await h.call('GET', '/api/connect/batches?kind=mail', { cookie: chair.cookie })).json;
    expect(list.review.map((b: { id: string }) => b.id)).toEqual([made.json.id]);
    const seen = await h.detail(chair, made.json.id);
    expect(seen).toMatchObject({ canReview: true, body: mailBatch().body, items: [{ title: '合成商店', to: 'dantai2@partner.example' }, { title: '合成薬局' }], form: null });
    expect((await h.call('GET', `/api/connect/batches/${made.json.id}/files/0`, { cookie: chair.cookie })).body).toBe('%PDF-synthetic');
    // The author cannot approve their own, by the address or otherwise; others do not learn that it exists.
    expect((await h.step(member, made.json.id, 'approve', { expectedVersion: 1 })).status).toBe(403);
    expect((await h.step(member, made.json.id, 'resume', { expectedVersion: 1 })).status).toBe(409);
    for (const url of ['', '/items/0', '/files/0']) expect((await h.call('GET', `/api/connect/batches/${made.json.id}${url}`, { cookie: outsider.cookie })).status).toBe(404);
    for (const name of ['approve', 'pause', 'stop', 'retry', 'withdraw']) expect((await h.step(outsider, made.json.id, name, { expectedVersion: 1 })).status).toBe(404);
    expect(h.sent).toHaveLength(0);
    expect((await h.step(chair, made.json.id, 'approve', { expectedVersion: 1 })).status).toBe(200);
    const done = await h.until(member, made.json.id, 'done');
    expect(actions(done)).toEqual(['submitted', 'approved', 'finished']);
    expect(done.decidedByName).toBe('合成 委員長');
    expect(h.sent).toHaveLength(2);
    expect((await h.call('GET', '/api/connect/batches?kind=mail', { cookie: chair.cookie })).json.done.map((b: { id: string }) => b.id)).toEqual([made.json.id]);
  });

  it('gives the reviewer the checks of every row, and the author the words that came with the approval', async () => {
    const { chair, member } = await h.people('approval');
    const outsider = await h.signIn(OTHER, '21000003');
    // 2027-01-15 is a Friday: only the second row's date has the wrong weekday. No row has a signature.
    const made = await h.create(member, { body: '{団体名} ご担当者様\n\n搬入は {搬入時刻} です。', rows: [row(2, '合成商店', undefined, ['合成商店', '2027年1月15日（金）']), row(3, '合成薬局', undefined, ['合成薬局', '2027年1月15日（月）'])] });
    const checks = (who: Person) => h.call('GET', `/api/connect/batches/${made.json.id}/checks`, { cookie: who.cookie });
    const seen = await checks(chair);
    expect(seen.status, seen.body).toBe(200);
    const found = seen.json.findings as { text: string; rows: { count: number; all: boolean; first: { line: number } } }[];
    expect(found.find((f) => f.text.includes('曜日が違います'))?.rows).toMatchObject({ count: 1, all: false, first: { line: 3 } });
    expect(found.find((f) => f.text.includes('署名が見当たりません'))?.rows).toMatchObject({ count: 2, all: true });
    expect((await checks(member)).json).toEqual({ findings: [] });
    expect((await checks(outsider)).status).toBe(404);

    expect((await h.step(chair, made.json.id, 'approve', { expectedVersion: 1, comment: '次からは曜日も確認してください' })).json).toMatchObject({ approvalComment: '次からは曜日も確認してください', returnComment: null });
    const done = await h.until(member, made.json.id, 'done');
    expect(done).toMatchObject({ approvalComment: '次からは曜日も確認してください', returnComment: null });
    expect(done.history.find((x) => x.action === 'approved')?.detail).toBe('次からは曜日も確認してください');
    // The notice says that there are words, and not what they are.
    await eventually(() => expect(h.notices.some((n) => n.text.includes('承認') && n.text.includes('申し送り'))).toBe(true));
    expect(h.notices.every((n) => !n.text.includes('曜日も確認'))).toBe(true);
  });

  it('comes back with the reviewer\'s words, opens in the form again, and waits once more', async () => {
    const { chair, member } = await h.people('approval');
    const made = await h.create(member, {}, [PDF]);
    expect((await h.step(chair, made.json.id, 'return', { expectedVersion: 1, comment: '時刻を太字に' })).json).toMatchObject({ state: 'returned', returnComment: '時刻を太字に', form: null });
    const back = await h.detail(member, made.json.id);
    expect(back.form).toEqual({ rows: mailBatch().rows });
    expect((await h.call('GET', '/api/mail/status', { cookie: member.cookie })).json.approvals).toMatchObject({ returned: 1 });
    const url = `/api/connect/batches/${made.json.id}/mail`;
    const next = mailBatch({ rows: back.form!.rows.slice(0, 1), subject: '改めて {団体名} 様へ', expectedVersion: back.version, keepAttachments: [0] });
    expect((await h.mailRows('PUT', url, member, { ...next, expectedVersion: 1 })).status).toBe(409);
    // Nobody approves mail from there.
    expect((await h.mailRows('PUT', url, member, { ...next, mailboxId: 'contact' })).status).toBe(403);
    expect((await h.mailRows('PUT', url, chair, next)).status).toBe(403);
    const again = await h.mailRows('PUT', url, member, next);
    expect(again.json).toMatchObject({ state: 'pending', count: 1, returnComment: null, attachments: [{ filename: 'map.pdf' }] });
    await h.step(chair, made.json.id, 'approve', { expectedVersion: again.json.version });
    await h.until(member, made.json.id, 'done');
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]!.raw).toContain('map.pdf');
  });

  it('comes back without words too, and can go from another mailbox, whose reviewers have it from then on', async () => {
    const { chair, member } = await h.people('approval');
    const other = await h.signIn(OTHER, '21000003');
    const made = await h.create(member);
    expect((await h.step(chair, made.json.id, 'return', { expectedVersion: 1, comment: ' ' })).json).toMatchObject({ state: 'returned', returnComment: null });
    await h.grant(chair, { userId: other.id, mailboxId: 'contact', review: true });
    const again = await h.mailRows('PUT', `/api/connect/batches/${made.json.id}/mail`, member, mailBatch({ mailboxId: 'contact', expectedVersion: 2 }));
    expect(again.json).toMatchObject({ state: 'pending', from: { id: 'contact' } });
    expect((await h.step(other, made.json.id, 'approve', { expectedVersion: again.json.version })).status).toBe(200);
    await h.until(member, made.json.id, 'done');
    expect(h.sent[0]!.raw).toMatch(/^From:[^<]*<contact@/m);
  });

  it('goes by the author\'s own right once their mail no longer needs an approval', async () => {
    const { chair, member } = await h.people('approval');
    const made = await h.create(member);
    const back = await h.step(chair, made.json.id, 'return', { expectedVersion: 1, comment: '時刻を太字に' });
    await h.grant(chair, { userId: member.id, mailboxId: 'sponsorship', send: true });
    let answer!: () => void;
    h.answering = new Promise((resolve) => (answer = resolve));
    const again = await h.mailRows('PUT', `/api/connect/batches/${made.json.id}/mail`, member, mailBatch({ expectedVersion: back.json.version }));
    expect(again.json).toMatchObject({ state: 'sending', decidedByName: null });
    await eventually(async () => expect(statuses(await h.detail(member, made.json.id))[0]).toBe('sending'));
    await h.grant(chair, { userId: member.id, mailboxId: 'sponsorship', send: false });
    answer();
    expect((await h.until(member, made.json.id, 'paused')).counts).toMatchObject({ sent: 1, waiting: 1 });
  });

  it('answers a resubmission asked twice with the same request, and says so when it was changed in between', async () => {
    const { chair, member } = await h.people('approval');
    const made = await h.create(member);
    const back = await h.step(chair, made.json.id, 'return', { expectedVersion: 1, comment: '時刻を太字に' });
    const url = `/api/connect/batches/${made.json.id}/mail`;
    const next = mailBatch({ subject: '改めて {団体名} 様へ', expectedVersion: back.json.version });
    const again = await h.mailRows('PUT', url, member, next);
    expect((await h.mailRows('PUT', url, member, next)).json).toMatchObject({ state: 'pending', version: again.json.version });
    const changed = await h.mailRows('PUT', url, member, { ...next, subject: '三度目の {団体名} 様へ' });
    expect(changed.status).toBe(409);
    expect(changed.json).toMatchObject({ message: expect.stringContaining('すでに承認を依頼しています'), details: { batchId: made.json.id } });
    expect((await h.detail(chair, made.json.id)).subject).toBe('改めて {団体名} 様へ');
  });

  it('is withdrawn by its author, and then nothing goes out', async () => {
    const { chair, member } = await h.people('approval');
    const made = await h.create(member);
    expect((await h.step(chair, made.json.id, 'withdraw', { expectedVersion: 1 })).status).toBe(403);
    expect((await h.step(member, made.json.id, 'withdraw', { expectedVersion: 1 })).json).toMatchObject({ state: 'withdrawn', counts: { canceled: 2 } });
    expect((await h.step(chair, made.json.id, 'approve', { expectedVersion: 2 })).status).toBe(409);
    expect((await h.step(member, made.json.id, 'resume', { expectedVersion: 2 })).status).toBe(409);
    expect(h.sent).toHaveLength(0);
  });

  it('is not passed by when the mark is set while a batch goes out', async () => {
    const { chair, member } = await h.people('direct');
    let answer!: () => void;
    h.answering = new Promise((resolve) => (answer = resolve));
    const made = await h.create(member);
    await eventually(async () => expect(statuses(await h.detail(member, made.json.id))[0]).toBe('sending'));
    await h.grant(chair, { userId: member.id, mailboxId: 'sponsorship', approval: true });
    answer();
    const paused = await h.until(member, made.json.id, 'paused');
    expect(paused.reason).toContain('承認');
    expect(h.sent).toHaveLength(1);
  });
});

describe('who may use it', () => {
  it('reads a sheet and makes a batch only with a right to send', async () => {
    const { member } = await h.people('direct');
    const outsider = await h.signIn(OTHER, '21000003');
    const url = 'https://docs.google.com/spreadsheets/d/1syntheticSpreadsheetId0000000000000000000/edit';
    expect((await h.call('POST', '/api/connect/sheet', { cookie: member.cookie, body: { url } })).json.title).toBe('合成の一覧');
    expect((await h.call('GET', '/api/mail/send/options', { cookie: member.cookie })).json.connect).toEqual({ sheetAccount: 'sheets-reader@synthetic-project.iam.gserviceaccount.com' });
    // With a reviewer of 協賛, everyone may write from it for an approval; without one nobody else may.
    const chairless = new Harness();
    await chairless.start();
    try {
      const nobody = await chairless.signIn(OTHER, '21000003');
      expect((await chairless.call('POST', '/api/connect/sheet', { cookie: nobody.cookie, body: { url } })).status).toBe(403);
      expect((await chairless.create(nobody)).status).toBe(403);
      expect((await chairless.call('POST', '/api/connect/sheet', { body: { url } })).status).toBe(401);
    } finally {
      await chairless.end();
    }
    expect((await h.create(outsider)).json.state).toBe('pending');
  });

  it('does not exist without connect.json', async () => {
    const off = new Harness({ connect: false });
    await off.start();
    try {
      const { member } = await off.people('direct');
      expect((await off.call('POST', '/api/connect/sheet', { cookie: member.cookie, body: { url: 'x' } })).status).toBe(404);
      expect((await off.call('GET', '/api/connect/batches?kind=mail', { cookie: member.cookie })).status).toBe(404);
      expect((await off.call('GET', '/api/mail/send/options', { cookie: member.cookie })).json.connect).toBeUndefined();
    } finally {
      await off.end();
    }
  });

  it('only takes pasted tables without a key', async () => {
    const pasted = new Harness({ sheets: null });
    await pasted.start();
    try {
      const { member } = await pasted.people('direct');
      expect((await pasted.call('GET', '/api/mail/send/options', { cookie: member.cookie })).json.connect).toEqual({ sheetAccount: null });
      expect((await pasted.call('POST', '/api/connect/sheet', { cookie: member.cookie, body: { url: 'https://docs.google.com/spreadsheets/d/1syntheticSpreadsheetId0000000000000000000/edit' } })).json.message).toContain('貼り付けて');
    } finally {
      await pasted.end();
    }
  });
});
