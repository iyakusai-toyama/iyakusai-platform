import { useCallback, useEffect } from 'react';
import { ApiFailure } from '../../api';
import { useLoader } from '../../useLoader';
import { homeBoardRows, type BulletinSummaryResponse } from '../../../shared/bulletin';
import { BOARD_HREF, bulletinApi } from './bulletinApi';
import { NEWS_HREF } from '../../../shared/news';
import { BulletinRowLink } from './BulletinRowLink';
import { NewsRowLink } from './NewsRowLink';

/**
 * 掲示板の新着 on the home screen: the notices marked 重要, pinned to the top for as long as they are on the board, then
 * three rows: the other notices this person has not opened yet, and the newest of the board and of News, read or not
 * (2026-12-28; until then only what was new). 新着 and the coloured edge are for what is new. Nothing is shown where the board is empty or off, or the person is not a committee member. The count
 * of the new notices is handed up for the attention line (null: nothing to count); News asks for nothing, so it is not
 * in it.
 */
export function BulletinHomePanel({ refresh, onCount }: { refresh: number; onCount: (count: number | null) => void }) {
  const fetcher = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      return bulletinApi.summary(signal).catch((err: unknown): BulletinSummaryResponse | null => {
        // Off on this server (404) or not for this person (403): no part on the home screen.
        if (err instanceof ApiFailure && (err.status === 404 || err.status === 403)) return null;
        throw err;
      });
    },
    [refresh],
  );
  const loader = useLoader(fetcher);
  const summary = loader.data;
  const count = loader.loading && !summary ? undefined : (summary?.unreadTotal ?? null);
  useEffect(() => {
    if (count !== undefined) onCount(count);
  }, [count, onCount]);

  if (loader.error && !summary) {
    return (
      <section className="panel bulletin-home" aria-label="掲示板の新着">
        <p className="hint">
          掲示板の新着を確認できませんでした。{' '}
          <button type="button" className="link-button" onClick={loader.retry}>
            もう一度確認する
          </button>
        </p>
      </section>
    );
  }
  const rows = summary ? homeBoardRows(summary) : [];
  if (!summary || rows.length === 0) return null;
  const fresh = summary.unreadTotal + (summary.news?.unread ?? 0);
  const more = (type: 'notice' | 'news', total: number) => total - rows.filter((r) => r.type === type && r.item.unread).length;
  const moreNotices = more('notice', summary.unreadTotal);
  const moreNews = more('news', summary.news?.unread ?? 0);
  return (
    <section className={`panel bulletin-home ${fresh > 0 ? 'has-new' : ''}`} id="home-bulletin" tabIndex={-1} aria-labelledby="home-bulletin-title" data-testid="home-bulletin">
      <div className="panel-head">
        <h2 id="home-bulletin-title">掲示板の新着{fresh > 0 && `（${fresh} 件）`}</h2>
        <a className="button secondary" href={BOARD_HREF}>
          お知らせを開く
        </a>
      </div>
      <ul className="rows bulletin-rows">
        {rows.map((r) => (
          <li key={r.item.id}>{r.type === 'news' ? <NewsRowLink item={r.item} /> : <BulletinRowLink item={r.item} home />}</li>
        ))}
      </ul>
      {moreNotices + moreNews > 0 && (
        <p className="hint" data-testid="home-bulletin-more">
          新着はほかに、{moreNotices > 0 && <a href={BOARD_HREF}>お知らせ {moreNotices} 件</a>}
          {moreNotices > 0 && moreNews > 0 && '・'}
          {moreNews > 0 && <a href={NEWS_HREF}>News {moreNews} 件</a>}
        </p>
      )}
    </section>
  );
}
