import { promisify } from 'node:util';
import { gunzip, gzip } from 'node:zlib';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { LIVE_PAGE_ID, LIVE_PAGE_PATH, LIVE_SHOT_MAX_BYTES, LIVE_SHOT_PATH, LIVE_WATCH_PATH, type LivePageAnswer, type LiveWatchResponse } from '../../shared/live-view.js';
import { DomainError } from '../domain/types.js';
import { HttpError } from '../http/http-error.js';
import { LivePages, type LiveOwner } from './pages.js';

// 設定 › みんなの画面 (2027-01-01, ../../../docs/live-view.md). Two sides: every member's visible page says it is open and,
// only while somebody looks, sends a copy of itself; the master administrators list the pages and look. Everyone else is
// answered 404 on the looking side. Who looked at whose screen is noted (onSeen), what was on it never is.

export interface LiveViewDeps {
  /** The committee member whose page this is; null for temporary staff. Throws when signed out. */
  member: (request: FastifyRequest) => LiveOwner | null;
  /** A master administrator. */
  mayWatch: (request: FastifyRequest) => boolean;
  nameOf: (userId: string) => { name: string; role: string } | null;
  /**
   * A viewer is about to get the copy of this member's screen, for the first time or after SEEN_AGAIN_MS without looking.
   * False when that could not be noted: the copy is not given then.
   */
  onSeen: (request: FastifyRequest, viewer: LiveOwner, seenUserId: string) => boolean;
  now: () => number;
  parse: <T>(schema: z.ZodType<T>, value: unknown) => T;
}

/** Looking at the same person's screen again within this time is the same look, noted once. */
const SEEN_AGAIN_MS = 10 * 60_000;

const unzip = promisify(gunzip);
const zip = promisify(gzip);

const pageId = z.string().regex(LIVE_PAGE_ID);
const pixels = z.number().int().min(1).max(20_000);
const hello = z.strictObject({
  page: pageId,
  title: z.string().max(400),
  width: pixels,
  height: pixels,
  touch: z.boolean(),
  idleSeconds: z.number().int().min(0),
  watched: z.boolean(),
  tooLarge: z.boolean(),
});
const shot = z.strictObject({ width: pixels, height: pixels, touch: z.boolean(), bareScroll: z.boolean(), html: z.string() });
const screenId = z.string().regex(/^[0-9a-f]{24}$/);
// Everyone in view at once: more than there are members.
const looking = z.strictObject({ look: z.array(screenId).max(1000) });

export function registerLiveViewRoutes(app: FastifyInstance, deps: LiveViewDeps): void {
  const pages = new LivePages(deps.now);
  // Before the server waits for the requests under way: the held ones are answered.
  app.addHook('preClose', async () => pages.close());

  const refused = () => new DomainError('not_found', '対象が見つからないか、閲覧権限がありません。');
  const member = (request: FastifyRequest): LiveOwner => {
    const owner = deps.member(request);
    if (!owner) throw refused();
    return owner;
  };
  const viewer = (request: FastifyRequest): LiveOwner => {
    const owner = member(request);
    if (!deps.mayWatch(request)) throw refused();
    return owner;
  };

  app.post(LIVE_PAGE_PATH, async (request, reply): Promise<LivePageAnswer> => {
    const owner = member(request);
    const said = deps.parse(hello, request.body);
    return { state: await pages.hello(owner, said, (gone) => reply.raw.once('close', gone)) };
  });

  void app.register(async (scope) => {
    // The body is kept as it came (gzip), once it has been read and checked.
    scope.addContentTypeParser(['application/json', 'application/gzip'], { parseAs: 'buffer', bodyLimit: LIVE_SHOT_MAX_BYTES }, (_request, body, done) => done(null, body));
    scope.post<{ Querystring: { page?: string } }>(LIVE_SHOT_PATH, { bodyLimit: LIVE_SHOT_MAX_BYTES }, async (request, reply) => {
      const owner = member(request);
      const page = deps.parse(pageId, request.query.page);
      // Nobody looks any more: nothing is kept.
      const unwanted = () => reply.code(409).send({ error: 'conflict', message: 'この画面はいま見られていません。' });
      if (!pages.wanted(owner, page)) return unwanted();
      const body = request.body as Buffer;
      const zipped = request.headers['content-type']?.startsWith('application/gzip') === true;
      let content: unknown;
      try {
        content = JSON.parse((zipped ? await unzip(body, { maxOutputLength: LIVE_SHOT_MAX_BYTES }) : body).toString('utf8'));
      } catch {
        throw new DomainError('validation', '画面の写しを読み取れませんでした。');
      }
      deps.parse(shot, content);
      if (!pages.putShot(owner, page, zipped ? body : await zip(body))) return unwanted();
      return { ok: true };
    });
  });

  const seenAt = new Map<string, number>();
  app.post(LIVE_WATCH_PATH, async (request): Promise<LiveWatchResponse> => {
    const who = viewer(request);
    const { look } = deps.parse(looking, request.body);
    return { screens: pages.watch(who, look, deps.nameOf) };
  });

  app.get<{ Params: { id: string } }>(`${LIVE_WATCH_PATH}/:id/shot`, async (request, reply) => {
    const who = viewer(request);
    const found = pages.shotOf(who, deps.parse(screenId, request.params.id));
    if (!found) throw new DomainError('not_found', 'この画面の写しはまだ届いていません。');
    const now = deps.now();
    for (const [key, at] of seenAt) if (now - at > SEEN_AGAIN_MS) seenAt.delete(key);
    const key = `${who.userId} ${found.userId}`;
    if (!seenAt.has(key) && !deps.onSeen(request, who, found.userId)) {
      throw new HttpError(503, { error: 'unavailable', message: '見たことをログインの記録に残せないため、画面を映せません。サーバーの状態（ディスクの空き）を確認してください。' });
    }
    seenAt.set(key, now);
    return reply.header('Content-Encoding', 'gzip').type('application/json; charset=utf-8').send(found.gzip);
  });
}
