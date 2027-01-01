import type { FastifyInstance } from 'fastify';
import { BOARD_CANDIDATE_ID, BOARD_CANDIDATE_LIMITS, BOARD_CANDIDATE_SOURCE_KINDS, type BoardCandidateSource } from '../../shared/board-candidates.js';
import { BULLETIN_LIMITS } from '../../shared/bulletin.js';
import type { BoardCandidates, BoardReviseAnswer, BoardReviseOrder, BoardSearchAnswer, BoardSearchOrder } from '../bulletin/candidates.js';
import type { BotRequestVerifier } from './bot-datasource.js';

// お知らせの候補 (2026-12-28, ../../../../docs/contracts/bot-datasource.md §9): the Bot asks whether a member wants the
// committee's records searched for what the members should be told, and hands in the drafts it made. Signed like the data
// source (same key and client), a route of its own. What it hands in is cut to what a notice may hold
// (bulletin/candidates.ts) and waits for a member; nothing is put on the board here. A draft a member gave back with a
// comment goes the same way: the Bot is given it to correct, and hands in what it made of it.
//
//   POST /v1/bot/board    {"answer": null | {"search": 1, "outcome": "done"|"failed", "items": [...], "cursor": {...},
//                                            "messages": 0, "backlog": 0, "reason": string|null}
//                                         | {"revise": 1, "outcome": "done"|"failed", "items": [...], "note": string|null, "reason": string|null}}

export const BOT_BOARD_PATH = '/v1/bot/board';
/** Every draft of a search with the records it is from, and the cursor of some thousand channels and threads. */
export const BOT_BOARD_MAX_BYTES = 16 * 1024 * 1024;
const CURSOR_KEYS_MAX = 3000;
const CURSOR_KEY = /^(mail|\d{15,25})$/;
/** What a source may link to: a message of Discord; for a file, Google Drive. */
const DISCORD_URL = /^https:\/\/discord\.com\/channels\/\d{1,25}\/\d{1,25}\/\d{1,25}$/;
const DRIVE_URL = /^https:\/\/(?:drive|docs)\.google\.com\/[\w\-./?=&%]+$/;
const REJECTED = { error: 'rejected' };

const { items, title, body, reason, sources, excerpt, note } = BOARD_CANDIDATE_LIMITS;
/** What the Bot is told; it counts letters by code point, so what it hands in may be twice as many of the units counted here. */
const LIMITS = { items, title, body, reason, sources, excerpt, note };

export interface BotBoardResponse {
  version: 1;
  generatedAt: string;
  /** The answer sent with this request: null when none was sent. */
  taken: { ok: boolean; problem: string | null } | null;
  /** The draft to correct now (`by`: the name of who gave it back), before any search; like `search`, always null in the answer to one that was handed in. */
  revise: BoardReviseOrder | null;
  /** The search to make now. */
  search: BoardSearchOrder | null;
  limits: typeof LIMITS;
  /** What a source may be. The Bot hands in a file it looked up only where it is named here. */
  sourceKinds: typeof BOARD_CANDIDATE_SOURCE_KINDS;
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
  const kind = BOARD_CANDIDATE_SOURCE_KINDS.find((k) => k === o.kind) ?? no();
  if (keys(o) !== 'at,author,excerpt,kind,label,url') return no();
  const url = o.url === null ? null : text(o.url, 200);
  return {
    kind,
    label: text(o.label, 400),
    author: text(o.author, 400),
    at: kind === 'file' && o.at === null ? null : time(o.at),
    excerpt: text(o.excerpt, 10_000),
    url: url !== null && (kind === 'file' ? DRIVE_URL : DISCORD_URL).test(url) ? url : null,
  };
}

function parseItem(value: unknown): BoardSearchAnswer['items'][number] {
  const o = object(value);
  if (keys(o) !== 'body,departments,endsOn,important,reason,replaces,sources,title' || typeof o.important !== 'boolean') return no();
  if (!Array.isArray(o.departments) || o.departments.length > 100 || !Array.isArray(o.sources) || o.sources.length > LIMITS.sources) return no();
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

function parseRevise(a: Record<string, unknown>): BoardReviseAnswer {
  if (keys(a) !== 'items,note,outcome,reason,revise' || (a.outcome !== 'done' && a.outcome !== 'failed')) return no();
  if (!Array.isArray(a.items) || a.items.length > LIMITS.items || (a.outcome === 'failed' && a.items.length > 0)) return no();
  return {
    revise: count(a.revise),
    outcome: a.outcome,
    items: a.items.map(parseItem),
    note: a.note === null ? null : text(a.note, 10_000),
    reason: a.reason === null ? null : text(a.reason, 1000),
  };
}

/** The request's body, or a throw (answered 401 like every other refusal, so a caller learns nothing). */
export function parseBotBoard(body: string): BoardSearchAnswer | BoardReviseAnswer | null {
  const o = object(JSON.parse(body));
  if (keys(o) !== 'answer') return no();
  if (o.answer === null) return null;
  const a = object(o.answer);
  if ('revise' in a) return parseRevise(a);
  if (keys(a) !== 'backlog,cursor,items,messages,outcome,reason,search' || (a.outcome !== 'done' && a.outcome !== 'failed')) return no();
  if (!Array.isArray(a.items) || a.items.length > LIMITS.items || (a.outcome === 'failed' && a.items.length > 0)) return no();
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

export interface BotBoardDeps {
  candidates: BoardCandidates;
  /** The departments a notice can be for. */
  departments: () => string[];
  /** The name of who gave a draft back. */
  nameOf: (userId: string) => string;
}

/** Registers `POST /v1/bot/board` in the data source's scope (its error handler answers every refusal 401). */
export function attachBotBoard(scope: FastifyInstance, deps: BotBoardDeps & { verify: BotRequestVerifier; now: () => number }): void {
  scope.post(BOT_BOARD_PATH, { bodyLimit: BOT_BOARD_MAX_BYTES }, async (request, reply) => {
    let answer: BoardSearchAnswer | BoardReviseAnswer | null;
    try {
      answer = deps.verify(request, 'POST', BOT_BOARD_PATH, parseBotBoard);
    } catch {
      return reply.code(401).send(REJECTED);
    }
    const departments = deps.departments();
    const problem = answer === null ? null : 'revise' in answer ? deps.candidates.takeReturn(answer, departments) : deps.candidates.take(answer, departments);
    const revise = answer ? null : deps.candidates.nextReturn(departments);
    const response: BotBoardResponse = {
      version: 1,
      generatedAt: new Date(deps.now()).toISOString(),
      taken: answer ? { ok: problem === null, problem } : null,
      revise: revise && { ...revise, by: deps.nameOf(revise.by) },
      search: answer || revise ? null : deps.candidates.next(departments),
      limits: LIMITS,
      sourceKinds: BOARD_CANDIDATE_SOURCE_KINDS,
    };
    // The path is not under /api/, so the app's no-store rule does not cover it.
    return reply.header('Cache-Control', 'no-store').send(response);
  });
}
