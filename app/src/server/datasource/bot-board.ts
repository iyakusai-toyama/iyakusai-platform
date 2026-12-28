import type { FastifyInstance } from 'fastify';
import { BOARD_CANDIDATE_ID, BOARD_CANDIDATE_LIMITS, type BoardCandidateSource } from '../../shared/board-candidates.js';
import { BULLETIN_LIMITS } from '../../shared/bulletin.js';
import type { BoardCandidates, BoardSearchAnswer, BoardSearchOrder } from '../bulletin/candidates.js';
import type { BotRequestVerifier } from './bot-datasource.js';

// お知らせの候補 (2026-12-28, ../../../../docs/contracts/bot-datasource.md §9): the Bot asks whether a member wants the
// committee's records searched for what the members should be told, and hands in the drafts it made. Signed like the data
// source (same key and client), a route of its own. What it hands in is cut to what a notice may hold
// (bulletin/candidates.ts) and waits for a member; nothing is put on the board here.
//
//   POST /v1/bot/board    {"answer": null | {"search": 1, "outcome": "done"|"failed", "items": [...], "cursor": {...},
//                                            "messages": 0, "backlog": 0, "reason": string|null}}

export const BOT_BOARD_PATH = '/v1/bot/board';
/** 12 drafts with 4 messages each, and the cursor of some thousand channels and threads. */
export const BOT_BOARD_MAX_BYTES = 512 * 1024;
const CURSOR_KEYS_MAX = 3000;
const CURSOR_KEY = /^(mail|\d{15,25})$/;
const DISCORD_URL = /^https:\/\/discord\.com\/channels\/\d{1,25}\/\d{1,25}\/\d{1,25}$/;
const REJECTED = { error: 'rejected' };

const LIMITS = { items: BOARD_CANDIDATE_LIMITS.items, title: BOARD_CANDIDATE_LIMITS.title, body: BOARD_CANDIDATE_LIMITS.body, reason: BOARD_CANDIDATE_LIMITS.reason };

export interface BotBoardResponse {
  version: 1;
  generatedAt: string;
  /** The answer sent with this request: null when none was sent. */
  taken: { ok: boolean; problem: string | null } | null;
  /** The search to make now; always null in the answer to one that was handed in. */
  search: BoardSearchOrder | null;
  limits: typeof LIMITS;
}

const keys = (o: object) => Object.keys(o).sort().join();
const no = (): never => {
  throw new Error('REJECTED');
};
const object = (v: unknown): Record<string, unknown> => (typeof v !== 'object' || v === null || Array.isArray(v) ? no() : (v as Record<string, unknown>));
const text = (v: unknown, max: number): string => (typeof v === 'string' && v.length <= max ? v : no());
const count = (v: unknown): number => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : no());
const time = (v: unknown): string => (typeof v === 'string' && v.length <= 40 && Number.isFinite(Date.parse(v)) ? new Date(v).toISOString() : no());

function parseSource(value: unknown): BoardCandidateSource {
  const o = object(value);
  if (keys(o) !== 'at,author,excerpt,kind,label,url' || (o.kind !== 'discord' && o.kind !== 'mail')) return no();
  const url = o.url === null ? null : text(o.url, 200);
  return { kind: o.kind, label: text(o.label, 400), author: text(o.author, 400), at: time(o.at), excerpt: text(o.excerpt, 4000), url: url !== null && DISCORD_URL.test(url) ? url : null };
}

function parseItem(value: unknown): BoardSearchAnswer['items'][number] {
  const o = object(value);
  if (keys(o) !== 'body,departments,endsOn,important,reason,replaces,sources,title' || typeof o.important !== 'boolean') return no();
  if (!Array.isArray(o.departments) || o.departments.length > 100 || !Array.isArray(o.sources) || o.sources.length > 20) return no();
  return {
    title: text(o.title, 1000),
    body: text(o.body, 10_000),
    important: o.important,
    departments: o.departments.map((d) => text(d, BULLETIN_LIMITS.department)),
    endsOn: o.endsOn === null ? null : text(o.endsOn, 10),
    reason: text(o.reason, 1000),
    replaces: o.replaces === null ? null : typeof o.replaces === 'string' && BOARD_CANDIDATE_ID.test(o.replaces) ? o.replaces : no(),
    sources: o.sources.map(parseSource),
  };
}

/** The request's body, or a throw (answered 401 like every other refusal, so a caller learns nothing). */
export function parseBotBoard(body: string): BoardSearchAnswer | null {
  const o = object(JSON.parse(body));
  if (keys(o) !== 'answer') return no();
  if (o.answer === null) return null;
  const a = object(o.answer);
  if (keys(a) !== 'backlog,cursor,items,messages,outcome,reason,search' || (a.outcome !== 'done' && a.outcome !== 'failed')) return no();
  if (!Array.isArray(a.items) || a.items.length > 50 || (a.outcome === 'failed' && a.items.length > 0)) return no();
  const cursor = Object.entries(object(a.cursor));
  if (cursor.length > CURSOR_KEYS_MAX || cursor.some(([k]) => !CURSOR_KEY.test(k))) return no();
  return {
    search: count(a.search),
    outcome: a.outcome,
    items: a.items.map(parseItem),
    cursor: Object.fromEntries(cursor.map(([k, v]) => [k, time(v)])),
    messages: count(a.messages),
    backlog: count(a.backlog),
    reason: a.reason === null ? null : text(a.reason, 1000),
  };
}

/** Registers `POST /v1/bot/board` in the data source's scope (its error handler answers every refusal 401). */
export function attachBotBoard(scope: FastifyInstance, deps: { verify: BotRequestVerifier; candidates: BoardCandidates; departments: () => string[]; now: () => number }): void {
  scope.post(BOT_BOARD_PATH, { bodyLimit: BOT_BOARD_MAX_BYTES }, async (request, reply) => {
    let answer: BoardSearchAnswer | null;
    try {
      answer = deps.verify(request, 'POST', BOT_BOARD_PATH, parseBotBoard);
    } catch {
      return reply.code(401).send(REJECTED);
    }
    const problem = answer ? deps.candidates.take(answer, deps.departments()) : null;
    const response: BotBoardResponse = {
      version: 1,
      generatedAt: new Date(deps.now()).toISOString(),
      taken: answer ? { ok: problem === null, problem } : null,
      search: answer ? null : deps.candidates.next(deps.departments()),
      limits: LIMITS,
    };
    // The path is not under /api/, so the app's no-store rule does not cover it.
    return reply.header('Cache-Control', 'no-store').send(response);
  });
}
