import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { expect, vi } from 'vitest';
import { AssistantServiceClient } from '../../src/server/assistant/client.js';
import type { SheetSource } from '../../src/server/connect/sheet-source.js';
import { NameRoster } from '../../src/server/discord-auth/names.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp } from '../../src/server/http/app.js';
import type { FeedRecord } from '../../src/server/line/feed.js';
import type { Fetch } from '../../src/server/line/messaging-api.js';
import { validateLineConfig } from '../../src/server/line/oa-config.js';
import { CommitteeAddresses } from '../../src/server/mailbox/addresses.js';
import type { MailTransport, SmtpError } from '../../src/server/mailbox/smtp.js';
import { MailboxStore } from '../../src/server/mailbox/store.js';
import type { BatchDetail, MailBatchRequest } from '../../src/shared/connect.js';
import { CHAIR, MEMBER, OTHER, PASSWORD, register, setup } from '../discord-auth/helpers.js';
import { seedState, TEST_HOST, TEST_PORT } from '../helpers.js';
import { COLLECTOR, DOMAIN, testMailboxConfig } from '../mailbox/helpers.js';

// The committee's app with sending, the official LINE and connect/ (2026-12-31): the HTTP routes with a recording mail
// server and a recording LINE. Synthetic names, addresses (.example), IDs, keys and tokens only.

export const ORIGIN = `http://${TEST_HOST}`;
const PULL = 'pull-token-synthetic-0001';
const ACCESS = 'access-token-synthetic-0001';
export const LINE_USERS = ['a', 'b', 'c'].map((c) => `U${c.repeat(32)}`);
const SEND = { smtpHost: 'smtp.example.invalid', smtpPort: 465, smtpUser: COLLECTOR, smtpPasswordFile: '/not/read/in/tests', fromName: '合成 医学薬学祭実行委員会', mailboxes: ['contact', 'sponsorship'] };

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Json = any;
type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface Person {
  cookie: string;
  id: string;
}

/** Answers with a table of its own; nothing is asked of Google. */
export const fakeSheets: SheetSource = {
  account: 'sheets-reader@synthetic-project.iam.gserviceaccount.com',
  read: async () => ({ title: '合成の一覧', tabs: [{ id: 0, title: 'シート1' }], tab: { id: 0, title: 'シート1' }, rows: [{ line: 1, cells: ['団体名', 'アドレス'] }] }),
};

export class Harness {
  readonly dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-connect-'));
  readonly ctx = setup();
  app!: FastifyInstance;
  mail!: MailboxStore;
  /** What went to the mail server, and what it answers next (empty: it takes the mail). */
  readonly sent: { to: string[]; raw: string }[] = [];
  readonly answers: (SmtpError | null)[] = [];
  /** While set, the mail server keeps the connection open and answers only when this settles. */
  answering: Promise<void> | null = null;
  readonly notices: { targetIds: string[]; text: string; clientOperationId: string }[] = [];
  readonly pushes: { to: string; text: string; retryKey: string | null }[] = [];
  /** LINE's next answers to a push (empty: 200); 'lost': no answer comes. */
  readonly lineAnswers: (number | 'lost')[] = [];
  lineUsed = 0;
  lineLimit = 200;
  private readonly actors = new Map<string, string>();
  readonly config;
  private records: FeedRecord[] = [];

  constructor(private readonly o: { line?: boolean; connect?: boolean; sheets?: SheetSource | null } = {}) {
    writeFileSync(path.join(this.dir, 'names.json'), JSON.stringify({ version: 1, names: { [CHAIR]: '合成 委員長', [MEMBER]: '合成 太郎', [OTHER]: '合成 花子' } }));
    this.config = testMailboxConfig(path.join(this.dir, 'mail'), { draftBccAddress: `archive@${DOMAIN}`, send: SEND }, randomBytes(32), 'abcdabcdabcdabcd');
    mkdirSync(this.config.dataDir, { recursive: true });
    if (o.connect !== false) this.config.connect = { sheetKey: null };
    if (o.line) {
      this.config.line = validateLineConfig(
        { version: 1, account: { id: 'oa', name: '合成 公式LINE' }, receiver: { url: 'http://receiver.example.invalid:8788' }, send: { apiBase: 'https://api.example.invalid', publicBaseUrl: 'https://app.example.invalid' } },
        this.config.dataDir,
        { pullToken: PULL, accessToken: ACCESS, discordKey: null },
      );
    }
  }

  private readonly transport: MailTransport = {
    send: async (envelope, raw) => {
      await this.answering;
      const answer = this.answers.shift();
      if (answer) throw answer;
      this.sent.push({ to: envelope.to, raw: raw.toString('utf8') });
    },
  };

  private readonly network: Fetch = async (input, init) => {
    const url = new URL(input);
    if (url.host === 'receiver.example.invalid:8788') {
      const after = url.searchParams.get('after') ?? '';
      return new Response(this.records.filter((r) => String(r._key) > after).map((r) => JSON.stringify(r)).join('\n'), { status: 200 });
    }
    if (url.pathname === '/v2/bot/message/push') {
      const body = JSON.parse(String(init.body)) as { to: string; messages: { text?: string }[] };
      this.pushes.push({ to: body.to, text: body.messages[0]?.text ?? '', retryKey: new Headers(init.headers).get('x-line-retry-key') });
      const answer = this.lineAnswers.shift() ?? 200;
      if (answer === 'lost') throw new Error('socket hang up');
      // 409: the message of this retry key was accepted before.
      return new Response('{}', { status: answer, headers: { 'x-line-request-id': `req-${this.pushes.length}`, ...(answer === 409 ? { 'x-line-accepted-request-id': 'req-before' } : {}) } });
    }
    if (url.pathname === '/v2/bot/message/quota') return Response.json({ type: 'limited', value: this.lineLimit });
    if (url.pathname === '/v2/bot/message/quota/consumption') return Response.json({ totalUsage: this.lineUsed });
    return new Response('{}', { status: 200 });
  };

  private readonly botHost = new AssistantServiceClient({
    baseUrl: 'https://bot.example.invalid',
    key: randomBytes(32),
    fetchImpl: async (_input, init) => {
      const { targetIds, text, clientOperationId } = JSON.parse(String(init?.body)) as { targetIds: string[]; text: string; clientOperationId: string };
      this.notices.push({ targetIds, text, clientOperationId });
      return new Response(JSON.stringify({ job: { id: 'j_00000000000000000000', kind: 'remind', state: 'queued' } }), { status: 202, headers: { 'content-type': 'application/json' } });
    },
  });

  /** Google Apps Script's web apps (events.test.ts). */
  gas: Fetch = () => Promise.reject(new Error('no web app here'));

  /** Starts the app (again): the files in the mail folder are the ones it left. */
  async start(): Promise<void> {
    this.mail = new MailboxStore(this.config.dataDir);
    const seed = await seedState();
    this.app = await buildApp({
      store: new StateStore({ ...seed, users: [], grants: [] }, null),
      listenPort: TEST_PORT,
      staticDir: this.dir,
      clock: () => new Date(this.ctx.clock.now).toISOString(),
      auth: { mode: 'discord', publicOrigin: 'https://app.example.invalid', publicHost: 'app.example.invalid', trustedProxies: new Set() },
      discord: { service: this.ctx.service, store: this.ctx.store, config: this.ctx.config, names: new NameRoster(path.join(this.dir, 'names.json')), publicOrigin: null, publicHost: null, trustedProxies: new Set() },
      mailbox: {
        store: this.mail,
        config: this.config,
        addresses: new CommitteeAddresses(this.config.mailboxes, this.config.domainAliases),
        transport: this.transport,
        lineFetch: this.network,
        connectTimes: { mailGapMs: 0, lineGapMs: 0, roundMs: 15 },
        eventFetch: (url, init) => this.gas(url, init),
        ...(this.o.sheets === null ? {} : { sheetSource: this.o.sheets ?? fakeSheets }),
      },
      assistant: { client: this.botHost, bridge: { taskUserFor: (id) => this.actors.get(id) ?? null, taskUsers: () => [...this.actors.values()] } },
    });
    await this.app.ready();
  }

  async stop(): Promise<void> {
    await this.app.close();
    this.mail.close();
  }

  async end(): Promise<void> {
    this.answering = null;
    await this.app?.close();
    try {
      this.mail?.close();
    } catch {
      // closed by stop()
    }
    rmSync(this.dir, { recursive: true, force: true });
  }

  async call(method: Method, url: string, options: { body?: unknown; cookie?: string; raw?: { payload: Buffer; contentType: string } } = {}): Promise<{ status: number; headers: Record<string, unknown>; json: Json; body: string }> {
    const res = await this.app.inject({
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
    return { status: res.statusCode, headers: res.headers, json, body: res.body };
  }

  async signIn(uid: string, studentId: string): Promise<Person> {
    const { initialLoginId } = await register(this.ctx, uid, studentId, []);
    const login = await this.call('POST', '/api/auth/login', { body: { loginId: studentId, password: PASSWORD } });
    expect(login.status).toBe(200);
    const cookie = login.headers['set-cookie'] as string | string[] | undefined;
    this.actors.set(initialLoginId, `discord-${uid}`);
    return { cookie: String(Array.isArray(cookie) ? cookie[0] : cookie).split(';')[0]!, id: initialLoginId };
  }

  /** The same person again, after the sign-in ran out. */
  async signInAgain(who: Person, studentId: string): Promise<void> {
    const login = await this.call('POST', '/api/auth/login', { body: { loginId: studentId, password: PASSWORD } });
    expect(login.status).toBe(200);
    const cookie = login.headers['set-cookie'] as string | string[];
    who.cookie = String(Array.isArray(cookie) ? cookie[0] : cookie).split(';')[0]!;
  }

  /** The chair reviews 協賛; the member writes from it: `direct` sends at once, otherwise each waits for an approval. */
  async people(member: 'direct' | 'approval'): Promise<{ chair: Person; member: Person }> {
    const chair = await this.signIn(CHAIR, '21000001');
    const who = await this.signIn(MEMBER, '21000002');
    await this.grant(chair, { userId: chair.id, mailboxId: 'sponsorship', review: true });
    if (member === 'direct') await this.grant(chair, { userId: who.id, mailboxId: 'sponsorship', send: true });
    return { chair, member: who };
  }

  async grant(chair: Person, body: Record<string, unknown>): Promise<void> {
    expect((await this.call('PUT', '/api/mail/admin/access', { cookie: chair.cookie, body })).status).toBe(200);
  }

  mailRows(method: 'POST' | 'PUT', url: string, who: Person, message: unknown, files: { name: string; content: string }[] = []) {
    const boundary = `----form${randomBytes(8).toString('hex')}`;
    const file = files.map((f) => `--${boundary}\r\nContent-Disposition: form-data; name="attachments"; filename="${f.name}"\r\nContent-Type: application/pdf\r\n\r\n${f.content}\r\n`).join('');
    const payload = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="message"\r\n\r\n${JSON.stringify(message)}\r\n${file}--${boundary}--\r\n`, 'utf8');
    return this.call(method, url, { cookie: who.cookie, raw: { payload, contentType: `multipart/form-data; boundary=${boundary}` } });
  }

  create(who: Person, changes: Partial<MailBatchRequest> = {}, files: { name: string; content: string }[] = []) {
    return this.mailRows('POST', '/api/connect/batches/mail', who, mailBatch(changes), files);
  }

  step(who: Person, id: string, name: string, body: Record<string, unknown>) {
    return this.call('POST', `/api/connect/batches/${id}/${name}`, { cookie: who.cookie, body });
  }

  async detail(who: Person, id: string): Promise<BatchDetail> {
    const res = await this.call('GET', `/api/connect/batches/${id}`, { cookie: who.cookie });
    expect(res.status).toBe(200);
    return res.json as BatchDetail;
  }

  /** Waits until this holds of the batch. */
  settled(who: Person, id: string, check: (d: BatchDetail) => void): Promise<void> {
    return vi.waitFor(async () => check(await this.detail(who, id)), { timeout: 5000, interval: 10 });
  }

  /** Lets the wait after a refusal for now pass: the clock goes to when the batch is taken up again. */
  async waitOver(who: Person, id: string): Promise<boolean> {
    const waits = (d: BatchDetail) => Date.parse(d.retryAt ?? '') > this.ctx.clock.now;
    await this.settled(who, id, (d) => expect(d.state !== 'sending' || waits(d)).toBe(true));
    const { state, retryAt } = await this.detail(who, id);
    if (state !== 'sending') return false;
    this.ctx.clock.now = Date.parse(retryAt!) + 1000;
    return true;
  }

  /** Waits until the batch is in this state. */
  async until(who: Person, id: string, state: BatchDetail['state'], timeout = 5000): Promise<BatchDetail> {
    return vi.waitFor(
      async () => {
        const d = await this.detail(who, id);
        expect(d.state).toBe(state);
        return d;
      },
      { timeout, interval: 10 },
    );
  }

  /** People who wrote to the official LINE: each a 1:1 conversation with this name. */
  linePeople(names: string[]): void {
    const now = this.ctx.clock.now;
    this.records = names.map((name, i) => {
      const at = now - (names.length - i) * 60_000;
      const day = new Date(at + 9 * 3_600_000).toISOString().slice(0, 10).replaceAll('-', '');
      return {
        _key: `ev:${day}:${String(at).padStart(15, '0')}:${String(i).padStart(2, '0')}:${i.toString(16).padStart(8, '0')}`,
        received_at: new Date(at).toISOString(),
        event_type: 'message',
        timestamp: at,
        source_type: 'user',
        user_id: LINE_USERS[i]!,
        display_name: name,
        message_type: 'text',
        message_id: String(700000 + i),
        text: `合成のメッセージ ${i}`,
      };
    });
  }

  /** The conversation of each name, once the receiver's messages were read. */
  async conversations(who: Person, count: number): Promise<Record<string, string>> {
    return vi.waitFor(
      async () => {
        const { recipients } = (await this.call('GET', '/api/line/accounts/oa/broadcast', { cookie: who.cookie })).json as { recipients: { conversationId: string; title: string }[] };
        expect(recipients).toHaveLength(count);
        return Object.fromEntries(recipients.map((r) => [r.title, r.conversationId]));
      },
      { timeout: 5000, interval: 50 },
    );
  }
}

export const row = (line: number, name: string, to: string[] = [`dantai${line}@partner.example`], cells: string[] = [name, `${line}:00`]): MailBatchRequest['rows'][number] => ({ line, title: name, to, cells });

export const mailBatch = (changes: Partial<MailBatchRequest> = {}): MailBatchRequest => ({
  clientToken: randomBytes(12).toString('base64url'),
  source: '合成の一覧 › シート1',
  columns: ['団体名', '搬入時刻'],
  skipped: [],
  mailboxId: 'sponsorship',
  rows: [row(2, '合成商店'), row(3, '合成薬局')],
  subject: '{団体名} 様へ搬入のご案内',
  body: '{団体名} ご担当者様\n\n搬入は {搬入時刻} からです。',
  cc: [],
  bcc: [],
  replyTo: null,
  replyDue: null,
  note: '',
  ...changes,
});

/** The text part of a mail the server built (base64 lines), decoded. */
export function textOf(raw: string): string {
  const text = /Content-Type: text\/plain[^]*?\r\n\r\n([A-Za-z0-9+/=\r\n]+)/.exec(raw)?.[1] ?? '';
  return Buffer.from(text.replace(/\s/g, ''), 'base64').toString('utf8').replace(/\r\n/g, '\n');
}
