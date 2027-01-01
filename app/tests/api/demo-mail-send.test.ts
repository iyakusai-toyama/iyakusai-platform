import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DemoMailStatusResponse, MailApprovalDetail, MailApprovalsResponse, MailSendOptions, MailSentResponse } from '../../src/shared/mailbox.js';
import { APPROVAL_NEEDED } from '../../src/shared/mailbox.js';
import type { GasQueueResponse } from '../../src/shared/gasConnect.js';
import type { GasListenersResponse } from '../../src/shared/gasEvents.js';
import type { MailDraftsResponse } from '../../src/shared/mailDrafts.js';
import { loadConfig } from '../../src/server/config.js';
import { DEMO_MAIL_DIR, FULL_USER_ID } from '../../src/server/demo-extras/context.js';
import { SESSION_COOKIE } from '../../src/server/http/app.js';
import { composeServer, type ServerRuntime } from '../../src/server/runtime.js';
import { ADMIN, EDITOR_A, EDITOR_C, TEST_HOST } from '../helpers.js';

// The demo's sending (2026-12-16, demo-extras/mail-send.ts): with the full data, the synthetic current members write
// mail, keep drafts, ask for and give approvals, set their signature and see the 送信箱. Nothing goes out (模擬送信):
// the transport does nothing and the global fetch is never used. The access-only administrator (R13) and the basic demo
// have none of it. The real composition.

let dir: string;
let fetchSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'iyakusai-demo-mail-'));
  // Nothing may go out: a call would fail the send and is counted below.
  fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('no network in this test'));
});
afterEach(() => {
  fetchSpy.mockRestore();
  rmSync(dir, { recursive: true, force: true });
});

const start = (data: 'full' | 'basic') => composeServer(loadConfig({ SMM_AUTH_MODE: 'demo', SMM_DATA_FILE: join(dir, 'state.json') }, { demoData: data }));

async function call(runtime: ServerRuntime, userId: string, method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, body?: unknown) {
  const res = await runtime.app.inject({ method, url, headers: { host: TEST_HOST, cookie: `${SESSION_COOKIE}=${userId}` }, ...(body !== undefined ? { payload: body as object } : {}) });
  return { status: res.statusCode, body: res.body, json: <T>() => res.json() as T };
}

/** multipart/form-data as the browser's FormData sends it. */
function form(message: unknown): { payload: Buffer; contentType: string } {
  const boundary = `----form${randomBytes(8).toString('hex')}`;
  const payload = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="message"\r\n\r\n${JSON.stringify(message)}\r\n--${boundary}--\r\n`, 'utf8');
  return { payload, contentType: `multipart/form-data; boundary=${boundary}` };
}

async function post(runtime: ServerRuntime, userId: string, url: string, message: unknown) {
  const f = form(message);
  const res = await runtime.app.inject({ method: 'POST', url, headers: { host: TEST_HOST, cookie: `${SESSION_COOKIE}=${userId}`, 'content-type': f.contentType }, payload: f.payload });
  return { status: res.statusCode, body: res.body, json: <T>() => res.json() as T };
}

const token = () => randomBytes(12).toString('hex');
const mail = (mailboxId: string, subject: string) => ({ clientToken: token(), mailboxId, to: ['来場予定者サンプル9 <visitor9@visitor.example>'], cc: [], bcc: [], subject, body: '合成の本文です。', replyToReceiptId: null, markThreadDone: false });

const sent = async (runtime: ServerRuntime) => (await call(runtime, FULL_USER_ID, 'GET', '/api/mail/sent')).json<MailSentResponse>();
const drafts = async (runtime: ServerRuntime, userId = FULL_USER_ID) => (await call(runtime, userId, 'GET', '/api/mail/drafts')).json<MailDraftsResponse>().drafts;
const counts = async (runtime: ServerRuntime, userId: string) => (await call(runtime, userId, 'GET', '/api/demo/mail')).json<DemoMailStatusResponse>().approvals;

describe('the demo sending (full data)', () => {
  it('lets u-full send at once (模擬送信), keep drafts and set a signature; the sent mail shows in the 送信箱 only', async () => {
    const runtime = await start('full');
    try {
      expect((await call(runtime, FULL_USER_ID, 'GET', '/api/session')).json<{ user: Record<string, unknown> }>().user).toMatchObject({ id: FULL_USER_ID, sharedMailReader: true, demoMail: true });
      const options = (await call(runtime, FULL_USER_ID, 'GET', '/api/mail/send/options')).json<MailSendOptions>();
      expect(options).toMatchObject({ enabled: true, mock: true, fromName: '学園祭実行委員会（デモ）', bcc: 'record@shared-mail.example', approvalMailboxIds: [] });
      expect(options.from.map((f) => f.mailboxId)).toEqual(['mbx-support', 'mbx-sales', 'mbx-billing']);

      // The seed: three sent mails (one in 個人情報送信モード, of which only the record is kept), one draft, one request waiting for u-full.
      const before = await sent(runtime);
      expect(before.total).toBe(3);
      expect(before.items.map((i) => i.subject)).toEqual(['車両の予約に必要な書類の送付', '請求書の受領のご連絡', '当日の入場のご案内']);
      expect(before.items[0]).toMatchObject({ state: 'sent', threadId: null, attachments: 1, privateSend: { to: ['reserve@rentacar.example'], cc: [], bcc: [] } });
      expect(options.privateSend).toBeDefined();
      expect((await drafts(runtime)).map((d) => d.subject)).toEqual(['出展ブースの配置について']);
      expect(await counts(runtime, FULL_USER_ID)).toEqual({ toReview: 1, returned: 0, asked: 2 });

      const result = await post(runtime, FULL_USER_ID, '/api/mail/send', mail('mbx-support', 'デモの模擬送信'));
      expect(result.status, result.body).toBe(200);
      expect(result.json()).toMatchObject({ status: 'sent' });
      const after = await sent(runtime);
      expect(after.total).toBe(4);
      expect(after.items[0]).toMatchObject({ subject: 'デモの模擬送信', state: 'sent', via: 'app', senderName: '全権限デモ', mailbox: { id: 'mbx-support' } });
      // The synthetic inbox is not changed: the mail is not one of its threads.
      const threads = (await call(runtime, FULL_USER_ID, 'GET', '/api/threads?q=デモの模擬送信')).json<{ total: number }>();
      expect(threads.total).toBe(0);

      // A draft is kept and discarded.
      const content = { mailboxId: 'mbx-billing', to: 'invoice@print-vendor.example', cc: '', bcc: '', replyTo: '', subject: '下書きの試験', body: '本文', replyDue: '', dueSentence: false, note: '', clientToken: token(), attachments: [] };
      const made = await call(runtime, FULL_USER_ID, 'POST', '/api/mail/drafts', { content });
      expect(made.status, made.body).toBe(201);
      expect(await drafts(runtime)).toHaveLength(2);
      const id = made.json<{ id: string }>().id;
      expect((await call(runtime, FULL_USER_ID, 'DELETE', `/api/mail/drafts/${id}`)).status).toBe(200);
      expect(await drafts(runtime)).toHaveLength(1);

      // The signature: saved, and used by the send options.
      const saved = await call(runtime, FULL_USER_ID, 'PUT', '/api/signature', { title: '広報担当', personalEmail: '' });
      expect(saved.status, saved.body).toBe(200);
      expect((await call(runtime, FULL_USER_ID, 'GET', '/api/mail/send/options')).json<MailSendOptions>().signature).toMatchObject({ organization: '学園祭実行委員会（デモ）', title: '広報担当', name: '全権限デモ' });

      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      await runtime.app.close();
    }
  }, 60_000);

  it('makes a member without a send grant ask for an approval, which u-full approves (sent) or returns', async () => {
    const runtime = await start('full');
    try {
      const options = (await call(runtime, EDITOR_A, 'GET', '/api/mail/send/options')).json<MailSendOptions>();
      expect(options.mock).toBe(true);
      expect(options.approvalMailboxIds).toEqual(['mbx-support', 'mbx-sales', 'mbx-billing']);
      // u-editor-c sends from 請求 at once and asks for the others.
      expect((await call(runtime, EDITOR_C, 'GET', '/api/mail/send/options')).json<MailSendOptions>().approvalMailboxIds).toEqual(['mbx-support', 'mbx-sales']);

      const refused = await post(runtime, EDITOR_A, '/api/mail/send', mail('mbx-support', '承認なしの送信'));
      expect(refused.status).toBe(403);
      expect(refused.json<{ error: string }>().error).toBe(APPROVAL_NEEDED);

      const asked = await post(runtime, EDITOR_A, '/api/mail/approvals', { ...mail('mbx-support', '承認を依頼するメール'), note: '確認をお願いします。' });
      expect(asked.status, asked.body).toBe(201);
      const request = asked.json<MailApprovalDetail>();
      expect(request.state).toBe('pending');
      expect(await counts(runtime, FULL_USER_ID)).toEqual({ toReview: 2, returned: 0, asked: 2 });

      const approved = await call(runtime, FULL_USER_ID, 'POST', `/api/mail/approvals/${request.id}/approve`, { expectedVersion: request.version });
      expect(approved.status, approved.body).toBe(200);
      expect(approved.json<MailApprovalDetail>().state).toBe('sent');
      const box = await sent(runtime);
      expect(box.total).toBe(4);
      expect(box.items[0]).toMatchObject({ subject: '承認を依頼するメール', senderName: '編集担当A' });

      // The seeded request is returned with a comment: its author sees it returned.
      const list = (await call(runtime, FULL_USER_ID, 'GET', '/api/mail/approvals')).json<MailApprovalsResponse>();
      expect(list.review.map((r) => r.subject)).toEqual(['協賛のお礼と当日のご案内']);
      const seeded = list.review[0]!;
      const returned = await call(runtime, FULL_USER_ID, 'POST', `/api/mail/approvals/${seeded.id}/return`, { expectedVersion: seeded.version, comment: '宛名を確認してください。' });
      expect(returned.status, returned.body).toBe(200);
      expect(returned.json<MailApprovalDetail>().state).toBe('returned');
      expect(await counts(runtime, EDITOR_A)).toEqual({ toReview: 0, returned: 1 });
      expect(await counts(runtime, FULL_USER_ID)).toEqual({ toReview: 0, returned: 0, asked: 2 });

      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      await runtime.app.close();
    }
  }, 60_000);

  it('keeps the access-only administrator out (404 everywhere), as the basic demo has none of it', async () => {
    const paths = ['/api/mail/send/options', '/api/mail/sent', '/api/mail/drafts', '/api/mail/approvals', '/api/signature', '/api/demo/mail'];
    let runtime = await start('full');
    try {
      expect((await call(runtime, ADMIN, 'GET', '/api/session')).json<{ user: Record<string, unknown> }>().user).not.toHaveProperty('demoMail');
      for (const path of paths) expect((await call(runtime, ADMIN, 'GET', path)).status, path).toBe(404);
      expect((await call(runtime, ADMIN, 'PUT', '/api/signature', { title: '管理', personalEmail: '' })).status).toBe(404);
      expect((await post(runtime, ADMIN, '/api/mail/send', mail('mbx-support', '送れない'))).status).toBe(404);
      expect((await post(runtime, ADMIN, '/api/mail/approvals', { ...mail('mbx-support', '依頼できない'), note: '' })).status).toBe(404);
    } finally {
      await runtime.app.close();
    }
    rmSync(join(dir, 'state.json'), { force: true });
    runtime = await start('basic');
    try {
      expect((await call(runtime, EDITOR_A, 'GET', '/api/session')).json<{ user: Record<string, unknown> }>().user).not.toHaveProperty('demoMail');
      for (const path of paths) expect((await call(runtime, EDITOR_A, 'GET', path)).status, path).toBe(404);
      // No such route (a multipart body is refused before routing, 415, as before: the basic demo has no parser for it).
      expect((await call(runtime, EDITOR_A, 'POST', '/api/mail/send', {})).status).toBe(404);
      expect((await post(runtime, EDITOR_A, '/api/mail/send', mail('mbx-support', '送れない'))).status).toBe(415);
    } finally {
      await runtime.app.close();
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  }, 60_000);

  it('has mail a program asked for waiting for u-full, and takes more with the key of a connection', async () => {
    const runtime = await start('full');
    try {
      const waiting = async () => (await call(runtime, FULL_USER_ID, 'GET', '/api/connect/waiting?kind=mail')).json<GasQueueResponse>().waiting;
      expect((await waiting()).map((w) => ('to' in w.message ? w.message.to : null))).toEqual([['出展団体サンプル4 <booth4@exhibitor.example>'], ['出展団体サンプル5 <booth5@exhibitor.example>']]);
      const made = await call(runtime, FULL_USER_ID, 'POST', '/api/connect/integrations', { name: '見本の連携', kind: 'mail', accountId: 'mbx-billing', mode: 'confirm' });
      expect(made.status).toBe(201);
      const { key } = made.json<{ key: string }>();
      const asked = await runtime.app.inject({ method: 'POST', url: '/v1/connect/mail', headers: { host: TEST_HOST, authorization: `Bearer ${key}`, 'content-type': 'application/json' }, payload: JSON.stringify({ requestId: '1', to: 'a@partner.example', subject: '合成', body: '合成' }) });
      expect(asked.statusCode, asked.body).toBe(202);
      expect(await waiting()).toHaveLength(3);
    } finally {
      await runtime.app.close();
    }
  });

  it('tells a web app of what is sent, without anything leaving it', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const runtime = await start('full');
    try {
      const listeners = async () => (await call(runtime, FULL_USER_ID, 'GET', '/api/connect/listeners')).json<GasListenersResponse>();
      expect(await listeners()).toMatchObject({ listeners: [], events: ['mail.received', 'mail.sent'] });
      const url = 'https://script.google.com/macros/s/AKfycbSYNTHETIC-0001/exec';
      expect((await call(runtime, FULL_USER_ID, 'POST', '/api/connect/listeners', { name: '見本の記録', url, events: ['mail.sent'], mailboxId: null, detail: 'headers' })).status).toBe(201);
      expect((await post(runtime, FULL_USER_ID, '/api/mail/send', mail('mbx-billing', '知らせる件名'))).status).toBeLessThan(300);
      await vi.waitFor(async () => expect((await listeners()).listeners[0]!.recent).toMatchObject([{ kind: 'mail.sent', title: '知らせる件名', state: 'sent' }]), { timeout: 12_000, interval: 200 });
      expect((await call(runtime, 'u-admin', 'GET', '/api/connect/listeners')).status).toBe(404);
    } finally {
      await runtime.app.close();
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  }, 20_000);

  it('adds the seed once across starts, and the sample reset puts it back while the signature stays', async () => {
    let runtime = await start('full');
    await runtime.app.close();
    runtime = await start('full');
    try {
      expect(existsSync(join(dir, DEMO_MAIL_DIR, 'mail.sqlite3'))).toBe(true);
      expect((await sent(runtime)).total).toBe(3);
      expect(await drafts(runtime)).toHaveLength(1);
      expect(await counts(runtime, FULL_USER_ID)).toEqual({ toReview: 1, returned: 0, asked: 2 });

      expect((await post(runtime, FULL_USER_ID, '/api/mail/send', mail('mbx-sales', 'リセットで消えるメール'))).status).toBe(200);
      expect((await post(runtime, EDITOR_A, '/api/mail/approvals', { ...mail('mbx-sales', 'リセットで消える依頼'), note: '' })).status).toBe(201);
      expect((await call(runtime, FULL_USER_ID, 'PUT', '/api/signature', { title: '残る肩書き', personalEmail: '' })).status).toBe(200);
      const discarded = (await drafts(runtime))[0]!;
      expect((await call(runtime, FULL_USER_ID, 'DELETE', `/api/mail/drafts/${discarded.id}`)).status).toBe(200);

      const reset = await call(runtime, FULL_USER_ID, 'POST', '/api/demo/reset');
      expect(reset.status, reset.body).toBe(200);
      expect((await sent(runtime)).items.map((i) => i.subject)).toEqual(['車両の予約に必要な書類の送付', '請求書の受領のご連絡', '当日の入場のご案内']);
      expect((await drafts(runtime)).map((d) => d.subject)).toEqual(['出展ブースの配置について']);
      expect(await counts(runtime, FULL_USER_ID)).toEqual({ toReview: 1, returned: 0, asked: 2 });
      expect((await call(runtime, EDITOR_A, 'GET', '/api/mail/send/options')).json<MailSendOptions>().approvalMailboxIds).toEqual(['mbx-support', 'mbx-sales', 'mbx-billing']);
      expect((await call(runtime, FULL_USER_ID, 'GET', '/api/signature')).json<{ title: string }>().title).toBe('残る肩書き');
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      await runtime.app.close();
    }
  }, 60_000);
});
