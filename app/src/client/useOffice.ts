import { useCallback, useState } from 'react';
import type { ArchivesMeta } from '../shared/archives';
import type { SiteStatsMeta } from '../shared/site-stats';
import { api } from './api';
import { bulletinApi, loadBulletinMeta } from './components/bulletin/bulletinApi';
import { useLoader } from './useLoader';

/** An answer, and who asked: the demo can go from one person to another without a sign-out between. */
interface AnswerFor<T> {
  who: string;
  value: T;
}

/** A loader's answer when it is this person's. */
const ownAnswer = <T, L extends { data: AnswerFor<T> | null }>(loader: L, who: string | null): Omit<L, 'data'> & { data: T | null } => ({ ...loader, data: loader.data && loader.data.who === who ? loader.data.value : null });

/**
 * What the row of 事務 needs from the server (2026-12-28): which of its screens this person has (News, お知らせの候補,
 * the past chats, the website's figures), how much of News is new and how many of those drafts wait. Asked for once the person (`who`, null: signed out) first opens 事務,
 * not at the start of the app, and kept while they move about. The screens of the records read the same two answers
 * (LogsView.tsx). `vaultAnswered`: the password book's answer, which App.tsx asks for itself, is in too.
 */
export function useOffice({ who, shown, onNews, onCandidates, refresh, vaultAnswered }: { who: string | null; shown: boolean; onNews: boolean; onCandidates: boolean; refresh: number; vaultAnswered: boolean }) {
  const [openedBy, setOpenedBy] = useState<string | null>(null);
  if (shown && who !== null && openedBy !== who) setOpenedBy(who);
  /** The person to ask for: null until they open 事務. */
  const reader = who !== null && openedBy === who ? who : null;

  const loadArchives = useCallback(
    async (signal: AbortSignal): Promise<AnswerFor<ArchivesMeta> | null> => {
      void refresh;
      return reader === null ? null : { who: reader, value: await api<ArchivesMeta>('GET', '/api/archives/meta', undefined, signal) };
    },
    [reader, refresh],
  );
  const archivesLoader = useLoader(loadArchives);
  const loadSite = useCallback(
    async (signal: AbortSignal): Promise<AnswerFor<SiteStatsMeta> | null> => (reader === null ? null : { who: reader, value: await api<SiteStatsMeta>('GET', '/api/site-stats/meta', undefined, signal) }),
    [reader],
  );
  const siteLoader = useLoader(loadSite);
  const loadBoard = useCallback(async () => (reader === null ? null : loadBulletinMeta()), [reader]);
  const board = useLoader(loadBoard);
  // Not while News is shown: opening it is reading it, so the count is asked for again when the person leaves it.
  const counting = shown && !onNews ? reader : null;
  const loadCounts = useCallback(
    async (signal: AbortSignal): Promise<{ news: number; candidates: number }> => {
      void refresh;
      // Asked for again on leaving お知らせの候補, where they are dealt with.
      void onCandidates;
      if (counting === null) return { news: 0, candidates: 0 };
      const summary = await bulletinApi.summary(signal);
      return { news: summary.news?.unread ?? 0, candidates: summary.candidates ?? 0 };
    },
    [counting, refresh, onCandidates],
  );
  const counts = useLoader(loadCounts);

  // Once all have answered (or failed to), the row keeps its late screens, also while they are asked again.
  const [answeredFor, setAnsweredFor] = useState<string | null>(null);
  if (reader !== null && answeredFor !== reader && vaultAnswered && !archivesLoader.loading && !siteLoader.loading) setAnsweredFor(reader);
  const answered = reader !== null && answeredFor === reader;
  const seenBy = answered ? reader : null;

  return {
    archives: ownAnswer<ArchivesMeta, typeof archivesLoader>(archivesLoader, seenBy),
    site: ownAnswer<SiteStatsMeta, typeof siteLoader>(siteLoader, seenBy),
    /** News is there unless the server says it is off: it stands in the middle of the row, so it does not come late. */
    news: board.data === null || board.data.news,
    unreadNews: onNews ? 0 : (counts.data?.news ?? 0),
    /** Likewise in the middle of the row. The screen itself says how many there are. */
    candidates: board.data === null || board.data.candidates,
    openCandidates: onCandidates ? 0 : (counts.data?.candidates ?? 0),
    /** The row's late screens (navLayout.ts) are known. */
    answered,
  };
}

export type Office = ReturnType<typeof useOffice>;
