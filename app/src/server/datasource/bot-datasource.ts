import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { HandlingStatus } from '../../shared/api.js';
import type { AssignmentsStore } from '../assignments/store.js';
import { SIGN_IN_MAIL_SUBJECT } from '../mailbox/restricted.js';
import type { MailboxRuntime } from '../mailbox/routes.js';
import type { RentalRuntime } from '../rental/routes.js';
import type { RentalSummary, OverviewItem } from '../rental/store.js';
import { MAX_SKEW_MS, verifySignature } from '../tasks/signing.js';
import type { TaskRuntime } from '../tasks/routes.js';
import { botDecisions, type BotDecisionsResponse } from '../decisions/bot.js';
import type { DecisionsStore } from '../decisions/store.js';
import { attachBotOrg } from './bot-org.js';
import { attachBotBoard } from './bot-board.js';
import { attachBotNews } from './bot-news.js';
import { attachBotWatch } from './bot-watch.js';
import type { BoardCandidates } from '../bulletin/candidates.js';
import type { NewsService } from '../news/service.js';
import type { WatchService } from '../ops/watch.js';

// Read-only data source of IyakusaiBot (../docs/contracts/bot-datasource.md): the Bot host posts a signed
// request every few minutes and answers /ask from what comes back (the rental ledger, and the handling state of
// the committee mailbox). svc-auth/v1 with a key of its own (client "iyakusai-bot-datasource", no actor), so a
// leak reveals no other secret and can only read. Every failure is the same 401, so a caller learns nothing.
//
//   POST /v1/bot/datasource    {"sources":["rental","mailbox","decisions"]}    (1 to 3 distinct sources, 1 KB at most)
//   GET  /v1/bot/org           (no body; the departments for the Bot's task tags, bot-org.ts, 2026-12-10)
//   POST /v1/bot/watch         (the Bot's AI health and posted notices → the notices due, bot-watch.ts, 2026-12-11)
//   POST /v1/bot/news          (what the Bot wrote for 事務 › News → the changes to write about, bot-news.ts, 2026-12-28)
//   POST /v1/bot/board         (the drafts the Bot found for 事務 › お知らせの候補 → the search a member asked for, bot-board.ts, 2026-12-28)
//
// The two routes share the key, the client, the checks and the memory of nonces, but /v1/bot/org is not a source: an
// app that has no such route answers it 404, and the Bot's other copies (sources) go on working.

export const BOT_DATASOURCE_PATH = '/v1/bot/datasource';
export const BOT_DATASOURCE_CLIENT = 'iyakusai-bot-datasource';
export const MAX_REQUEST_BYTES = 1024;
export const MAX_MESSAGES = 5000;
const MAX_NONCES = 1024;
const SOURCES = ['rental', 'mailbox', 'decisions'] as const;
type Source = (typeof SOURCES)[number];
const UNKNOWN_PERSON = '（不明）';
const REJECTED = { error: 'rejected' };

export interface BotDatasourceRuntime {
  key: Buffer;
  rental: RentalRuntime | null;
  mailbox: MailboxRuntime | null;
  tasks: TaskRuntime | null;
  /** The decision register (2026-11-03); answered only when `decisions` is requested. */
  decisions: DecisionsStore | null;
  /** The app's public origin (https://…) for the links in the decision view, or null. */
  origin: string | null;
  /** Roster name of an account, or null (never a student ID or login ID). */
  displayName: (userId: string) => string | null;
  /** 部署の割り振り (GET /v1/bot/org); null: that route does not exist (404). */
  assignments?: AssignmentsStore | null;
  /** 期限と見張り (POST /v1/bot/watch, 2026-12-11); null: that route does not exist (404). */
  watch?: WatchService | null;
  /** 事務 › News (POST /v1/bot/news, 2026-12-28); null: that route does not exist (404). */
  news?: NewsService | null;
  /** お知らせの候補 (POST /v1/bot/board, 2026-12-28), with the departments a notice can be for; null: that route does not exist (404). */
  board?: { candidates: BoardCandidates; departments: () => string[] } | null;
  now?: () => number;
}

/**
 * Checks one signed request of the Bot (svc-auth/v1, client iyakusai-bot-datasource, no actor) for the given method and
 * path, hands the exact body text to `parse` and spends the nonce only when both passed. Throws on anything else.
 */
export type BotRequestVerifier = <T>(request: FastifyRequest, method: 'GET' | 'POST', path: string, parse: (body: string) => T) => T;

export interface BotMailMessage {
  id: string;
  threadId: string;
  mailboxIds: string[];
  subject: string;
  fromName: string | null;
  sentAt: string;
  receivedAt: string;
  status: HandlingStatus;
  assignee: string | null;
  labels: string[];
  attachments: number;
  notes: { author: string; at: string; body: string }[];
  taskIds: string[];
}

export interface BotDatasourceResponse {
  version: 1;
  generatedAt: string;
  rental: { summary: RentalSummary; items: OverviewItem[] } | null;
  mailbox: { mailboxes: { id: string; name: string; threads: number; unhandled: number }[]; messages: BotMailMessage[] } | null;
  /** Only when requested: the register's newest changes (docs/contracts/bot-datasource.md §3). */
  decisions?: BotDecisionsResponse | null;
}

/** The sender's display name only: none when it is absent or is itself an address (no address is handed over). */
const senderName = (name: string | null): string | null => (name && !/\S@\S/.test(name) ? name : null);

/** Task IDs made from each mail message (the Task service numbers are the Bot's own). */
function mailTaskIds(tasks: TaskRuntime | null): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const link of tasks?.links.current.links ?? []) {
    if (link.source.kind !== 'mail') continue;
    const ids = out.get(link.source.id) ?? [];
    if (!ids.includes(link.taskId)) ids.push(link.taskId);
    out.set(link.source.id, ids);
  }
  return out;
}

function mailboxView(rt: BotDatasourceRuntime, mail: MailboxRuntime): NonNullable<BotDatasourceResponse['mailbox']> {
  const configured = mail.config.mailboxes.map((m) => m.id);
  const counts = mail.store.mailboxCounts();
  const taskIds = mailTaskIds(rt.tasks);
  const names = new Map<string, string>();
  const personName = (userId: string) => {
    let name = names.get(userId);
    if (name === undefined) {
      name = rt.displayName(userId) ?? UNKNOWN_PERSON;
      names.set(userId, name);
    }
    return name;
  };
  const { messages, notes, links } = mail.store.handlingOverview(configured, MAX_MESSAGES);
  return {
    mailboxes: mail.config.mailboxes.map((m) => ({ id: m.id, name: m.name, threads: counts.get(m.id)?.threads ?? 0, unhandled: counts.get(m.id)?.unhandled ?? 0 })),
    messages: messages.map((m) => {
      const linked = new Set(links.get(m.id));
      return {
        id: m.id,
        threadId: m.thread_id,
        mailboxIds: configured.filter((id) => linked.has(id)),
        // The Bot answers in the open: sign-in mail never gives its subject (restricted.ts).
        subject: m.sign_in ? SIGN_IN_MAIL_SUBJECT : m.subject,
        fromName: senderName(m.from_name),
        sentAt: m.sent_at,
        receivedAt: m.received_at,
        status: m.status,
        assignee: m.assignee_id ? personName(m.assignee_id) : null,
        labels: JSON.parse(m.labels_json) as string[],
        attachments: m.attachments,
        notes: (notes.get(m.id) ?? []).map((n) => ({ author: personName(n.author_id), at: n.created_at, body: n.body })),
        taskIds: taskIds.get(m.id) ?? [],
      };
    }),
  };
}

function parseSources(text: string): Set<Source> {
  const value = JSON.parse(text) as unknown;
  if (typeof value !== 'object' || value === null || Array.isArray(value) || Object.keys(value).join() !== 'sources') throw new Error('REJECTED');
  const sources = (value as { sources: unknown }).sources;
  if (!Array.isArray(sources) || sources.length < 1 || sources.length > SOURCES.length || sources.some((s) => !SOURCES.includes(s as Source)) || new Set(sources).size !== sources.length) {
    throw new Error('REJECTED');
  }
  return new Set(sources as Source[]);
}

/**
 * The checks of the Bot's signed requests, with their own memory of nonces (this process only: a restart forgets them;
 * the routes change nothing), kept for as long as their timestamp is still accepted.
 */
export function botRequestVerifier(key: Buffer, now: () => number): BotRequestVerifier {
  const nonces = new Map<string, number>();

  /** Spends a nonce once; false when it was seen or the memory is full. */
  function spend(nonce: string, timestamp: number, at: number): boolean {
    for (const [seen, expires] of nonces) if (expires <= at) nonces.delete(seen);
    if (nonces.has(nonce) || nonces.size >= MAX_NONCES) return false;
    nonces.set(nonce, Math.max(at + 60_001, timestamp + MAX_SKEW_MS + 1));
    return true;
  }

  return (request, method, path, parse) => {
    if (request.method !== method || request.headers.origin !== undefined || request.url !== path) throw new Error('REJECTED');
    // POST: the body as bytes (the scope's own parser). GET: no body at all.
    let body: Buffer;
    if (method === 'POST') {
      if (!Buffer.isBuffer(request.body)) throw new Error('REJECTED');
      body = request.body;
    } else {
      const length = request.headers['content-length'];
      if (request.body !== undefined || request.headers['transfer-encoding'] !== undefined || (length !== undefined && length !== '0')) throw new Error('REJECTED');
      body = Buffer.alloc(0);
    }
    const raw = request.raw.rawHeaders;
    const seen = new Set<string>();
    for (let i = 0; i < raw.length; i += 2) {
      const k = raw[i]!.toLowerCase();
      if (k.startsWith('x-svc-')) {
        if (seen.has(k)) throw new Error('REJECTED');
        seen.add(k);
      }
    }
    const read = (name: string) => {
      const v = request.headers[name];
      if (typeof v !== 'string') throw new Error('REJECTED');
      return v;
    };
    const client = read('x-svc-client');
    const timestamp = read('x-svc-timestamp');
    const nonce = read('x-svc-nonce');
    const signature = read('x-svc-signature');
    const actor = request.headers['x-svc-actor'] ?? '';
    const allowed = ['x-svc-client', 'x-svc-timestamp', 'x-svc-nonce', 'x-svc-actor', 'x-svc-signature'];
    const at = now();
    if (client !== BOT_DATASOURCE_CLIENT || actor !== '' || !/^\d{13}$/.test(timestamp) || Math.abs(at - Number(timestamp)) > MAX_SKEW_MS || !/^[-_A-Za-z0-9]{24,128}$/.test(nonce) || [...seen].some((k) => !allowed.includes(k))) {
      throw new Error('REJECTED');
    }
    const text = body.toString('utf8');
    if (!Buffer.from(text, 'utf8').equals(body) || !verifySignature(key, { client, method, path, timestamp, nonce, actor: '', body: text }, signature)) throw new Error('REJECTED');
    const parsed = parse(text);
    // Only a signed request reaches the nonce table, so strangers cannot fill it.
    if (!spend(nonce, Number(timestamp), at)) throw new Error('REJECTED');
    return parsed;
  };
}

/**
 * Registers the signed, read-only `POST /v1/bot/datasource`, and `GET /v1/bot/org` when 部署の割り振り is on.
 */
export function attachBotDatasource(app: FastifyInstance, rt: BotDatasourceRuntime): void {
  const now = rt.now ?? Date.now;
  const verify = botRequestVerifier(rt.key, now);

  void app.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('application/json', { parseAs: 'buffer', bodyLimit: MAX_REQUEST_BYTES }, (_request, body, done) => done(null, body));
    // A body over the limit, another content type or a broken body is refused like any other bad request.
    scope.setErrorHandler((error, _request, reply) => {
      const status = (error as { statusCode?: number }).statusCode;
      if (status !== undefined && status >= 400 && status < 500) return reply.code(401).send(REJECTED);
      return reply.code(500).send({ error: 'internal', message: 'サーバー内部でエラーが発生しました。' });
    });
    scope.post(BOT_DATASOURCE_PATH, { bodyLimit: MAX_REQUEST_BYTES }, async (request, reply) => {
      let sources: Set<Source>;
      try {
        sources = verify(request, 'POST', BOT_DATASOURCE_PATH, parseSources);
      } catch {
        return reply.code(401).send(REJECTED);
      }
      const response: BotDatasourceResponse = {
        version: 1,
        generatedAt: new Date(now()).toISOString(),
        rental: sources.has('rental') && rt.rental ? { summary: rt.rental.store.summary(), items: rt.rental.store.overview().items } : null,
        mailbox: sources.has('mailbox') && rt.mailbox ? mailboxView(rt, rt.mailbox) : null,
        ...(sources.has('decisions') ? { decisions: rt.decisions ? botDecisions(rt.decisions, rt.origin) : null } : {}),
      };
      // The path is not under /api/, so the app's no-store rule does not cover it.
      return reply.header('Cache-Control', 'no-store').send(response);
    });
    if (rt.assignments) attachBotOrg(scope, { verify, assignments: rt.assignments, now });
    if (rt.watch) attachBotWatch(scope, { verify, watch: rt.watch, now });
    if (rt.news) attachBotNews(scope, { verify, news: rt.news, now });
    if (rt.board) attachBotBoard(scope, { verify, ...rt.board, now });
  });
}
