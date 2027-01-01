import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NameRoster } from '../../src/server/discord-auth/names.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp } from '../../src/server/http/app.js';
import { CommitteeAddresses } from '../../src/server/mailbox/addresses.js';
import { parseRawMail } from '../../src/server/mailbox/parse.js';
import { loadMailPrivateConfig, MAIL_PRIVATE_CONFIG_FILE, validateMailPrivateConfig } from '../../src/server/mailbox/private-config.js';
import { SmtpError, type MailTransport, type SmtpEnvelope } from '../../src/server/mailbox/smtp.js';
import { MailboxStore } from '../../src/server/mailbox/store.js';
import type { MailSentItem } from '../../src/shared/mailbox.js';
import { seedState, TEST_HOST, TEST_PORT } from '../helpers.js';
import { CHAIR, MEMBER, OTHER, PASSWORD, register, setup } from '../discord-auth/helpers.js';
import { ADM, ALIAS_DOMAIN, COLLECTOR, DOMAIN, ingest, OUTSIDE, rawMail, SPONSOR, testMailboxConfig } from './helpers.js';

// 個人情報送信モード (2026-12-31): the mail goes out by a server that keeps no copy, without the BCC to the archive, and
// this app keeps only that it was sent. Synthetic addresses only (.example); the "ID card" is a marker, not a picture.

const ARCHIVE = `archive@${DOMAIN}`;
const SEND = { smtpHost: 'smtp.example.invalid', smtpPort: 465, smtpUser: COLLECTOR, smtpPasswordFile: '/not/read/in/tests', fromName: '合成 医学薬学祭実行委員会', mailboxes: ['contact', 'sponsorship'] };
const ORIGIN = `http://${TEST_HOST}`;
/** What may be left nowhere: in the text, in the file, and as the file's name. */
const BODY = 'SYNTHETIC-PRIVATE-BODY-4711';
const FILE = 'SYNTHETIC-LICENCE-BYTES-0815';
const FILENAME = 'synthetic-licence-name.pdf';
const MINUTE = 60_000;

let dir: string;
let ctx: ReturnType<typeof setup>;
let mail: MailboxStore;
let app: FastifyInstance;
let key: Buffer;
interface Sent {
  envelope: SmtpEnvelope;
  raw: Buffer;
}
const sent: Sent[] = [];
const privately: Sent[] = [];
let failNext: SmtpError | null = null;

const transport = (to: Sent[]): MailTransport => ({
  async send(envelope, raw) {
    if (failNext) {
      const err = failNext;
      failNext = null;
      throw err;
    }
    to.push({ envelope, raw });
  },
});

async function build(on = true) {
  const config = testMailboxConfig(path.join(dir, 'mail'), { draftBccAddress: ARCHIVE, send: SEND }, key, 'abcdabcdabcdabcd');
  mail = new MailboxStore(config.dataDir);
  const seed = await seedState();
  app = await buildApp({
    store: new StateStore({ ...seed, users: [], grants: [] }, null),
    listenPort: TEST_PORT,
    staticDir: dir,
    clock: () => new Date(ctx.clock.now).toISOString(),
    auth: { mode: 'discord', publicOrigin: 'https://app.example.invalid', publicHost: 'app.example.invalid', trustedProxies: new Set() },
    discord: { service: ctx.service, store: ctx.store, config: ctx.config, names: new NameRoster(path.join(dir, 'names.json')), publicOrigin: null, publicHost: null, trustedProxies: new Set() },
    mailbox: {
      store: mail,
      config: { ...config, mailPrivate: on ? { host: 'relay.example.invalid', port: 465, security: 'tls' } : null },
      addresses: new CommitteeAddresses(config.mailboxes, config.domainAliases),
      transport: transport(sent),
      privateTransport: transport(privately),
      sendDueIntervalMs: 15,
    },
  });
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-mail-private-'));
  writeFileSync(path.join(dir, 'names.json'), JSON.stringify({ version: 1, names: { [CHAIR]: '合成 委員長', [MEMBER]: '合成 太郎', [OTHER]: '合成 花子' } }));
  ctx = setup();
  key = randomBytes(32);
  sent.length = 0;
  privately.length = 0;
  failNext = null;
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

function form(message: unknown, files = [{ name: FILENAME, content: FILE }]): { payload: Buffer; contentType: string } {
  const boundary = `----form${randomBytes(8).toString('hex')}`;
  const file = files.map((f) => `--${boundary}\r\nContent-Disposition: form-data; name="attachments"; filename="${f.name}"\r\nContent-Type: application/pdf\r\n\r\n${f.content}\r\n`).join('');
  return { payload: Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="message"\r\n\r\n${JSON.stringify(message)}\r\n${file}--${boundary}--\r\n`, 'utf8'), contentType: `multipart/form-data; boundary=${boundary}` };
}

const message = (changes: Record<string, unknown> = {}) => ({
  clientToken: randomBytes(12).toString('base64url'),
  mailboxId: 'sponsorship',
  to: [`取引先 ご担当者様 <${OUTSIDE}>`],
  cc: [],
  bcc: [],
  subject: '車両の予約に必要な書類',
  body: `取引先 ご担当者様\n\n${BODY}`,
  replyToReceiptId: null,
  markThreadDone: false,
  privateSend: { memo: '搬入の車の予約' },
  ...changes,
});

/** An account that sends from 協賛 at once. */
async function sender() {
  const chair = await signIn(CHAIR, '21000001');
  await call('PUT', '/api/mail/admin/access', { cookie: chair.cookie, body: { userId: chair.id, mailboxId: 'sponsorship', send: true } });
  return chair;
}
/** The author whose mail waits, and the reviewer. */
async function people() {
  const chair = await signIn(CHAIR, '21000001');
  const author = await signIn(MEMBER, '21000002');
  const reviewer = await signIn(OTHER, '21000003');
  await call('PUT', '/api/mail/admin/access', { cookie: chair.cookie, body: { userId: reviewer.id, mailboxId: 'sponsorship', review: true } });
  return { chair, author, reviewer };
}

const sentBox = async (cookie: string, query = '') => (await call('GET', `/api/mail/sent${query}`, { cookie })).json as { items: MailSentItem[]; total: number };
const put = (raw: Buffer, o: Parameters<typeof ingest>[4] = {}) => ingest(app, key, TEST_HOST, raw, { now: ctx.clock.now, ...o });

/** Every file of the mail folder (the database, its -wal and the attachments), as bytes to look for a text in. */
function everythingKept(): string {
  const files = readdirSync(path.join(dir, 'mail'), { recursive: true, withFileTypes: true }).filter((e) => e.isFile());
  return files.map((e) => `${e.name}\n${readFileSync(path.join(e.parentPath, e.name)).toString('latin1')}`).join('\n');
}
function expectNothingKept(): void {
  const kept = everythingKept();
  for (const never of [BODY, FILE, FILENAME]) expect(kept.includes(never), never).toBe(false);
}

describe('mail-private.json', () => {
  const ok = { version: 1, smtpHost: 'smtp-relay.gmail.com' };

  it('names a server that keeps no copy; the account is the one of "send"', () => {
    expect(validateMailPrivateConfig(ok)).toEqual({ host: 'smtp-relay.gmail.com', port: 465, security: 'tls' });
    expect(validateMailPrivateConfig({ ...ok, smtpPort: 587 })).toEqual({ host: 'smtp-relay.gmail.com', port: 587, security: 'starttls' });
    expect(validateMailPrivateConfig(JSON.parse(readFileSync(path.resolve('deploy/unified/mail-private.example.json'), 'utf8')))).toEqual({ host: 'smtp-relay.gmail.com', port: 587, security: 'starttls' });
    // Gmail's own server puts the mail into the sent mail: the copy this mode is there to avoid.
    expect(() => validateMailPrivateConfig({ ...ok, smtpHost: 'smtp.gmail.com' })).toThrow(/送信済みに本文と添付が残ります/);
    for (const bad of [null, [], { smtpHost: ok.smtpHost }, { ...ok, version: 2 }, { ...ok, smtpPort: 25 }, { ...ok, smtpHost: 'SMTP-Relay.gmail.com' }, { ...ok, smtpHost: 'relay' }, { ...ok, smtpPassword: 'x' }]) {
      expect(() => validateMailPrivateConfig(bad)).toThrow(/mail-private\.json/);
    }
  });

  it('is off without the file, and says so when it cannot be read', () => {
    const folder = path.join(dir, 'config');
    mkdirSync(folder);
    const mailConfig = path.join(folder, 'mailbox.json');
    expect(loadMailPrivateConfig(mailConfig)).toBeNull();
    // Notepad's BOM is read over.
    writeFileSync(path.join(folder, MAIL_PRIVATE_CONFIG_FILE), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(JSON.stringify(ok))]));
    expect(loadMailPrivateConfig(mailConfig)?.host).toBe('smtp-relay.gmail.com');
    writeFileSync(path.join(folder, MAIL_PRIVATE_CONFIG_FILE), '{');
    expect(() => loadMailPrivateConfig(mailConfig)).toThrow(/JSON として読み込めません/);
  });
});

describe('a server without the mode', () => {
  it('does not offer it, and refuses such a mail instead of sending it the ordinary way', async () => {
    await build(false);
    const chair = await sender();
    expect((await call('GET', '/api/mail/send/options', { cookie: chair.cookie })).json).not.toHaveProperty('privateSend');
    const refused = await call('POST', '/api/mail/send', { cookie: chair.cookie, raw: form(message()) });
    expect(refused.status).toBe(503);
    expect(refused.json).toMatchObject({ error: 'send_unavailable', message: expect.stringContaining('個人情報送信モード') });
    expect([sent, privately]).toEqual([[], []]);
    expect((await sentBox(chair.cookie)).total).toBe(0);
    expect((await call('POST', '/api/mail/send', { cookie: chair.cookie, raw: form(message({ privateSend: null })) })).status).toBe(200);
    expect([sent.length, privately.length]).toEqual([1, 0]);
  });
});

describe('sending in the mode', () => {
  beforeEach(() => build());

  it('goes out by the other server without the archive, and leaves only that it was sent', async () => {
    const chair = await sender();
    const member = await signIn(MEMBER, '21000002');
    expect((await call('GET', '/api/mail/send/options', { cookie: chair.cookie })).json.privateSend).toEqual({ committeeDomains: [DOMAIN, ALIAS_DOMAIN] });
    const m = message({ cc: ['cc@partner.example'], bcc: ['bcc@partner.example', OUTSIDE] });
    const res = await call('POST', '/api/mail/send', { cookie: chair.cookie, raw: form(m) });
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ status: 'sent', receiptId: null, threadId: null, threadDone: false, replyWait: 'none', privateSend: true });
    expect(sent).toHaveLength(0);
    expect(privately).toHaveLength(1);
    expect(privately[0]!.envelope).toEqual({ from: COLLECTOR, to: [OUTSIDE, 'cc@partner.example', 'bcc@partner.example'] });
    const p = await parseRawMail(privately[0]!.raw);
    expect(p).toMatchObject({ from: { address: SPONSOR }, subject: '車両の予約に必要な書類', text: expect.stringContaining(BODY) });
    expect(p.attachments.map((a) => [a.filename, a.content.toString()])).toEqual([[FILENAME, FILE]]);
    // The memo is the committee's own: it never goes out.
    expect(p.text).not.toContain('搬入の車の予約');

    // The same form again (its answer was lost): the first result, and nothing sent.
    expect((await call('POST', '/api/mail/send', { cookie: chair.cookie, raw: form(m) })).json).toMatchObject({ status: 'sent', privateSend: true });
    expect(privately).toHaveLength(1);

    // Everyone who reads the committee mail sees the record, with every recipient.
    const box = await sentBox(member.cookie);
    expect(box.items).toHaveLength(1);
    expect(box.items[0]).toMatchObject({
      state: 'sent',
      mailbox: { id: 'sponsorship' },
      via: 'app',
      senderName: '合成 委員長',
      threadId: null,
      subject: '車両の予約に必要な書類',
      to: [OUTSIDE],
      recipients: 3,
      attachments: 1,
      reason: null,
      privateSend: { to: [OUTSIDE], cc: ['cc@partner.example'], bcc: ['bcc@partner.example'], memo: '搬入の車の予約' },
    });
    // Found by its subject, its recipients and its memo.
    for (const [q, n] of [['書類', 1], ['bcc@partner', 1], ['車の予約 車両', 1], ['名刺', 0]] as const) expect([q, (await sentBox(member.cookie, `?q=${encodeURIComponent(q)}`)).total]).toEqual([q, n]);
    expect((await sentBox(member.cookie, '?mine=1')).total).toBe(0);
    expect((await sentBox(chair.cookie, '?mine=1&mailboxId=sponsorship')).total).toBe(1);

    // No message, no file, and nothing of them in the audit or anywhere in the folder.
    expect(mail.db.prepare('SELECT count(*) AS n FROM messages').get()).toEqual({ n: 0 });
    expect(JSON.stringify(mail.audit(20))).not.toMatch(/partner\.example|車両|搬入/);
    expectNothingKept();
  });

  it('answers a thread: the thread is set to 完了 and says that a reply was sent, and by whom', async () => {
    const chair = await sender();
    await put(rawMail({ messageId: 'root@partner.example', to: SPONSOR, subject: '予約の件' }));
    const threadId = (await call('GET', '/api/inbox', { cookie: chair.cookie })).json.items[0].threadId;
    const receiptId = (await call('GET', `/api/threads/${threadId}`, { cookie: chair.cookie })).json.receipts[0].receiptId;
    const m = message({ subject: 'Re: 予約の件', replyToReceiptId: receiptId, markThreadDone: true });
    const res = await call('POST', '/api/mail/send', { cookie: chair.cookie, raw: form(m) });
    expect(res.json).toMatchObject({ status: 'sent', receiptId: null, threadId, threadDone: true, privateSend: true });
    expect((await parseRawMail(privately[0]!.raw)).inReplyTo).toBe('root@partner.example');
    const thread = (await call('GET', `/api/threads/${threadId}`, { cookie: chair.cookie })).json;
    expect(thread.receipts).toHaveLength(1);
    expect(thread.receipts[0].triage.status).toBe('done');
    expect(thread.privateReplies).toMatchObject([{ senderName: '合成 委員長', subject: 'Re: 予約の件', attachments: 1, replyTo: { threadId }, privateSend: { to: [OUTSIDE], memo: '搬入の車の予約' } }]);
    expect((await call('POST', '/api/mail/send', { cookie: chair.cookie, raw: form(m) })).json).toMatchObject({ threadId, privateSend: true });

    // What comes back is an ordinary mail: it is kept, in the same thread.
    const ownId = (await parseRawMail(privately[0]!.raw)).messageId!;
    expect((await put(rawMail({ to: SPONSOR, subject: 'Re: 予約の件', inReplyTo: ownId, references: ['root@partner.example', ownId], text: '受け取りました。' }))).json.status).toBe('stored');
    expect((await call('GET', `/api/threads/${threadId}`, { cookie: chair.cookie })).json.receipts).toHaveLength(2);
    expectNothingKept();
  });

  it('refuses incompatible fields and keeps the memo without truncation', async () => {
    const chair = await sender();
    await call('PUT', '/api/mail/admin/access', { cookie: chair.cookie, body: { userId: chair.id, mailboxId: 'sponsorship', edit: true } });
    for (const [field, changes] of [
      ['sendAt', { sendAt: new Date(ctx.clock.now + 60 * MINUTE).toISOString() }],
      ['replyDue', { replyDue: '2099-01-01' }],
      ['privateMemo', { privateSend: { memo: '合成\u0000メモ' } }],
      ['to', { to: [] }],
      // BCC alone takes the From address in To for an ordinary mail: the text and the files would stay in that mailbox.
      ['to', { to: [], bcc: ['bcc@partner.example'] }],
    ] as const) {
      const res = await call('POST', '/api/mail/send', { cookie: chair.cookie, raw: form(message(changes)) });
      expect([field, res.status, res.json.details?.field]).toEqual([field, 422, field]);
    }
    expect(privately).toHaveLength(0);
    // The memo may be empty.
    expect((await call('POST', '/api/mail/send', { cookie: chair.cookie, raw: form(message({ privateSend: { memo: '  ' } })) })).status).toBe(200);
    expect((await sentBox(chair.cookie)).items[0]!.privateSend!.memo).toBe('');
    const longMemo = '合成メモ'.repeat(600);
    expect((await call('POST', '/api/mail/send', { cookie: chair.cookie, raw: form(message({ privateSend: { memo: longMemo } })) })).status).toBe(200);
    expect((await sentBox(chair.cookie)).items.map((item) => item.privateSend?.memo)).toContain(longMemo);
    expectNothingKept();
  });

  it('keeps the record of one the server refused; sent again the ordinary way it is an ordinary mail', async () => {
    const chair = await sender();
    failNext = new SmtpError('recipient', 550, 'no', 'メールサーバーが受け付けませんでした（550）。');
    const m = message();
    expect((await call('POST', '/api/mail/send', { cookie: chair.cookie, raw: form(m) })).status).toBe(502);
    expect((await sentBox(chair.cookie)).items[0]).toMatchObject({ state: 'failed', subject: m.subject, reason: expect.stringContaining('宛先'), privateSend: { to: [OUTSIDE] } });
    expect((await call('POST', '/api/mail/send', { cookie: chair.cookie, raw: form({ ...m, privateSend: null }) })).json).not.toHaveProperty('privateSend');
    expect([sent.length, privately.length]).toEqual([1, 0]);
    const box = await sentBox(chair.cookie);
    expect(box.items).toHaveLength(1);
    expect(box.items[0]).toMatchObject({ state: 'sent', threadId: expect.any(String) });
    expect(box.items[0]).not.toHaveProperty('privateSend');
  });

  it('says to ask the other side when nobody knows whether it went out (the sent mail never has it)', async () => {
    const chair = await sender();
    failNext = new SmtpError('data', null, 'unknown', 'メールサーバーとの通信が途中で切れました。');
    const m = message();
    const first = await call('POST', '/api/mail/send', { cookie: chair.cookie, raw: form(m) });
    expect(first.json).toMatchObject({ error: 'send_unknown', message: expect.stringContaining('送信箱には試行の記録が残ります') });
    const again = await call('POST', '/api/mail/send', { cookie: chair.cookie, raw: form(m) });
    expect([again.status, again.json.error]).toEqual([409, 'send_unknown']);
    expect(again.json.message).not.toContain('Gmail');
    expect((await sentBox(chair.cookie, '?state=problem')).items[0]).toMatchObject({ state: 'unknown', privateSend: { memo: '搬入の車の予約' } });
    expectNothingKept();
  });

  it('does not take in a copy that comes back, but does take mail from others with the same Message-ID', async () => {
    const chair = await sender();
    await call('POST', '/api/mail/send', { cookie: chair.cookie, raw: form(message({ to: [ADM] })) });
    const raw = privately[0]!.raw;
    expect((await put(raw, { id: 'copy-1' })).json).toEqual({ status: 'skipped', mailboxes: [] });
    expect((await put(raw, { id: 'copy-2', source: 'backfill' })).json.status).toBe('skipped');
    expectNothingKept();
    const { messageId } = await parseRawMail(raw);
    expect(messageId).toMatch(/^p\.[a-z0-9]+\.[a-f0-9]{24}@/);
    expect((await put(rawMail({ messageId: messageId!, to: SPONSOR, subject: '別の人のメール' }))).json.status).toBe('stored');
  });

  it('keeps a "not delivered" notice without the mail it carries', async () => {
    const chair = await sender();
    await call('POST', '/api/mail/send', { cookie: chair.cookie, raw: form(message({ cc: ['cc@partner.example'] })) });
    const original = privately[0]!.raw.toString('latin1');
    const { messageId } = await parseRawMail(privately[0]!.raw);
    const notice = (from: string, id: string) =>
      Buffer.from(
        [
          `From: Mail Delivery Subsystem <${from}>`,
          `To: ${SPONSOR}`,
          'Subject: Delivery Status Notification (Failure)',
          'Date: Tue, 13 Oct 2026 10:00:00 +0900',
          `Message-ID: <${randomBytes(6).toString('hex')}@mail.example>`,
          'MIME-Version: 1.0',
          'Content-Type: multipart/report; report-type=delivery-status; boundary="r"',
          '',
          '--r',
          'Content-Type: text/plain; charset=UTF-8',
          '',
          `Your message was not delivered. ${BODY}`,
          '--r',
          'Content-Type: message/delivery-status',
          '',
          'Reporting-MTA: dns; mail.example',
          '',
          `Final-Recipient: rfc822; ${OUTSIDE.toUpperCase()}`,
          `Original-Recipient: rfc822; ${BODY}@elsewhere.example`,
          'Action: failed',
          'Status: 5.1.1',
          'Diagnostic-Code: smtp; 550-5.1.1 The email account that you tried to reach',
          ` does not exist. ${BODY}`,
          '--r',
          'Content-Type: message/rfc822',
          '',
          original.replaceAll(messageId!, id),
          '--r--',
          '',
        ].join('\r\n'),
        'latin1',
      );
    expect((await put(notice('mailer-daemon@mail.example', messageId!))).json.status).toBe('stored');
    const thread = (await call('GET', '/api/inbox', { cookie: chair.cookie })).json.items[0];
    const kept = (await call('GET', `/api/threads/${thread.threadId}`, { cookie: chair.cookie })).json.receipts[0];
    expect(kept.subject).toBe('Delivery Status Notification (Failure)');
    expect(kept.attachments).toEqual([]);
    const text = JSON.stringify(kept);
    for (const said of ['車両の予約に必要な書類', OUTSIDE, `届かなかった、または遅れている宛先：${OUTSIDE}`, '配信状況コード：5.1.1', '送信箱']) expect(text).toContain(said);
    // The one who did get it is not named, nor an address the mail never went to.
    for (const unsaid of ['cc@partner.example', 'elsewhere.example']) expect(kept.body ?? text).not.toContain(unsaid);
    expect(text).not.toContain('The email account that you tried to reach');
    expectNothingKept();

    // Nor of a notice without the machine-readable part whose sender's address could not be read (2027-01-01).
    const plain = ['From: postmaster@mail.example <MAILER-DAEMON@mail.example>', `To: ${SPONSOR}`, 'Subject: failure notice', 'Date: Tue, 13 Oct 2026 10:00:00 +0900', `Message-ID: <${randomBytes(6).toString('hex')}@mail.example>`, '', `Message-ID: <${messageId!}>`, BODY, ''].join('\r\n');
    expect((await put(Buffer.from(plain, 'latin1'))).json.status).toBe('stored');
    expectNothingKept();

    // The notice of any other mail stays as it came.
    expect((await put(notice('mailer-daemon@mail.example', `other.${'0'.repeat(24)}@${DOMAIN}`))).json.status).toBe('stored');
    expect(everythingKept()).toContain(BODY);
  });
});

describe('asking for an approval in the mode', () => {
  beforeEach(() => build());

  it('keeps the text and the file until it is sent, and nothing of them afterwards', async () => {
    const { author, reviewer } = await people();
    const asked = await call('POST', '/api/mail/approvals', { cookie: author.cookie, raw: form({ ...message({ cc: ['cc@partner.example'] }), note: '宛先を確認してください。' }) });
    expect(asked.status).toBe(201);
    expect(asked.json).toMatchObject({ state: 'pending', privateSend: true, canSetDue: false, message: { to: [`取引先 ご担当者様 <${OUTSIDE}>`], body: expect.stringContaining(BODY), privateSend: { memo: '搬入の車の予約' } }, attachments: [{ filename: FILENAME }] });
    // A version of the app from before finds no recipient in it, so it cannot send it with the copy to the archive.
    expect(JSON.parse((mail.db.prepare('SELECT message_json FROM send_requests').get() as { message_json: string }).message_json)).toMatchObject({ to: [], cc: [], bcc: [], body: '' });

    const id = asked.json.id as string;
    // The reviewer changes the text, and cannot give it a time.
    const { to, cc, bcc, subject } = asked.json.message;
    const edited = await call('PATCH', `/api/mail/approvals/${id}`, { cookie: reviewer.cookie, body: { expectedVersion: 1, to, cc, bcc, subject, body: `${BODY} 追記`, replyTo: null, replyDue: null } });
    expect(edited.json).toMatchObject({ version: 2, changedFields: ['body'], message: { privateSend: { memo: '搬入の車の予約' } } });
    const timed = await call('POST', `/api/mail/approvals/${id}/approve`, { cookie: reviewer.cookie, body: { expectedVersion: 2, sendAt: new Date(ctx.clock.now + 60 * MINUTE).toISOString() } });
    expect([timed.status, timed.json.details?.field]).toEqual([422, 'sendAt']);

    const done = await call('POST', `/api/mail/approvals/${id}/approve`, { cookie: reviewer.cookie, body: { expectedVersion: 2, sendAt: null, comment: '送信しました。' } });
    expect(done.json).toMatchObject({ state: 'sent', privateSend: true, sentThreadId: null, attachments: [], message: { to, cc, body: '', subject, privateSend: { memo: '搬入の車の予約' } } });
    expect([sent.length, privately.length]).toEqual([0, 1]);
    expect(privately[0]!.envelope.to).toEqual([OUTSIDE, 'cc@partner.example']);
    expect((await parseRawMail(privately[0]!.raw)).text).toContain(`${BODY} 追記`);
    expect((await sentBox(author.cookie)).items[0]).toMatchObject({ senderName: '合成 太郎', subject, privateSend: { to: [OUTSIDE], cc: ['cc@partner.example'] } });
    expectNothingKept();
  });

  it('keeps neither the files a reviewer changed nor their names', async () => {
    const { author, reviewer } = await people();
    const added = 'synthetic-second-name.pdf';
    const change = ({ message: m, version }: { message: Record<string, unknown>; version: number }) => ({ expectedVersion: version, to: m.to, cc: m.cc, bcc: m.bcc, subject: m.subject, body: m.body, replyTo: null, replyDue: null, keepAttachments: [] });
    const nothing = () => {
      expectNothingKept();
      expect(everythingKept()).not.toContain(added);
    };
    const asked = (await call('POST', '/api/mail/approvals', { cookie: author.cookie, raw: form({ ...message(), note: '' }) })).json;
    const edited = await call('PATCH', `/api/mail/approvals/${asked.id}`, { cookie: reviewer.cookie, raw: form(change(asked), [{ name: added, content: FILE }]) });
    expect(edited.json).toMatchObject({ version: 2, changedFields: ['attachments'], attachments: [{ filename: added }] });
    expect(edited.json.history.at(-1)).toMatchObject({ action: 'edited', detail: '添付ファイル（削除：1 件／追加：1 件）' });
    expect((await call('POST', `/api/mail/approvals/${asked.id}/approve`, { cookie: reviewer.cookie, body: { expectedVersion: 2, sendAt: null } })).json.state).toBe('sent');
    expect(privately[0]!.raw.toString('latin1')).toContain(added);
    nothing();

    // Asked for as an ordinary mail, its files changed, returned, and asked for again in the mode.
    const plain = (await call('POST', '/api/mail/approvals', { cookie: author.cookie, raw: form({ ...message({ privateSend: null }), note: '' }) })).json;
    const named = (await call('PATCH', `/api/mail/approvals/${plain.id}`, { cookie: reviewer.cookie, raw: form(change(plain), [{ name: added, content: FILE }]) })).json;
    expect(named.history.at(-1).detail).toContain(added);
    await call('POST', `/api/mail/approvals/${plain.id}/return`, { cookie: reviewer.cookie, body: { expectedVersion: 2, comment: '個人情報送信モードで送ってください。' } });
    const again = await call('PUT', `/api/mail/approvals/${plain.id}`, { cookie: author.cookie, raw: form({ ...message(), note: '', expectedVersion: 3, keepAttachments: [0] }, []) });
    expect(again.json).toMatchObject({ state: 'pending', privateSend: true });
    const gone = await call('POST', `/api/mail/approvals/${plain.id}/withdraw`, { cookie: author.cookie, body: { expectedVersion: 4 } });
    expect(gone.json.history.filter((h: { action: string }) => h.action === 'edited')).toMatchObject([{ detail: '添付ファイル' }]);
    nothing();
  });

  it('takes no time from the author either', async () => {
    const { author } = await people();
    const res = await call('POST', '/api/mail/approvals', { cookie: author.cookie, raw: form({ ...message({ sendAt: new Date(ctx.clock.now + 60 * MINUTE).toISOString() }), note: '' }) });
    expect([res.status, res.json.details?.field]).toEqual([422, 'sendAt']);
    expectNothingKept();
  });

  it('keeps it while it is returned, and nothing once it is withdrawn', async () => {
    const { author, reviewer } = await people();
    const asked = (await call('POST', '/api/mail/approvals', { cookie: author.cookie, raw: form({ ...message(), note: '' }) })).json;
    const returned = await call('POST', `/api/mail/approvals/${asked.id}/return`, { cookie: reviewer.cookie, body: { expectedVersion: 1, comment: '宛先が違います。' } });
    expect(returned.json).toMatchObject({ state: 'returned', message: { body: expect.stringContaining(BODY) }, attachments: [{ filename: FILENAME }] });
    const again = await call('PUT', `/api/mail/approvals/${asked.id}`, { cookie: author.cookie, raw: form({ ...message({ to: ['right@partner.example'] }), note: '', expectedVersion: 2, keepAttachments: [0] }, []) });
    expect(again.json).toMatchObject({ state: 'pending', privateSend: true, attachments: [{ filename: FILENAME }] });
    const gone = await call('POST', `/api/mail/approvals/${asked.id}/withdraw`, { cookie: author.cookie, body: { expectedVersion: 3 } });
    expect(gone.json).toMatchObject({ state: 'withdrawn', message: { to: ['right@partner.example'], body: '' }, attachments: [] });
    expect(privately).toHaveLength(0);
    expectNothingKept();
  });

  it('keeps nothing when nobody knows whether it went out; a refused one waits as it was', async () => {
    const { author, reviewer } = await people();
    const asked = (await call('POST', '/api/mail/approvals', { cookie: author.cookie, raw: form({ ...message(), note: '' }) })).json;
    failNext = new SmtpError('connect', null, 'no', 'メールサーバーに接続できませんでした。');
    expect((await call('POST', `/api/mail/approvals/${asked.id}/approve`, { cookie: reviewer.cookie, body: { expectedVersion: 1, sendAt: null } })).status).toBe(502);
    const waiting = (await call('GET', `/api/mail/approvals/${asked.id}`, { cookie: reviewer.cookie })).json;
    expect(waiting).toMatchObject({ state: 'pending', message: { body: expect.stringContaining(BODY) }, attachments: [{ filename: FILENAME }] });
    failNext = new SmtpError('data', null, 'unknown', 'メールサーバーとの通信が途中で切れました。');
    expect((await call('POST', `/api/mail/approvals/${asked.id}/approve`, { cookie: reviewer.cookie, body: { expectedVersion: waiting.version, sendAt: null } })).json.error).toBe('send_unknown');
    expect((await call('GET', `/api/mail/approvals/${asked.id}`, { cookie: author.cookie })).json).toMatchObject({ state: 'unknown', message: { body: '' }, attachments: [] });
    expectNothingKept();
  });

  it('settles one that was being sent when the app stopped', async () => {
    const { author } = await people();
    const ask = async () => (await call('POST', '/api/mail/approvals', { cookie: author.cookie, raw: form({ ...message(), note: '' }) })).json.id as string;
    const [notTaken, cutOff, ordinary] = [await ask(), await ask(), (await call('POST', '/api/mail/approvals', { cookie: author.cookie, raw: form({ ...message({ privateSend: null }), note: '' }, []) })).json.id as string];
    const before = new Date(ctx.clock.now - 11 * MINUTE).toISOString();
    mail.db.prepare("UPDATE send_requests SET state='sending', updated_at=?").run(before);
    const token = (mail.db.prepare('SELECT send_token FROM send_requests WHERE id=?').get(cutOff) as { send_token: string }).send_token;
    mail.claimOutgoing(
      { id: 'og_0000000000000001', client_token: token, user_id: author.id, mailbox_id: 'sponsorship', internet_message_id: `x@${DOMAIN}`, reply_to_id: null, recipients: 1, bcc_json: '[]', size: 1, created_at: before },
      { subject: '件名', to: [OUTSIDE], cc: [], bcc: [], attachments: 1, memo: '' },
    );
    const stateOf = (id: string) => (mail.db.prepare('SELECT state FROM send_requests WHERE id=?').get(id) as { state: string }).state;
    await expect.poll(() => [stateOf(notTaken), stateOf(cutOff)]).toEqual(['pending', 'unknown']);
    // Any other request is left as it was (its screen says 送信できたか不明).
    expect(stateOf(ordinary)).toBe('sending');
    expect((await call('GET', `/api/mail/approvals/${cutOff}`, { cookie: author.cookie })).json).toMatchObject({ message: { body: '' }, attachments: [] });
    expect((await call('GET', `/api/mail/approvals/${notTaken}`, { cookie: author.cookie })).json).toMatchObject({ message: { body: expect.stringContaining(BODY) }, attachments: [{ filename: FILENAME }] });
  });
});

describe('the draft of a mail that turned to the mode', () => {
  it('is gone from the file once it is deleted', async () => {
    await build();
    const chair = await sender();
    const content = { mailboxId: 'sponsorship', to: OUTSIDE, cc: '', bcc: '', replyTo: '', subject: '件名', body: BODY, replyDue: '', dueSentence: false, note: '', clientToken: randomBytes(12).toString('base64url'), attachments: [{ filename: FILENAME, size: FILE.length }] };
    const draft = await call('POST', '/api/mail/drafts', { cookie: chair.cookie, body: { content } });
    expect(draft.status).toBe(201);
    expect(everythingKept()).toContain(BODY);
    expect((await app.inject({ method: 'DELETE', url: `/api/mail/drafts/${draft.json.id}`, headers: { host: TEST_HOST, origin: ORIGIN, 'x-smm-csrf': '1', cookie: chair.cookie } })).statusCode).toBeLessThan(300);
    expectNothingKept();
  });
});
