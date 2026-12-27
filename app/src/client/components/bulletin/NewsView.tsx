import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { NEWS_LIMITS, newsDayLabel, newsLinkLabel, newsMonth, newsMonthLabel, newsParagraphs, type NewsItem, type NewsListResponse, type NewsStatus } from '../../../shared/news';
import { fmtDate, toFailure } from '../../api';
import { useLoader } from '../../useLoader';
import { LoadStatus } from '../LoadStatus';
import { BoardSections } from './BoardSections';
import { bulletinApi } from './bulletinApi';
import { NewsEditForm } from './NewsEditForm';
import { NewsKindMark } from './NewsRowLink';

// 掲示板 › News (2026-12-28, ../../../../docs/news.md): what changed in the system, by month, the newest first, each item
// open to read. Opening the page is reading it: the marks of what was new stay until the page is left.

const monthId = (month: string) => `news-${month}`;

export function NewsView({ newsId }: { newsId: string | null }) {
  const [count, setCount] = useState<number>(NEWS_LIMITS.page);
  const load = useCallback((signal: AbortSignal) => bulletinApi.news(count, signal), [count]);
  const loader = useLoader<NewsListResponse>(load);
  // What an administrator changed on this page, over what was loaded.
  const [edited, setEdited] = useState<Record<string, NewsItem>>({});
  const [status, setStatus] = useState<NewsStatus | null>(null);
  // The items that were new when they were first shown here (the answers after 「読んだ」 say none is).
  const [fresh, setFresh] = useState<{ of: NewsListResponse | null; ids: ReadonlySet<string> }>({ of: null, ids: new Set() });

  const items = useMemo(() => (loader.data?.items ?? []).map((i) => edited[i.id] ?? i), [loader.data, edited]);
  const loaded = loader.data;
  if (loaded && fresh.of !== loaded) setFresh({ of: loaded, ids: new Set([...fresh.ids, ...loaded.items.filter((i) => i.unread).map((i) => i.id)]) });
  useEffect(() => {
    const unread = (loaded?.items ?? []).filter((i) => i.unread);
    if (unread.length === 0) return;
    const upTo = unread.map((i) => i.publishedAt).reduce((a, b) => (b > a ? b : a));
    // Not told when it fails: the items stay new and are marked at the next visit.
    void bulletinApi.seenNews(upTo).catch(() => undefined);
  }, [loaded]);

  // Opened at one item (from the home screen): shown at its place, once.
  const shownAt = useRef<string | null>(null);
  useEffect(() => {
    if (!newsId || !loaded || shownAt.current === newsId) return;
    const el = document.getElementById(newsId);
    if (!el) return;
    shownAt.current = newsId;
    el.scrollIntoView({ block: 'start' });
    el.focus({ preventScroll: true });
  }, [newsId, loaded]);

  const months = useMemo(() => {
    const by = new Map<string, NewsItem[]>();
    for (const item of items) {
      const key = newsMonth(item.at);
      by.set(key, [...(by.get(key) ?? []), item]);
    }
    return [...by.entries()];
  }, [items]);
  const shownStatus = status ?? loaded?.status ?? null;

  return (
    <div className="layout bulletin-layout news-layout">
      <BoardSections current="news" unreadNews={0} />
      <main className="main news" aria-labelledby="news-title" data-testid="news">
        <h2 id="news-title">News</h2>
        <p className="hint">
          基盤システムの変更のうち、委員の画面や使い方に関わるものです。本番に入ったあと、Bot（AI）が書いて載せます。すべての変更の記録は<a href="#/logs/updates">ログ › システムの更新</a>にあります。
        </p>
        {shownStatus && <NewsStatusPanel status={shownStatus} onStatus={setStatus} />}
        <LoadStatus loader={loader} what="News" />
        {loaded && items.length === 0 && (
          <p className="empty" data-testid="news-empty">
            まだ News はありません。
          </p>
        )}
        {months.length > 1 && (
          <nav className="news-months" aria-label="月へ移動">
            {months.map(([month]) => (
              <button key={month} type="button" className="secondary small" onClick={() => document.getElementById(monthId(month))?.scrollIntoView({ block: 'start' })}>
                {newsMonthLabel(month)}
              </button>
            ))}
          </nav>
        )}
        {months.map(([month, list]) => (
          <section key={month} aria-labelledby={monthId(month)} className="news-month">
            <h3 id={monthId(month)}>{newsMonthLabel(month)}</h3>
            {list.map((item) => (
              <NewsArticle key={item.id} item={item} fresh={fresh.ids.has(item.id)} opened={item.id === newsId} onChanged={(next) => setEdited((all) => ({ ...all, [next.id]: next }))} />
            ))}
          </section>
        ))}
        {loaded && loaded.total > loaded.items.length && count < NEWS_LIMITS.countMax && (
          <button type="button" className="secondary" disabled={loader.loading} onClick={() => setCount((n) => Math.min(NEWS_LIMITS.countMax, n + NEWS_LIMITS.page))} data-testid="news-more">
            以前の News を表示
          </button>
        )}
      </main>
    </div>
  );
}

function NewsArticle({ item, fresh, opened, onChanged }: { item: NewsItem; fresh: boolean; opened: boolean; onChanged: (item: NewsItem) => void }) {
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const canEdit = item.revision !== undefined;
  const place = item.href ? newsLinkLabel(item.href) : null;

  async function setHidden(hidden: boolean) {
    setBusy(true);
    setError(null);
    try {
      const { area, kind, title, body, href } = item;
      onChanged((await bulletinApi.editNews(item.id, { area, kind, title, body, href, hidden, expectedRevision: item.revision! })).item);
    } catch (err) {
      setError(toFailure(err).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <article id={item.id} tabIndex={-1} className={`news-item ${opened ? 'is-opened' : ''} ${item.hidden ? 'is-hidden' : ''}`} aria-labelledby={`${item.id}-title`} data-testid="news-item">
      <p className="news-item-head">
        <time dateTime={item.at}>{newsDayLabel(item.at)}</time>
        <span className="news-area">{item.area}</span>
        <NewsKindMark kind={item.kind} />
        {fresh && !item.hidden && <span className="bulletin-mark bulletin-mark-new">新着</span>}
        {item.hidden && <span className="bulletin-phase bulletin-phase-withdrawn">非表示</span>}
      </p>
      {editing ? (
        <NewsEditForm
          item={item}
          onCancel={() => setEditing(false)}
          onSaved={(next) => {
            setEditing(false);
            onChanged(next);
          }}
        />
      ) : (
        <>
          <h4 id={`${item.id}-title`}>{item.title}</h4>
          {newsParagraphs(item.body).map((p, i) => (
            <p key={i} className="news-text">
              {p}
            </p>
          ))}
          {(place || canEdit) && (
            <div className="news-item-actions">
              {place && (
                <a className="button secondary small" href={item.href!}>
                  {place}を開く
                </a>
              )}
              {canEdit && (
                <span className="news-manage">
                  <button type="button" className="link-button" disabled={busy} onClick={() => setEditing(true)} aria-label={`「${item.title}」を編集`} data-testid="news-edit">
                    編集
                  </button>
                  <button type="button" className="link-button" disabled={busy} onClick={() => void setHidden(!item.hidden)} aria-label={`「${item.title}」を${item.hidden ? '表示する' : '非表示にする'}`} data-testid="news-hide">
                    {item.hidden ? '表示する' : '非表示にする'}
                  </button>
                  {item.editedByName && <span className="hint">{item.editedByName} が編集</span>}
                </span>
              )}
            </div>
          )}
          {error && (
            <p className="status error" role="alert">
              {error}
            </p>
          )}
        </>
      )}
    </article>
  );
}

/** For the access administrators: does the Bot write, what waits, what was given up. */
function NewsStatusPanel({ status, onStatus }: { status: NewsStatus; onStatus: (status: NewsStatus) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function run(action: () => Promise<{ status: NewsStatus }>) {
    setBusy(true);
    setError(null);
    try {
      onStatus((await action()).status);
    } catch (err) {
      setError(toFailure(err).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <details className="news-status" open={status.failed > 0 || !status.writing} data-testid="news-status">
      <summary>
        記事の自動作成：{status.writing ? 'オン' : '停止中'}
        {status.waiting > 0 && `・これから記事にする変更 ${status.waiting} 件`}
        {status.failed > 0 && `・記事にできなかった変更 ${status.failed} 件`}
      </summary>
      <p className="hint">この欄と［編集］［非表示にする］は、権限の管理者にだけ出ます。記事は、確認を待たずに載ります。</p>
      <p className="hint">{status.botSeenAt ? `Bot が最後に確かめた時刻：${fmtDate(status.botSeenAt)}` : 'アプリの起動後、Bot からの問い合わせはまだありません（ふだんは5分ごと）。'}</p>
      {status.failed > 0 && (
        <p className="status warning" role="status">
          記事にできなかった変更が {status.failed} 件あります{status.problem ? `（${status.problem.replace(/。$/, '')}）` : ''}。
        </p>
      )}
      <div className="form-actions">
        {status.failed > 0 && (
          <button type="button" className="secondary small" disabled={busy} onClick={() => void run(bulletinApi.retryNews)} data-testid="news-retry">
            もう一度作成する
          </button>
        )}
        <button type="button" className="secondary small" disabled={busy} onClick={() => void run(() => bulletinApi.setNewsWriting(!status.writing))} data-testid="news-writing">
          {status.writing ? '自動作成を停止する' : '自動作成を再開する'}
        </button>
      </div>
      {error && (
        <p className="status error" role="alert">
          {error}
        </p>
      )}
    </details>
  );
}
