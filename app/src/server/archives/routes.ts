import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { ARCHIVE_LIMITS, type ArchiveMessagesPage, type ArchiveSearchPage, type ArchiveSpacesPage, type ArchivesAccessAnswer, type ArchivesMeta } from '../../shared/archives.js';
import { DomainError, notFound, type User } from '../domain/types.js';
import { attachmentDisposition } from '../http/content-disposition.js';
import { effectiveArchivesAccess, type ArchivesAccessStore } from './access.js';
import { sniffArchiveFile, type GchatArchive } from './gchat.js';

// The ログ tab's past chat logs (2026-12-08; ../../docs/logs.md). Read-only. Readers: the administrators (who may also
// choose the readers) and the departments and people they chose (at first the 役員会). Everyone else is answered 404 on
// every route but the meta one, as if the logs did not exist; the meta route says only whether this person may read.

export interface ArchiveViewer {
  user: User;
  departments: string[];
  /** An access administrator (権限設定者 or マスター管理者): reads the logs and chooses who else may. */
  manager: boolean;
}

export interface ArchiveRouteDeps {
  /** The committee member asking, or null for anyone who may not use it at all (temporary staff, no Discord account). */
  viewer: (request: FastifyRequest) => ArchiveViewer | null;
  /** The committee members (for choosing people), as the notice board lists them. */
  members: () => { id: string; name: string }[];
  nameOf: (userId: string) => string;
  parse: <T>(schema: z.ZodType<T>, value: unknown) => T;
}

const spaceParams = z.object({ spaceId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/) });
const messagesQuery = z.object({
  start: z.coerce.number().int().min(1).max(1_000_000).optional(),
  around: z.coerce.number().int().min(1).max(1_000_000).optional(),
});
const searchQuery = z.object({ q: z.string().trim().min(1).max(ARCHIVE_LIMITS.query), skip: z.coerce.number().int().min(0).max(1_000_000).default(0) });
const fileParams = z.object({
  spaceId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  seq: z.coerce.number().int().min(1).max(1_000_000),
  index: z.coerce.number().int().min(0).max(100),
});
const accessBody = z.object({
  departments: z.array(z.string().trim().min(1).max(80)).max(ARCHIVE_LIMITS.departments),
  userIds: z.array(z.string().trim().min(1).max(200)).max(ARCHIVE_LIMITS.userIds),
  expectedVersion: z.number().int().min(0),
});

export function registerArchiveRoutes(app: FastifyInstance, archive: GchatArchive | null, access: ArchivesAccessStore | null, deps: ArchiveRouteDeps): void {
  const canRead = (v: ArchiveViewer | null): boolean => {
    if (!v) return false;
    if (v.manager) return true;
    const rule = effectiveArchivesAccess(access, deps.nameOf);
    return rule.userIds.includes(v.user.id) || v.departments.some((d) => rule.departments.includes(d));
  };

  app.get('/api/archives/meta', async (request): Promise<ArchivesMeta> => {
    const v = deps.viewer(request);
    const reads = archive !== null && canRead(v);
    return { imported: archive !== null, canRead: reads, canManage: !!v?.manager, period: reads && archive ? archive.period() : null };
  });

  // Who may read: the administrators only (it names people). Also before the logs are imported, so it can be set first.
  const answer = (): ArchivesAccessAnswer => ({
    ...effectiveArchivesAccess(access, deps.nameOf),
    unreadable: access?.unreadable ?? null,
    members: deps.members(),
    saveable: access !== null,
  });
  app.get('/api/archives/access', async (request): Promise<ArchivesAccessAnswer> => {
    const v = deps.viewer(request);
    if (!v?.manager) throw notFound();
    return answer();
  });
  app.put('/api/archives/access', async (request): Promise<ArchivesAccessAnswer> => {
    const v = deps.viewer(request);
    if (!v?.manager || !access) throw notFound();
    const body = deps.parse(accessBody, request.body);
    const current = effectiveArchivesAccess(access, deps.nameOf);
    if (body.expectedVersion !== current.version) throw new DomainError('conflict', 'ほかの人が先に変えました。読み込み直してから選び直してください。');
    const uniq = (list: string[]) => [...new Set(list)];
    access.write({ departments: uniq(body.departments), userIds: uniq(body.userIds), updatedBy: v.user.id }, current.version + 1);
    return answer();
  });

  if (!archive) return;

  const reader = (request: FastifyRequest): void => {
    if (!canRead(deps.viewer(request))) throw notFound();
  };

  app.get('/api/archives/gchat/spaces', async (request): Promise<ArchiveSpacesPage> => {
    reader(request);
    return { spaces: archive.spaces() };
  });

  app.get('/api/archives/gchat/spaces/:spaceId/messages', async (request): Promise<ArchiveMessagesPage> => {
    reader(request);
    const { spaceId } = deps.parse(spaceParams, request.params);
    const query = deps.parse(messagesQuery, request.query);
    const space = archive.space(spaceId);
    if (!space) throw notFound();
    const size = ARCHIVE_LIMITS.page;
    // `around` opens a page with that message in it (a search result); else the page from `start` (default the first).
    const start = query.around !== undefined ? Math.max(1, query.around - Math.floor(size / 2)) : Math.min(query.start ?? 1, Math.max(1, space.messages));
    const messages = archive.messages(spaceId, start, size);
    return {
      space,
      messages,
      before: start > 1 ? Math.max(1, start - size) : null,
      after: start + size <= space.messages ? start + size : null,
    };
  });

  app.get('/api/archives/gchat/search', async (request): Promise<ArchiveSearchPage> => {
    reader(request);
    const { q, skip } = deps.parse(searchQuery, request.query);
    const { hits, more } = archive.search(q, ARCHIVE_LIMITS.search, skip);
    return { query: q, hits, more };
  });

  app.get('/api/archives/gchat/files/:spaceId/:seq/:index', async (request, reply: FastifyReply) => {
    reader(request);
    const { spaceId, seq, index } = deps.parse(fileParams, request.params);
    const file = archive.file(spaceId, seq, index);
    if (!file) throw notFound();
    const type = sniffArchiveFile(file.data);
    reply.header('Content-Type', type ?? 'application/octet-stream');
    const disposition = attachmentDisposition(file.name, 'attachment');
    reply.header('Content-Disposition', type ? disposition.replace(/^attachment/, 'inline') : disposition);
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Content-Security-Policy', "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox");
    reply.header('Cache-Control', 'private, no-store');
    return reply.send(file.data);
  });
}
