import { createHmac } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { verifyBytesSignature } from '../tasks/signing.js';
import type { CommitteeAddresses } from './addresses.js';
import type { MailboxConfig, MailboxDefinition } from './config.js';
import { answerReplyWaits } from './due.js';
import { addressesOf } from '../../shared/mailAddress.js';
import { MAX_RAW_BYTES, MailParseError, parseRawMail, type ParsedMail } from './parse.js';
import { privateSendOf, withoutTheMail } from './private-send.js';
import type { MailboxStore, MailSource } from './store.js';

// The only way mail enters the mailbox: the collector (Google Apps Script on the committee's own
// accounts) posts one raw message per request, signed with svc-auth/v1 (client "mail-collector") over
// the path with its query and the SHA-256 of the raw bytes. Read-only towards Gmail by contract: the app
// never sends, moves, deletes or marks mail.
//
//   POST /v1/mail/ingest?source=collector|backfill&id=<Gmail message ID>&at=<received, epoch ms>
//   Content-Type: message/rfc822
//
// source=collector: the collector account (iyakusai@) - everything it received is shown; mail that names
//   no committee address goes to that account's own mailbox.
// source=backfill: past mail from one member's account (once) - shown only when a committee address is in
//   To, Cc or From, or it came through a committee group (List-Id or the group's leading subject tag);
//   anything else is answered "skipped" and not stored.
// Either way, a mailbox that forwards to others (a group inside a group) brings them in too.

export const INGEST_PATH = '/v1/mail/ingest';
const CLIENT = 'mail-collector';
const MAX_SKEW_MS = 5 * 60_000;
/** Messages being received at the same time; the collector sends one at a time and comes again after a 503. */
const MAX_RECEIVING = 4;
/** How long one message may take to arrive. */
const RECEIVE_MS = 60_000;

export function routeMailboxes(addresses: CommitteeAddresses, config: MailboxConfig, source: MailSource, p: ParsedMail): MailboxDefinition[] {
  // An entry whose address could not be read still brings the message to the mailboxes written in it.
  const named = [p.from, ...p.to, ...p.cc].flatMap(addressesOf);
  if (source === 'collector') {
    // Delivered-To names the collector account itself for every message, so it never decides alone.
    const delivered = p.deliveredTo.filter((a) => addresses.ofAddress(a)?.id !== addresses.catchAll.id);
    const found = addresses.withForwards([...addresses.matching([...named, ...delivered], p.listIds), ...addresses.ofSubject(p.subject)]);
    return found.length > 0 ? found : [addresses.catchAll];
  }
  const groups = config.backfillUseGroupDelivery ? [...addresses.matching([], p.listIds), ...addresses.ofSubject(p.subject)] : [];
  return addresses.withForwards([...addresses.matching(named), ...groups]);
}

export interface IngestRuntime {
  store: MailboxStore;
  config: MailboxConfig;
  addresses: CommitteeAddresses;
  now?: () => number;
  /** Tests give a shorter one. */
  receiveMs?: number;
}

const ALLOWED_HEADERS = ['x-svc-client', 'x-svc-timestamp', 'x-svc-nonce', 'x-svc-actor', 'x-svc-signature'];

interface IngestHead {
  source: MailSource;
  providerId: string;
  receivedAt: string;
  client: string;
  timestamp: string;
  nonce: string;
  signature: string;
}

/** What can be checked before the body is read (its signature is over the body), or null when the request is refused. */
function headOf(request: FastifyRequest, now: number): IngestHead | null {
  const query = /^\/v1\/mail\/ingest\?source=(collector|backfill)&id=([A-Za-z0-9_-]{1,64})&at=(\d{13})$/.exec(request.url);
  if (request.headers.origin !== undefined || !query) return null;
  const raw = request.raw.rawHeaders;
  const seen = new Set<string>();
  for (let i = 0; i < raw.length; i += 2) {
    const k = raw[i]!.toLowerCase();
    if (!k.startsWith('x-svc-')) continue;
    if (seen.has(k) || !ALLOWED_HEADERS.includes(k)) return null;
    seen.add(k);
  }
  const header = (name: string) => (typeof request.headers[name] === 'string' ? (request.headers[name] as string) : null);
  const client = header('x-svc-client');
  const timestamp = header('x-svc-timestamp');
  const nonce = header('x-svc-nonce');
  const signature = header('x-svc-signature');
  if (client !== CLIENT || (header('x-svc-actor') ?? '') !== '') return null;
  if (!timestamp || !/^\d{13}$/.test(timestamp) || Math.abs(now - Number(timestamp)) > MAX_SKEW_MS) return null;
  if (!nonce || !/^[-_A-Za-z0-9]{24,128}$/.test(nonce) || !signature) return null;
  return { source: query[1] as MailSource, providerId: query[2]!, receivedAt: new Date(Number(query[3])).toISOString(), client, timestamp, nonce, signature };
}

export function attachMailIngest(app: FastifyInstance, rt: IngestRuntime): void {
  const now = rt.now ?? Date.now;
  void app.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('message/rfc822', { parseAs: 'buffer', bodyLimit: MAX_RAW_BYTES }, (_request, body, done) => done(null, body));
    const REJECTED = { error: 'rejected', message: 'Mail ingest request rejected' };
    const heads = new WeakMap<FastifyRequest, IngestHead>();
    const receiving = new Map<FastifyRequest, NodeJS.Timeout>();
    const received = (request: FastifyRequest) => {
      clearTimeout(receiving.get(request));
      receiving.delete(request);
    };
    // Before the body is read: only a request that names the collector, a current time and a nonce goes on, a few at a
    // time and each within its time, so that large or slow bodies cannot fill the memory.
    scope.addHook('onRequest', async (request, reply) => {
      const head = headOf(request, now());
      if (!head) return reply.code(401).send(REJECTED);
      if (receiving.size >= MAX_RECEIVING) return reply.code(503).header('Retry-After', '60').send({ error: 'busy', message: 'Mail ingest is busy' });
      heads.set(request, head);
      const timer = setTimeout(() => request.raw.destroy(), rt.receiveMs ?? RECEIVE_MS);
      timer.unref();
      receiving.set(request, timer);
      reply.raw.once('close', () => received(request));
    });
    scope.addHook('preValidation', async (request) => received(request));
    scope.addHook('onResponse', async (request) => received(request));
    scope.addHook('onClose', async () => {
      for (const request of [...receiving.keys()]) received(request);
    });
    scope.post(INGEST_PATH, { bodyLimit: MAX_RAW_BYTES }, async (request, reply) => {
      const rejected = () => reply.code(401).send(REJECTED);
      const body = request.body;
      const head = heads.get(request);
      if (!head || !Buffer.isBuffer(body)) return rejected();
      const { source, providerId, receivedAt, client, timestamp, nonce, signature } = head;
      if (!verifyBytesSignature(rt.config.ingestKey, { client, method: 'POST', path: request.url, timestamp, nonce, actor: '' }, body, signature)) return rejected();
      // A nonce is accepted once (durably), so a captured request cannot be replayed.
      const digest = createHmac('sha256', rt.config.ingestKey).update(JSON.stringify(['mail-ingest-replay', client, nonce])).digest('hex');
      if (!rt.store.acceptNonce(digest, Math.max(now(), Number(timestamp)) + MAX_SKEW_MS + 1000, now())) return rejected();

      const known = rt.store.sourceMessage(source, providerId);
      if (known) return { status: 'duplicate', mailboxes: [] };
      let parsed: ParsedMail;
      try {
        parsed = await parseRawMail(body);
      } catch (err) {
        // The collector records the message as not taken and moves on; nothing about the content is logged.
        if (err instanceof MailParseError) return reply.code(422).send({ error: 'unparseable', message: 'メールを解析できませんでした。' });
        throw err;
      }
      // A login code mail this app sent (2026-11-30): the account's own copy is never stored, so no member reads the
      // code in the sent box. Only from a mailbox's own address, so other mail cannot hide itself with the mark.
      if (parsed.loginCode && rt.addresses.ofAddress(parsed.from.address)) return { status: 'skipped', mailboxes: [] };
      // A mail this app sent in 個人情報送信モード (2026-12-31): a copy that came back (a committee address among its
      // recipients) is not stored either. The 送信箱 has the record that it was sent. As above, only from a mailbox's own
      // address: its Message-ID is known to the people who got the mail.
      if (parsed.messageId && rt.addresses.ofAddress(parsed.from.address) && privateSendOf(rt.store, parsed.messageId)) return { status: 'skipped', mailboxes: [] };
      parsed = withoutTheMail(rt.store, body, parsed) ?? parsed;
      const mailboxes = routeMailboxes(rt.addresses, rt.config, source, parsed);
      if (mailboxes.length === 0) return { status: 'skipped', mailboxes: [] };
      const nowIso = new Date(now()).toISOString();
      const outcome = rt.store.store({ source, providerId, receivedAt, parsed, mailboxIds: mailboxes.map((m) => m.id), now: nowIso });
      // A new message from outside the committee answers the reply waits of its thread (2026-11-03). The
      // waits are kept if this fails: the message itself is stored and the answer is still "stored". A sender whose
      // address could not be read is from outside only when no committee address is written in it.
      if (outcome.status === 'stored' && !addressesOf(parsed.from).some((a) => rt.addresses.isCommitteeAddress(a))) {
        const threadId = rt.store.message(outcome.id)?.thread_id;
        try {
          if (threadId) answerReplyWaits(rt.store, threadId, receivedAt, nowIso);
        } catch (err) {
          console.error('返事待ちの判定に失敗しました。', err instanceof Error ? err.name : 'error');
        }
      }
      return { status: outcome.status, mailboxes: mailboxes.map((m) => m.id) };
    });
  });
}
