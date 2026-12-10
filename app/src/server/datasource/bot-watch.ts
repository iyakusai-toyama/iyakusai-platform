import type { FastifyInstance } from 'fastify';
import { NOTICE_LIMITS, type WatchNotice } from '../ops/watch-checks.js';
import type { WatchService } from '../ops/watch.js';
import { parseAiReport } from '../ops/watch-store.js';
import type { BotRequestVerifier } from './bot-datasource.js';

// 期限と見張り (2026-12-11, ../../../../docs/contracts/bot-datasource.md §7): the Bot reports its AI's health and the
// notices it posted, and gets the notices due now, which it posts to #システム課only (if its configuration names a
// channel). Signed like the data source (same key and client) but a route of its own. Unlike the data source it
// records something: the Bot's report and the posted marks (watch-state.json), nothing else; no person, mail or
// Discord ID goes either way.
//
//   POST /v1/bot/watch    {"ai": {...} | null, "posting": true|false, "delivered": ["<notice id>", ...]}

export const BOT_WATCH_PATH = '/v1/bot/watch';
export const BOT_WATCH_MAX_BYTES = 4096;
const MAX_DELIVERED = 20;
const NOTICE_ID = /^[A-Za-z0-9:._-]{1,160}$/;
const REJECTED = { error: 'rejected' };

export interface BotWatchRequest {
  ai: ReturnType<typeof parseAiReport>;
  posting: boolean;
  delivered: string[];
}

export interface BotWatchResponse {
  version: 1;
  generatedAt: string;
  notices: WatchNotice[];
}

/** The request's body, or a throw (answered 401 like every other refusal, so a caller learns nothing). */
export function parseBotWatch(text: string): BotWatchRequest {
  const value = JSON.parse(text) as unknown;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('REJECTED');
  const o = value as Record<string, unknown>;
  if (Object.keys(o).sort().join() !== 'ai,delivered,posting' || typeof o.posting !== 'boolean') throw new Error('REJECTED');
  const ai = o.ai === null ? null : parseAiReport(o.ai);
  if (o.ai !== null && ai === null) throw new Error('REJECTED');
  const d = o.delivered;
  if (!Array.isArray(d) || d.length > MAX_DELIVERED || d.some((id) => typeof id !== 'string' || !NOTICE_ID.test(id)) || new Set(d).size !== d.length) throw new Error('REJECTED');
  return { ai, posting: o.posting, delivered: d as string[] };
}

/** Registers `POST /v1/bot/watch` in the data source's scope (its error handler answers every refusal 401). */
export function attachBotWatch(scope: FastifyInstance, deps: { verify: BotRequestVerifier; watch: WatchService; now: () => number }): void {
  scope.post(BOT_WATCH_PATH, { bodyLimit: BOT_WATCH_MAX_BYTES }, async (request, reply) => {
    let body: BotWatchRequest;
    try {
      body = deps.verify(request, 'POST', BOT_WATCH_PATH, parseBotWatch);
    } catch {
      return reply.code(401).send(REJECTED);
    }
    const notices = await deps.watch.botReport(body);
    const response: BotWatchResponse = {
      version: 1,
      generatedAt: new Date(deps.now()).toISOString(),
      notices: notices.slice(0, NOTICE_LIMITS.pending).map((n) => ({ ...n, text: n.text.slice(0, NOTICE_LIMITS.text) })),
    };
    // The path is not under /api/, so the app's no-store rule does not cover it.
    return reply.header('Cache-Control', 'no-store').send(response);
  });
}
