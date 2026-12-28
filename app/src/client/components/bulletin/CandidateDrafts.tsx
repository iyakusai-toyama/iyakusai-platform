import { useCallback, useEffect, useId, useRef, useState } from 'react';
import {
  BOARD_CANDIDATE_LIST_LABELS,
  BOARD_CANDIDATE_LISTS,
  BOARD_CANDIDATE_STATUS_LABELS,
  BOARD_CANDIDATES_HREF,
  boardFromCandidateHref,
  type BoardCandidate,
  type BoardCandidateList,
  type BoardCandidatesResponse,
  type BoardCandidateSource,
  type BoardSearchStatus,
} from '../../../shared/board-candidates';
import { bulletinAudienceLabel, bulletinPeriodLabel, defaultBulletinEndsOn, type BulletinDetailResponse } from '../../../shared/bulletin';
import { fmtListDate, toFailure } from '../../api';
import { useLoader } from '../../useLoader';
import { LoadStatus } from '../LoadStatus';
import { BodyText } from './BulletinDetail';
import { BulletinForm } from './BulletinForm';
import { boardPostHref, bulletinApi } from './bulletinApi';

// お知らせの候補 (2026-12-28, ../../../../docs/bulletin.md): the drafts the Bot found in the committee's Discord and mail. A
// member makes a notice of one (the form of a new notice, filled in) or marks it 不要. A row that was dealt with stays
// where it is, with the way back on it, until the list is read again.

/** Between two looks at a search that is waiting or running. */
const POLL_MS = 10_000;
/** A longer text is folded at first, so that the next draft is not a screen away. */
const LONG = { letters: 280, lines: 8 };

const EMPTY: Record<BoardCandidateList, string> = {
  open: '未処理の候補はありません。',
  handled: '処理済みの候補はありません。',
};

/** What the last search did, or how the present one stands, in one or two sentences. */
export function searchLine(s: BoardSearchStatus): string {
  const when = s.at ? fmtListDate(s.at) : '';
  switch (s.state) {
    case 'none':
      return 'まだ抽出したことはありません。はじめは、過去 2 週間の Discord と委員会メールを読みます。';
    case 'waiting':
      return `${when} に${s.byName ? `${s.byName}さんが` : ''}依頼しました。Bot が始めるまでお待ちください（1 分以内）。`;
    case 'running':
      return '抽出しています。数分かかります。この画面を離れても続きます。';
    case 'stalled':
      return `${when} の依頼が進んでいません。もう一度押しても続くときは、システム課に連絡してください。`;
    case 'failed':
      return `前回の抽出（${when}）は失敗しました。${s.problem ?? ''}もう一度押しても続くときは、システム課に連絡してください。`;
    case 'done': {
      const rest = s.backlog > 0 ? `まだ読んでいない新着が ${s.backlog} 件あります。もう一度押すと続きを読みます。` : '';
      if (s.messages === 0) return `前回の抽出（${when}）：新着はありませんでした。${rest}`;
      if (s.found === 0) return `前回の抽出（${when}）：新着 ${s.messages} 件を読みました。候補はありませんでした。${rest}`;
      return `前回の抽出（${when}）：新着 ${s.messages} 件から、候補が ${s.found} 件見つかりました。${rest}`;
    }
  }
}

const isSearching = (s: BoardSearchStatus) => s.state === 'waiting' || s.state === 'running';

export function CandidateDrafts() {
  const [list, setList] = useState<BoardCandidateList>('open');
  const [version, setVersion] = useState(0);
  const load = useCallback(
    (signal: AbortSignal) => {
      void version;
      return bulletinApi.candidates(list, signal);
    },
    [list, version],
  );
  const loader = useLoader<BoardCandidatesResponse>(load);
  const data = loader.data && loader.data.list === list ? loader.data : null;
  // What was dealt with on this page, over what was loaded; dropped when the list is read again.
  const [changed, setChanged] = useState<{ of: BoardCandidatesResponse | null; by: Record<string, BoardCandidate> }>({ of: null, by: {} });
  const mine = changed.of === loader.data ? changed.by : {};
  const items = (data?.items ?? []).map((c) => mine[c.id] ?? c);
  // The count follows what was dealt with here without reading the list again.
  const moved = (data?.items ?? []).reduce((n, c) => n + Number((mine[c.id] ?? c).status === 'open') - Number(c.status === 'open'), 0);
  const openTotal = (loader.data?.openTotal ?? 0) + moved;

  // The search as last told: the list's answer, or a later one of its own (the list itself does not move meanwhile).
  const [told, setTold] = useState<{ of: BoardCandidatesResponse | null; status: BoardSearchStatus } | null>(null);
  const search = told && told.of === loader.data ? told.status : (loader.data?.search ?? null);
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const searching = search !== null && isSearching(search);
  // Looks at the search until it has ended, then reads the list with what it found. A look that fails is not told.
  const [looks, setLooks] = useState(0);
  useEffect(() => {
    if (!searching) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void bulletinApi
        .candidates('open', controller.signal)
        .then((answer) => {
          if (controller.signal.aborted) return;
          if (isSearching(answer.search)) setTold({ of: loader.data, status: answer.search });
          else setVersion((n) => n + 1);
        })
        .catch(() => undefined)
        .finally(() => {
          if (!controller.signal.aborted) setLooks((n) => n + 1);
        });
    }, POLL_MS);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [searching, looks, loader.data]);

  async function ask() {
    setAsking(true);
    setError(null);
    try {
      setTold({ of: loader.data, status: await bulletinApi.searchCandidates() });
    } catch (err) {
      setError(toFailure(err).message);
    } finally {
      setAsking(false);
    }
  }

  return (
    <div className="layout bulletin-layout news-layout">
      <main className="main news board-candidates" aria-labelledby="candidates-title" data-testid="board-candidates">
        <div className="panel-head">
          <h2 id="candidates-title">お知らせの候補</h2>
          {search?.available && (
            <button type="button" className="secondary" disabled={asking || searching} onClick={() => void ask()} data-testid="candidates-search">
              {asking ? '依頼中…' : searching ? '抽出中…' : '今すぐ抽出する'}
            </button>
          )}
        </div>
        <p className="hint">Discord と委員会メールから、委員に知らせたほうがよいことを Bot（AI）が拾って下書きにしたものです。お知らせにするまで、掲示板には載りません。</p>
        {search && (
          <p className="hint" role="status" data-testid="candidates-status">
            {search.available ? searchLine(search) : 'この環境では Bot がつながっていないため、新しい抽出はできません。'}
          </p>
        )}
        {error && (
          <p className="status error" role="alert">
            {error}
          </p>
        )}
        <div className="bulletin-tools">
          <div className="view-switch" role="group" aria-label="表示する候補">
            {BOARD_CANDIDATE_LISTS.map((key) => (
              <button key={key} type="button" aria-pressed={list === key} onClick={() => setList(key)} data-testid={`candidates-list-${key}`}>
                {BOARD_CANDIDATE_LIST_LABELS[key]}
                {key === 'open' && openTotal > 0 && (
                  <span className="count-badge" aria-label={`${openTotal} 件`}>
                    {openTotal}
                  </span>
                )}
              </button>
            ))}
          </div>
        </div>
        <LoadStatus loader={loader} what="候補" />
        {data && data.items.length === 0 && (
          <p className="empty" data-testid="candidates-empty">
            {EMPTY[list]}
          </p>
        )}
        {items.length > 0 && (
          <ul className="bot-candidate-list" aria-label={`${BOARD_CANDIDATE_LIST_LABELS[list]}の候補`}>
            {items.map((c) => (
              <Draft key={c.id} candidate={c} onChanged={(next) => setChanged({ of: loader.data, by: { ...mine, [next.id]: next } })} />
            ))}
          </ul>
        )}
      </main>
    </div>
  );
}

function Draft({ candidate: c, onChanged }: { candidate: BoardCandidate; onChanged: (next: BoardCandidate) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const id = useId();
  const actions = useRef<HTMLDivElement>(null);

  async function decide(action: 'dismiss' | 'reopen') {
    setBusy(true);
    setError(null);
    try {
      onChanged((await bulletinApi.decideCandidate(c.id, action)).candidate);
      // The button pressed is gone: the keyboard goes on from the one in its place.
      requestAnimationFrame(() => actions.current?.querySelector<HTMLElement>('button, a')?.focus({ preventScroll: true }));
    } catch (err) {
      setError(toFailure(err).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <li className={`bot-candidate board-candidate ${c.status === 'open' ? '' : 'is-settled'}`} data-testid="board-candidate" data-status={c.status}>
      <p className="bulletin-row-title">
        {c.status !== 'open' && <span className="bulletin-phase bulletin-phase-ended">{BOARD_CANDIDATE_STATUS_LABELS[c.status]}</span>}
        {c.important && <span className="bulletin-mark bulletin-mark-important">重要</span>}
        <span className="facts-line">
          <span>対象：{bulletinAudienceLabel(c.departments)}</span>
          <span>{c.endsOn ? bulletinPeriodLabel(null, c.endsOn) : '期限の記載なし'}</span>
        </span>
      </p>
      <h3 id={id}>{c.title}</h3>
      <DraftText text={c.body} />
      {c.reason && <p className="hint">AI が選んだ理由：{c.reason}</p>}
      <Sources sources={c.sources} />
      {error && (
        <p className="status error" role="alert">
          {error}
        </p>
      )}
      <div ref={actions} className="bot-actions" role="group" aria-labelledby={id}>
        {c.status === 'open' && (
          <>
            <a className="button" href={boardFromCandidateHref(c.id)} data-testid="candidate-use">
              お知らせを作成
            </a>
            <button type="button" className="secondary" disabled={busy} onClick={() => void decide('dismiss')} data-testid="candidate-dismiss">
              不要
            </button>
          </>
        )}
        {c.status === 'dismissed' && (
          <button type="button" className="secondary" disabled={busy} onClick={() => void decide('reopen')} data-testid="candidate-reopen">
            元に戻す
          </button>
        )}
        {c.status === 'expired' && (
          <a className="button secondary" href={boardFromCandidateHref(c.id)}>
            お知らせを作成
          </a>
        )}
        {c.postId && (
          <a className="button secondary" href={boardPostHref(c.postId)}>
            お知らせを見る
          </a>
        )}
      </div>
      {c.decidedByName && c.decidedAt && (
        <p className="hint" role="status">
          {c.decidedByName}さんが {fmtListDate(c.decidedAt)} に{c.status === 'posted' ? 'お知らせを作成しました。' : '不要にしました。'}
        </p>
      )}
    </li>
  );
}

function DraftText({ text }: { text: string }) {
  const [whole, setWhole] = useState(false);
  if (!text) return null;
  const long = text.length > LONG.letters || text.split('\n').length > LONG.lines;
  return (
    <>
      <div className={long && !whole ? 'board-candidate-fold' : undefined}>
        <BodyText text={text} />
      </div>
      {long && (
        <button type="button" className="link-button" aria-expanded={whole} onClick={() => setWhole(!whole)}>
          {whole ? '本文をたたむ' : '本文をすべて表示'}
        </button>
      )}
    </>
  );
}

function Sources({ sources, open = false }: { sources: BoardCandidateSource[]; open?: boolean }) {
  return (
    <details className="bot-sources" open={open}>
      <summary>元の記録（{sources.length} 件）</summary>
      <ul>
        {sources.map((s, i) => (
          <li key={i}>
            <span className="facts-line">
              <span>{s.label}</span>
              <span>
                {s.author}・{fmtListDate(s.at)}
              </span>
              {s.url && (
                <a href={s.url} target="_blank" rel="noopener noreferrer">
                  Discord で開く
                </a>
              )}
            </span>
            <p>{s.excerpt}</p>
          </li>
        ))}
      </ul>
    </details>
  );
}

const backToCandidates = () => {
  window.location.hash = BOARD_CANDIDATES_HREF;
};

/** The form of a new notice, filled in from a draft, with what it is from under it to check against. */
export function CandidateForm({ id, departments, today, onSaved }: { id: string; departments: string[]; today: string; onSaved: (detail: BulletinDetailResponse) => void }) {
  const load = useCallback((signal: AbortSignal) => bulletinApi.candidate(id, signal), [id]);
  const loader = useLoader(load);
  const c = loader.data?.candidate ?? null;
  if (!c) {
    return (
      <>
        <LoadStatus loader={loader} what="候補" />
        {loader.error && (
          <p>
            <a href={BOARD_CANDIDATES_HREF}>お知らせの候補に戻る</a>
          </p>
        )}
      </>
    );
  }
  if (c.status === 'posted') {
    return (
      <div className="detail-placeholder" data-testid="candidate-taken">
        <h2>この候補は、すでにお知らせになっています</h2>
        <p>{c.decidedByName ? `${c.decidedByName}さんが作成しました。` : ''}</p>
        <p>
          <a href={c.postId ? boardPostHref(c.postId) : BOARD_CANDIDATES_HREF}>{c.postId ? 'お知らせを見る' : 'お知らせの候補に戻る'}</a>
        </p>
      </div>
    );
  }
  return (
    <>
      <BulletinForm
        mode="new"
        initial={{ title: c.title, body: c.body, important: c.important, departments: c.departments, startsOn: null, endsOn: c.endsOn ?? defaultBulletinEndsOn(today) }}
        candidateId={c.id}
        note="Bot（AI）の下書きです。日時・場所・表示対象を下の「元の記録」と見比べ、必要なら直してから掲載してください。"
        departments={departments}
        today={today}
        onCancel={backToCandidates}
        onSaved={onSaved}
      />
      <section className="panel board-candidate-from" aria-label="元の記録">
        <Sources sources={c.sources} open />
      </section>
    </>
  );
}
