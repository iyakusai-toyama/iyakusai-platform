import type { FastifyInstance } from 'fastify';
import { NEWS_AREAS, NEWS_KINDS, NEWS_LIMITS, type NewsArea, type NewsInput, type NewsKind } from '../../shared/news.js';
import { NEWS_GUIDE, type NewsAnswer, type NewsBatch, type NewsService } from '../news/service.js';
import type { BotRequestVerifier } from './bot-datasource.js';

// 事務 › News (2026-12-28, ../../../../docs/contracts/bot-datasource.md §8): the Bot asks which changes in production it is
// to write about, and hands in what it wrote. Signed like the data source (same key and client), a route of its own.
// What it hands in is checked again here (news/service.ts) and put on for the members. No person, mail or Discord ID
// goes either way.
//
//   POST /v1/bot/news    {"answer": null | {"releases": [...], "outcome": "written"|"none"|"failed", "items": [...], "reason": string|null}}

export const BOT_NEWS_PATH = '/v1/bot/news';
/** Room for some 60 items at their longest: far more than one day's changes give. */
export const BOT_NEWS_MAX_BYTES = 128 * 1024;
const RELEASE_ID = /^[a-z0-9][a-z0-9._:-]{0,99}$/;
const REJECTED = { error: 'rejected' };

export interface BotNewsResponse {
  version: 1;
  generatedAt: string;
  /** The answer sent with this request: null when none was sent. */
  taken: { ok: boolean; problem: string | null } | null;
  batch: NewsBatch | null;
  guide: typeof NEWS_GUIDE;
}

const keys = (o: object) => Object.keys(o).sort().join();
const object = (v: unknown): Record<string, unknown> => {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new Error('REJECTED');
  return v as Record<string, unknown>;
};

function parseItem(value: unknown): NewsInput {
  const o = object(value);
  if (keys(o) !== 'area,body,href,kind,title') throw new Error('REJECTED');
  if (!NEWS_AREAS.includes(o.area as NewsArea) || !NEWS_KINDS.includes(o.kind as NewsKind) || typeof o.title !== 'string' || typeof o.body !== 'string' || (o.href !== null && typeof o.href !== 'string')) throw new Error('REJECTED');
  return { area: o.area as NewsArea, kind: o.kind as NewsKind, title: o.title, body: o.body, href: o.href };
}

/** The request's body, or a throw (answered 401 like every other refusal, so a caller learns nothing). */
export function parseBotNews(text: string): NewsAnswer | null {
  const o = object(JSON.parse(text));
  if (keys(o) !== 'answer') throw new Error('REJECTED');
  if (o.answer === null) return null;
  const a = object(o.answer);
  if (keys(a) !== 'items,outcome,reason,releases') throw new Error('REJECTED');
  const { releases, outcome, items, reason } = a;
  if (!Array.isArray(releases) || releases.length < 1 || releases.length > NEWS_LIMITS.batchReleases || releases.some((r) => typeof r !== 'string' || !RELEASE_ID.test(r)) || new Set(releases).size !== releases.length) throw new Error('REJECTED');
  if ((outcome !== 'written' && outcome !== 'none' && outcome !== 'failed') || !Array.isArray(items) || (outcome !== 'written' && items.length > 0)) throw new Error('REJECTED');
  if (reason !== null && (typeof reason !== 'string' || reason.length > 300)) throw new Error('REJECTED');
  return { releases: releases as string[], outcome, items: items.map(parseItem), reason };
}

/** Registers `POST /v1/bot/news` in the data source's scope (its error handler answers every refusal 401). */
export function attachBotNews(scope: FastifyInstance, deps: { verify: BotRequestVerifier; news: NewsService; now: () => number }): void {
  scope.post(BOT_NEWS_PATH, { bodyLimit: BOT_NEWS_MAX_BYTES }, async (request, reply) => {
    let answer: NewsAnswer | null;
    try {
      answer = deps.verify(request, 'POST', BOT_NEWS_PATH, parseBotNews);
    } catch {
      return reply.code(401).send(REJECTED);
    }
    deps.news.botAsked();
    let taken: BotNewsResponse['taken'] = null;
    if (answer) {
      const problem = deps.news.take(answer);
      taken = { ok: problem === null, problem };
    }
    const response: BotNewsResponse = { version: 1, generatedAt: new Date(deps.now()).toISOString(), taken, batch: deps.news.next(), guide: NEWS_GUIDE };
    // The path is not under /api/, so the app's no-store rule does not cover it.
    return reply.header('Cache-Control', 'no-store').send(response);
  });
}
