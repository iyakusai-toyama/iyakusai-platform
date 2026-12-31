import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { NEWS_AREAS, NEWS_ID, NEWS_KINDS, NEWS_LIMITS, newsFormProblem, type NewsItem, type NewsListResponse, type NewsStatus, type NewsSummary } from '../../shared/news.js';
import { DomainError, notFound } from '../domain/types.js';
import type { BulletinRouteDeps, BulletinViewer } from '../bulletin/routes.js';
import type { NewsService } from './service.js';
import type { NewsRow } from './store.js';

// Browser routes of 事務 › News: every member the board is for reads it; the access administrators also see the hidden
// items and how the writing goes, correct and hide an item, stop and start the writing, and have it tried again.

const listQuery = z.strictObject({ count: z.coerce.number().int().min(1).max(NEWS_LIMITS.countMax).default(NEWS_LIMITS.page) });
const seenBody = z.strictObject({ upTo: z.iso.datetime() });
const newsParams = z.strictObject({ newsId: z.string().regex(NEWS_ID) });
const editBody = z.strictObject({
  area: z.enum(NEWS_AREAS),
  kind: z.enum(NEWS_KINDS),
  // Their length is newsFormProblem's to tell, with how long the text is now.
  title: z.string(),
  body: z.string(),
  href: z.string().max(100).nullable(),
  hidden: z.boolean(),
  expectedRevision: z.number().int().min(1),
});
const writingBody = z.strictObject({ on: z.boolean() });

export function registerNewsRoutes(app: FastifyInstance, news: NewsService, deps: Pick<BulletinRouteDeps, 'viewer' | 'nameOf' | 'clock' | 'parse'>): void {
  const member = (request: FastifyRequest): BulletinViewer => {
    const viewer = deps.viewer(request);
    if (!viewer) throw new DomainError('forbidden', '掲示板は委員だけが使えます。');
    return viewer;
  };
  const administrator = (request: FastifyRequest): BulletinViewer => {
    const viewer = member(request);
    if (!viewer.user.canManageAccess) throw new DomainError('forbidden', 'News を編集できるのは、権限の管理者だけです。');
    return viewer;
  };
  const view = (row: NewsRow, unread: (r: NewsRow) => boolean, admin: boolean): NewsItem => ({
    id: row.id,
    at: row.at,
    area: row.area,
    kind: row.kind,
    title: row.title,
    body: row.body,
    href: row.href,
    publishedAt: row.publishedAt,
    unread: unread(row),
    ...(admin ? { hidden: row.hidden, revision: row.revision, editedByName: row.editedBy ? deps.nameOf(row.editedBy) : null } : {}),
  });

  app.get('/api/bulletin/news', async (request): Promise<NewsListResponse> => {
    const { user } = member(request);
    const { count } = deps.parse(listQuery, request.query);
    const admin = user.canManageAccess;
    const unread = news.unreadFor(user.id);
    return { items: news.store.list(count, admin).map((r) => view(r, unread, admin)), total: news.store.count(admin), status: admin ? news.status() : null };
  });

  // Opening News: everything put on up to the newest item the screen shows is no longer new for this person.
  app.post('/api/bulletin/news/seen', async (request): Promise<NewsSummary> => {
    const { user } = member(request);
    const { upTo } = deps.parse(seenBody, request.body);
    const now = deps.clock();
    news.store.markSeen(user.id, upTo > now ? now : upTo);
    return news.summary(user.id);
  });

  app.put('/api/bulletin/news/:newsId', async (request): Promise<{ item: NewsItem }> => {
    const { user } = administrator(request);
    const { newsId } = deps.parse(newsParams, request.params);
    const { hidden, expectedRevision, ...rest } = deps.parse(editBody, request.body);
    const input = { ...rest, title: rest.title.trim(), body: rest.body.replace(/\r\n/g, '\n').trim() };
    const problem = newsFormProblem(input);
    if (problem) throw new DomainError('validation', problem);
    const saved = news.store.edit(newsId, expectedRevision, input, hidden, user.id, deps.clock());
    if (saved === null) throw notFound();
    if (saved === 'conflict') throw new DomainError('conflict', 'ほかの人が先に変更しました。最新の内容を再読み込みしてから、もう一度操作してください。');
    return { item: view(saved, news.unreadFor(user.id), true) };
  });

  app.post('/api/bulletin/news/writing', async (request): Promise<{ status: NewsStatus }> => {
    administrator(request);
    news.store.setWriting(deps.parse(writingBody, request.body).on);
    return { status: news.status() };
  });

  app.post('/api/bulletin/news/retry', async (request): Promise<{ status: NewsStatus }> => {
    administrator(request);
    deps.parse(z.strictObject({}), request.body);
    news.store.retryFailed(deps.clock());
    return { status: news.status() };
  });
}
