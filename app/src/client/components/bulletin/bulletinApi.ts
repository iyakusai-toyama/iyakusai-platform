import { useEffect, useState } from 'react';
import { api } from '../../api';
import type {
  BulletinDetailResponse,
  BulletinInput,
  BulletinList,
  BulletinListResponse,
  BulletinMetaResponse,
  BulletinReadResponse,
  BulletinSummaryResponse,
} from '../../../shared/bulletin';
import type { BoardCandidateList, BoardCandidateResponse, BoardCandidatesResponse, BoardSearchStatus } from '../../../shared/board-candidates';
import type { NewsInput, NewsItem, NewsListResponse, NewsStatus, NewsSummary } from '../../../shared/news';

// The notice board's calls to the server (its addresses inside the app are in shared/bulletin.ts). The meta answer (is the board on, the
// departments to choose from, today in Japan) is read once per page load and shared; a failure reads as "off".

export { BOARD_HREF, BOARD_NEW_HREF, boardPostHref } from '../../../shared/bulletin';

const post = (id: string) => `/api/bulletin/${encodeURIComponent(id)}`;

export const bulletinApi = {
  list: (list: BulletinList, page: number, pageSize: number, signal?: AbortSignal) => api<BulletinListResponse>('GET', `/api/bulletin?list=${list}&page=${page}&pageSize=${pageSize}`, undefined, signal),
  summary: (signal?: AbortSignal) => api<BulletinSummaryResponse>('GET', '/api/bulletin/summary', undefined, signal),
  get: (id: string, signal?: AbortSignal) => api<BulletinDetailResponse>('GET', post(id), undefined, signal),
  create: (body: BulletinInput & { clientToken: string; candidateId?: string }) => api<BulletinDetailResponse>('POST', '/api/bulletin', body),
  update: (id: string, body: BulletinInput & { expectedVersion: number; announce: boolean }) => api<BulletinDetailResponse>('PUT', post(id), body),
  withdraw: (id: string, expectedVersion: number) => api<BulletinDetailResponse>('POST', `${post(id)}/withdraw`, { expectedVersion }),
  restore: (id: string, expectedVersion: number) => api<BulletinDetailResponse>('POST', `${post(id)}/restore`, { expectedVersion }),
  read: (id: string) => api<BulletinReadResponse>('POST', `${post(id)}/read`, {}),
  readAll: () => api<BulletinReadResponse>('POST', '/api/bulletin/read-all', {}),
  // お知らせの候補 (2026-12-28)
  candidates: (list: BoardCandidateList, signal?: AbortSignal) => api<BoardCandidatesResponse>('GET', `/api/bulletin/candidates?list=${list}`, undefined, signal),
  candidate: (id: string, signal?: AbortSignal) => api<BoardCandidateResponse>('GET', `/api/bulletin/candidates/${encodeURIComponent(id)}`, undefined, signal),
  decideCandidate: (id: string, action: 'dismiss' | 'reopen') => api<BoardCandidateResponse>('POST', `/api/bulletin/candidates/${encodeURIComponent(id)}/${action}`, {}),
  returnCandidate: (id: string, comment: string) => api<BoardCandidateResponse>('POST', `/api/bulletin/candidates/${encodeURIComponent(id)}/return`, { comment }),
  searchCandidates: () => api<BoardSearchStatus>('POST', '/api/bulletin/candidates/search', {}),
  // News (2026-12-28)
  news: (count: number, signal?: AbortSignal) => api<NewsListResponse>('GET', `/api/bulletin/news?count=${count}`, undefined, signal),
  seenNews: (upTo: string) => api<NewsSummary>('POST', '/api/bulletin/news/seen', { upTo }),
  editNews: (id: string, body: NewsInput & { hidden: boolean; expectedRevision: number }) => api<{ item: NewsItem }>('PUT', `/api/bulletin/news/${encodeURIComponent(id)}`, body),
  setNewsWriting: (on: boolean) => api<{ status: NewsStatus }>('POST', '/api/bulletin/news/writing', { on }),
  retryNews: () => api<{ status: NewsStatus }>('POST', '/api/bulletin/news/retry', {}),
};

const OFF: BulletinMetaResponse = { enabled: false, canPost: false, departments: [], myDepartments: [], today: '', news: false, candidates: false };

let metaRequest: Promise<BulletinMetaResponse> | null = null;

export function loadBulletinMeta(): Promise<BulletinMetaResponse> {
  if (!metaRequest) {
    metaRequest = api<BulletinMetaResponse>('GET', '/api/bulletin/meta').catch(() => {
      metaRequest = null;
      return OFF;
    });
  }
  return metaRequest;
}

/** The meta answer on screen: null while it is read, then what the server says (off when it cannot be read). */
export function useBulletinMeta(): BulletinMetaResponse | null {
  const [meta, setMeta] = useState<BulletinMetaResponse | null>(null);
  useEffect(() => {
    let live = true;
    void loadBulletinMeta().then((m) => {
      if (live) setMeta(m);
    });
    return () => {
      live = false;
    };
  }, []);
  return meta;
}
