import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import type { ArchiveAttachment, ArchiveMessage, ArchiveMessagesPage, ArchiveSearchPage, ArchiveSpace, ArchiveSpacesPage } from '../../../shared/archives';
import { api } from '../../api';
import { useLoader } from '../../useLoader';
import { usePages } from '../../usePages';
import { PdfPreview, canShowPdfInPage } from '../books/filebox/PdfPreview';
import { CopyLinkButton } from '../CopyLinkButton';
import { LoadStatus } from '../LoadStatus';
import { MoreButton } from '../MoreButton';
import type { LogsRoute } from './LogsView';
import { logsHash } from './logsRoute';

// The past chat logs (2026-12-08): a search over every space at the top, the spaces on the left (a chooser on a
// phone) and the chosen space's messages, oldest first, 100 at a time. A search result opens its space at the message.

const fmt = (iso: string): string => {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(iso);
  return m ? `${m[1]}/${m[2]}/${m[3]} ${m[4]}:${m[5]}` : iso;
};
const day = (iso: string | null): string => (iso ? iso.slice(0, 10).replaceAll('-', '/') : '');
const fileUrl = (m: ArchiveMessage, a: ArchiveAttachment) => `/api/archives/gchat/files/${encodeURIComponent(m.spaceId)}/${m.seq}/${a.index}`;

export function GchatView({ route, onNavigate }: { route: LogsRoute; onNavigate: (route: LogsRoute) => void }) {
  const loadSpaces = useCallback((signal: AbortSignal) => api<ArchiveSpacesPage>('GET', '/api/archives/gchat/spaces', undefined, signal), []);
  const spaces = useLoader(loadSpaces);
  // What is typed, for the search shown: another search (a link, going back) starts from its own words.
  const [typed, setTyped] = useState<{ q: string | null; text: string } | null>(null);
  const draft = typed && typed.q === route.q ? typed.text : (route.q ?? '');
  const setDraft = (text: string) => setTyped({ q: route.q, text });

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const q = draft.trim();
    onNavigate({ section: 'gchat', space: null, at: null, q: q || null });
  };
  const list = spaces.data?.spaces ?? [];
  const current = route.q ? null : (list.find((s) => s.id === route.space) ?? list[0] ?? null);
  const open = (space: string, at: number | null = null) => onNavigate({ section: 'gchat', space, at, q: null });

  return (
    <div className="gchat" data-testid="gchat">
      <form className="gchat-search" role="search" onSubmit={submit}>
        <label htmlFor="gchat-q">ことばで検索（全スペース）</label>
        <div className="gchat-search-row">
          <input id="gchat-q" type="search" value={draft} maxLength={100} onChange={(e) => setDraft(e.target.value)} placeholder="例：新歓 日程" data-testid="gchat-q" />
          <button type="submit" data-testid="gchat-search">
            検索
          </button>
          {route.q && (
            <button type="button" className="secondary" onClick={() => onNavigate({ section: 'gchat', space: null, at: null, q: null })} data-testid="gchat-search-clear">
              検索を解除
            </button>
          )}
        </div>
      </form>
      {!spaces.data && <LoadStatus loader={spaces} what="スペースの一覧" />}
      {spaces.data && list.length === 0 && <p className="status">取り込まれたスペースがありません。</p>}
      {spaces.data && list.length > 0 && (
        <div className="gchat-columns">
          <nav className="gchat-spaces" aria-label="スペース">
            <label className="gchat-space-select">
              スペース
              <select value={current?.id ?? ''} onChange={(e) => open(e.target.value)} data-testid="gchat-space-select">
                {route.q && <option value="">（検索の結果を表示中）</option>}
                {list.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}（{s.messages}）
                  </option>
                ))}
              </select>
            </label>
            <ul className="gchat-space-list">
              {list.map((s) => (
                <li key={s.id}>
                  <a
                    href={`#/logs/gchat?space=${encodeURIComponent(s.id)}`}
                    aria-current={current?.id === s.id ? 'page' : undefined}
                    onClick={(e) => {
                      if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
                      e.preventDefault();
                      open(s.id);
                    }}
                    data-testid="gchat-space"
                  >
                    <span className="gchat-space-name">{s.name}</span>
                    <span className="gchat-space-sub">
                      {s.messages} 件・{day(s.first)}〜{day(s.last)}
                    </span>
                  </a>
                </li>
              ))}
            </ul>
          </nav>
          <div className="gchat-main">
            {route.q ? <SearchResults query={route.q} spaces={list} onOpen={open} /> : current ? <SpaceMessages key={`${current.id}:${route.at ?? ''}`} space={current} at={route.at} /> : null}
          </div>
        </div>
      )}
    </div>
  );
}

function SearchResults({ query, spaces, onOpen }: { query: string; spaces: ArchiveSpace[]; onOpen: (space: string, at: number) => void }) {
  const url = `/api/archives/gchat/search?q=${encodeURIComponent(query)}`;
  const load = useCallback((signal: AbortSignal) => api<ArchiveSearchPage>('GET', url, undefined, signal), [url]);
  const result = useLoader(load);
  const paged = usePages(result.data, (read) => (read.at(-1)!.more ? () => api<ArchiveSearchPage>('GET', `${url}&skip=${read.reduce((n, p) => n + p.hits.length, 0)}`) : null));
  const nameOf = (id: string) => spaces.find((s) => s.id === id)?.name ?? id;
  if (!result.data) return <LoadStatus loader={result} what="検索の結果" />;
  const hits = paged.pages.flatMap((p) => p.hits);
  return (
    <section aria-labelledby="gchat-results-title" data-testid="gchat-results">
      <h2 id="gchat-results-title" className="gchat-title">
        「{query}」の結果：{hits.length}{paged.more ? ' 件以上（新しい順）' : ' 件'}
      </h2>
      {hits.length === 0 && <p className="status">見つかりませんでした。ことばを短くするか、別のことばで検索してください。</p>}
      <ul className="gchat-hits">
        {hits.map((m) => (
          <SearchHit key={m.id} message={m} space={nameOf(m.spaceId)} onOpen={() => onOpen(m.spaceId, m.seq)} />
        ))}
      </ul>
      <MoreButton of={paged} className="secondary gchat-more" testId="gchat-hits-more" />
    </section>
  );
}

/** Characters of a found message shown before 全文を表示. */
const HIT_CHARS = 160;

function SearchHit({ message: m, space, onOpen }: { message: ArchiveMessage; space: string; onOpen: () => void }) {
  const [whole, setWhole] = useState(false);
  const long = m.text.length > HIT_CHARS;
  return (
    <li>
      <button type="button" className="gchat-hit" onClick={onOpen} data-testid="gchat-hit">
        <span className="gchat-hit-head">
          {space}・{fmt(m.at)}・{m.author}
        </span>
        <span className={whole ? 'gchat-hit-text gchat-hit-whole' : 'gchat-hit-text'}>{long && !whole ? `${m.text.slice(0, HIT_CHARS)}…` : m.text}</span>
      </button>
      {long && (
        <button type="button" className="link-button" aria-expanded={whole} onClick={() => setWhole(!whole)} data-testid="gchat-hit-whole">
          {whole ? '短く表示' : '全文を表示'}
        </button>
      )}
    </li>
  );
}

function SpaceMessages({ space, at }: { space: ArchiveSpace; at: number | null }) {
  const [start, setStart] = useState<number | null>(null);
  const load = useCallback(
    (signal: AbortSignal) =>
      api<ArchiveMessagesPage>('GET', `/api/archives/gchat/spaces/${encodeURIComponent(space.id)}/messages?${start !== null ? `start=${start}` : at ? `around=${at}` : 'start=1'}`, undefined, signal),
    [space.id, start, at],
  );
  const page = useLoader(load);
  const listRef = useRef<HTMLOListElement | null>(null);
  // Opened at a message (a search result): bring it into view once its page is read.
  useEffect(() => {
    if (!page.data || at === null || start !== null) return;
    listRef.current?.querySelector(`[data-seq="${at}"]`)?.scrollIntoView({ block: 'center' });
  }, [page.data, at, start]);

  return (
    <section aria-labelledby="gchat-space-title" data-testid="gchat-messages">
      <h2 id="gchat-space-title" className="gchat-title">
        {space.name}
        <span className="hint">
          {' '}
          {space.messages} 件・{day(space.first)}〜{day(space.last)}
        </span>
      </h2>
      {/* Opened at a message (from the search), the address is that message's; otherwise the space's. */}
      <div className="actions">
        <CopyLinkButton href={logsHash({ section: 'gchat', space: space.id, at: start === null ? at : null, q: null })} />
      </div>
      {!page.data && <LoadStatus loader={page} what="発言" />}
      {page.data && (
        <>
          {page.data.before !== null && (
            <button type="button" className="secondary gchat-more" onClick={() => setStart(page.data!.before)} data-testid="gchat-before">
              前の 100 件
            </button>
          )}
          <ol className="gchat-list" ref={listRef}>
            {page.data.messages.map((m) => (
              <MessageItem key={m.id} message={m} highlighted={start === null && at === m.seq} />
            ))}
          </ol>
          {page.data.after !== null && (
            <button type="button" className="secondary gchat-more" onClick={() => setStart(page.data!.after)} data-testid="gchat-after">
              続きの 100 件
            </button>
          )}
        </>
      )}
    </section>
  );
}

function MessageItem({ message: m, highlighted }: { message: ArchiveMessage; highlighted: boolean }) {
  const [opened, setOpened] = useState<number | null>(null);
  // Pictures that could not be shown (a file that is not what its name says, or gone): a link instead.
  const [broken, setBroken] = useState<number[]>([]);
  if (m.kind === 'empty') return null;
  return (
    <li className={`gchat-message${m.kind === 'system' ? ' gchat-system' : ''}${highlighted ? ' gchat-highlight' : ''}`} data-seq={m.seq} data-testid="gchat-message">
      <div className="gchat-head">
        <span className="gchat-author">{m.author}</span>
        <time dateTime={m.at}>{fmt(m.at)}</time>
      </div>
      {m.quote && (
        <blockquote className="gchat-quote">
          <span className="gchat-quote-author">{m.quote.author}</span>
          {m.quote.text}
        </blockquote>
      )}
      {m.text && m.kind !== 'file' && m.kind !== 'drive' && m.kind !== 'link' && <p className="gchat-text">{m.text}</p>}
      {m.attachments.length > 0 && (
        <ul className="gchat-files">
          {m.attachments.map((a) => (
            <li key={a.index}>
              {a.kind === null ? (
                <span className="hint">{a.name}（ファイルがありません）</span>
              ) : a.kind === 'other' ? (
                <a href={fileUrl(m, a)} download={a.name}>
                  {a.name}（保存）
                </a>
              ) : (
                <button type="button" className="link-button" aria-expanded={opened === a.index} onClick={() => setOpened(opened === a.index ? null : a.index)} data-testid="gchat-file">
                  {a.name}
                  {opened === a.index ? '（閉じる）' : '（開く）'}
                </button>
              )}
              {opened === a.index && a.kind === 'image' && (broken.includes(a.index) ? <FileLink message={m} attachment={a} reason="画像を読み込めませんでした。" /> : <img className="gchat-image" src={fileUrl(m, a)} alt={a.name} onError={() => setBroken((list) => [...list, a.index])} />)}
              {opened === a.index && a.kind === 'pdf' && (
                <div className="gchat-pdf">
                  {canShowPdfInPage() ? (
                    <PdfPreview src={fileUrl(m, a)} name={a.name} fallback={(reason) => <FileLink message={m} attachment={a} reason={reason} />} />
                  ) : (
                    <FileLink message={m} attachment={a} reason="この端末では画面の中に PDF を出せません。" />
                  )}
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      {(m.links.length > 0 || m.driveFiles.length > 0) && (
        <ul className="gchat-links">
          {m.links.map((l, i) => (
            <li key={`l${i}`}>
              <a href={l.url} target="_blank" rel="noopener noreferrer">
                {l.title || l.url}
              </a>
            </li>
          ))}
          {m.driveFiles.map((name, i) => (
            <li key={`d${i}`} className="hint">
              ドライブのファイル：{name}
            </li>
          ))}
        </ul>
      )}
      {m.reactions.length > 0 && (
        <p className="gchat-reactions" aria-label="リアクション">
          {m.reactions.map((r) => `${r.emoji} ${r.count}`).join('　')}
        </p>
      )}
    </li>
  );
}

function FileLink({ message, attachment, reason }: { message: ArchiveMessage; attachment: ArchiveAttachment; reason: string }) {
  return (
    <p className="hint">
      {reason}{' '}
      <a href={fileUrl(message, attachment)} target="_blank" rel="noopener noreferrer">
        新しいタブで開く
      </a>
    </p>
  );
}
