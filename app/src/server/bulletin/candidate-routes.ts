import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { BOARD_CANDIDATE_ID, BOARD_CANDIDATE_LIMITS, BOARD_CANDIDATE_LISTS, type BoardCandidate, type BoardCandidateResponse, type BoardCandidatesResponse, type BoardSearchStatus } from '../../shared/board-candidates.js';
import { DomainError, notFound } from '../domain/types.js';
import type { BoardCandidates, CandidateRow } from './candidates.js';
import type { BulletinRouteDeps, BulletinViewer } from './routes.js';

// Browser routes of お知らせの候補: every member who may write a notice sees the drafts, asks for a search, gives one back with
// a comment for the Bot to correct, and marks one as not needed (and back). Making a notice of one is the board's own POST /api/bulletin with `candidateId` (routes.ts).

const listQuery = z.strictObject({ list: z.enum(BOARD_CANDIDATE_LISTS).default('open') });
const params = z.strictObject({ candidateId: z.string().regex(BOARD_CANDIDATE_ID) });
const nothing = z.strictObject({});
const returnBody = z.strictObject({ comment: z.string() });

export interface CandidateRouteDeps extends Pick<BulletinRouteDeps, 'viewer' | 'nameOf' | 'parse'> {
  /** The Bot can reach this app (not in the demo). */
  botConnected: boolean;
  /** This person may open the notice. */
  mayOpen: (viewer: BulletinViewer, postId: string) => boolean;
}

export function registerCandidateRoutes(app: FastifyInstance, candidates: BoardCandidates, deps: CandidateRouteDeps): void {
  const member = (request: FastifyRequest): BulletinViewer => {
    const viewer = deps.viewer(request);
    if (!viewer) throw new DomainError('forbidden', '掲示板は委員だけが使えます。');
    return viewer;
  };
  const returned = (id: string): BoardCandidate['returned'] => {
    const r = candidates.returned(id);
    if (!r) return null;
    const { by, ...rest } = r;
    return { ...rest, byName: deps.nameOf(by) };
  };
  const view = (c: CandidateRow, viewer: BulletinViewer): BoardCandidate => ({
    id: c.id,
    status: candidates.status(c),
    title: c.title,
    body: c.body,
    important: c.important,
    departments: c.departments,
    endsOn: c.endsOn,
    reason: c.reason,
    sources: c.sources,
    foundAt: c.foundAt,
    decidedAt: c.decidedAt,
    decidedByName: c.decidedBy ? deps.nameOf(c.decidedBy) : null,
    postId: c.postId !== null && deps.mayOpen(viewer, c.postId) ? c.postId : null,
    returned: returned(c.id),
  });
  const search = (): BoardSearchStatus => {
    const { by, ...rest } = candidates.search();
    return { available: deps.botConnected, ...rest, byName: by ? deps.nameOf(by) : null };
  };
  const answer = (row: CandidateRow | null, viewer: BulletinViewer): BoardCandidateResponse => {
    if (!row) throw notFound();
    return { candidate: view(row, viewer) };
  };

  app.get('/api/bulletin/candidates', async (request): Promise<BoardCandidatesResponse> => {
    const viewer = member(request);
    const { list } = deps.parse(listQuery, request.query);
    return { list, items: candidates.list(list).map((c) => view(c, viewer)), openTotal: candidates.openTotal(), search: search() };
  });

  app.post('/api/bulletin/candidates/search', async (request): Promise<BoardSearchStatus> => {
    const viewer = member(request);
    deps.parse(nothing, request.body);
    if (!deps.botConnected) throw new DomainError('conflict', 'この環境では、Bot がつながっていないため抽出できません。');
    candidates.request(viewer.user.id);
    return search();
  });

  app.get('/api/bulletin/candidates/:candidateId', async (request): Promise<BoardCandidateResponse> => {
    const viewer = member(request);
    return answer(candidates.get(deps.parse(params, request.params).candidateId), viewer);
  });

  app.post('/api/bulletin/candidates/:candidateId/return', async (request): Promise<BoardCandidateResponse> => {
    const viewer = member(request);
    const { candidateId } = deps.parse(params, request.params);
    const comment = deps.parse(returnBody, request.body).comment.trim();
    if (!comment) throw new DomainError('validation', 'どう直してほしいかを入力してください。', { field: 'comment' });
    if (comment.length > BOARD_CANDIDATE_LIMITS.comment) throw new DomainError('validation', `コメントが長すぎます（${BOARD_CANDIDATE_LIMITS.comment.toLocaleString('ja-JP')}字まで）。`, { field: 'comment' });
    if (!deps.botConnected) throw new DomainError('conflict', 'この環境では、Bot がつながっていないため差し戻せません。');
    const row = candidates.giveBack(candidateId, comment, viewer.user.id);
    if (row === 'not_open') throw new DomainError('conflict', 'この候補は、すでに処理済みです。最新の内容を再読み込みしてください。');
    if (row === 'pending') throw new DomainError('conflict', `${returned(candidateId)?.byName ?? 'ほかの人'}さんの差し戻しで、Bot が書き直しているところです。終わってから、もう一度差し戻してください。`);
    return answer(row, viewer);
  });

  // Pressed twice, or by two people, it is the same: the draft is answered as it is now.
  for (const [action, state] of [['dismiss', 'dismissed'], ['reopen', 'open']] as const) {
    app.post(`/api/bulletin/candidates/:candidateId/${action}`, async (request): Promise<BoardCandidateResponse> => {
      const viewer = member(request);
      deps.parse(nothing, request.body);
      return answer(candidates.decide(deps.parse(params, request.params).candidateId, state, viewer.user.id), viewer);
    });
  }
}
