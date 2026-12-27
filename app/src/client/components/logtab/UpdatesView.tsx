import { useCallback, useMemo, useState } from 'react';
import { APP_UPDATE_REPOSITORY_URL } from '../../../shared/app-update';
import {
  matchesUpdateSearch,
  UPDATE_HOW_LABELS,
  UPDATE_LOG_LIMITS,
  UPDATE_RESULT_LABELS,
  UPDATE_TARGET_LABELS,
  UPDATE_TARGETS,
  updateSearchWords,
  type UpdateLogItem,
  type UpdateLogResponse,
  type UpdateTarget,
} from '../../../shared/update-log';
import { NEWS_HREF } from '../../../shared/news';
import { api } from '../../api';
import { useLoader } from '../../useLoader';
import { LoadStatus } from '../LoadStatus';

// ログ › システムの更新 (2026-12-12; ../../../../docs/update-log.md): what changed in production, newest first. A search
// (every word, as the chat logs') and the target narrow the list on this screen; 100 rows at a time.

const WEEKDAYS = ['日', '月', '火', '水', '木', '金', '土'];

/** The time in Japan, as the record has it: 2026/12/11（木）19:43, ごろ for an approximate time, the day alone for a day. */
export function updateWhen(item: Pick<UpdateLogItem, 'at' | 'precision'>): string {
  const t = Date.parse(item.at);
  if (!Number.isFinite(t)) return item.at;
  const jst = new Date(t + 9 * 3_600_000);
  const day = `${jst.getUTCFullYear()}/${String(jst.getUTCMonth() + 1).padStart(2, '0')}/${String(jst.getUTCDate()).padStart(2, '0')}（${WEEKDAYS[jst.getUTCDay()]}）`;
  if (item.precision === 'day') return day;
  const time = `${String(jst.getUTCHours()).padStart(2, '0')}:${String(jst.getUTCMinutes()).padStart(2, '0')}`;
  return item.precision === 'approx' ? `${day} ${time}ごろ` : `${day} ${time}`;
}

/** The PRs shown open: a few; more are folded under their count. */
const OPEN_PRS = 5;

// The repository's address lives in the screen's code, not in the answer (the public demo's recordings carry no
// address outside the reserved names; scripts/pages-demo/screen.mjs).
const repositoryUrl = APP_UPDATE_REPOSITORY_URL;

function UpdateRow({ item }: { item: UpdateLogItem }) {
  const versions = item.from || item.to ? `${item.from ?? '？'} → ${item.to ?? '？'}` : null;
  const how = `${UPDATE_HOW_LABELS[item.how]}${item.by ? `（${item.by}）` : ''}`;
  const prList = (
    <ul className="update-prs">
      {item.prs.map((pr) => (
        <li key={pr.number}>
          <a href={`${repositoryUrl}/pull/${pr.number}`} target="_blank" rel="noopener noreferrer">
            #{pr.number}
          </a>{' '}
          {pr.title}
        </li>
      ))}
    </ul>
  );
  return (
    <li className="update-item" data-testid="update-item" data-target={item.target} data-result={item.result}>
      <time className="update-when" dateTime={item.at}>
        {updateWhen(item)}
      </time>
      <div className="update-main">
        <p className="update-head">
          <span className="chip update-target">{UPDATE_TARGET_LABELS[item.target]}</span>
          {item.result !== 'done' && <span className={`chip update-result-${item.result}`}>{UPDATE_RESULT_LABELS[item.result]}</span>}
          <span className="update-title">{item.title}</span>
        </p>
        <p className="row-sub">
          {versions && (
            <>
              <span className="update-versions">{versions}</span>・
            </>
          )}
          {how}
        </p>
        {item.detail && <p className="update-detail">{item.detail}</p>}
        {item.prs.length > 0 && item.prs.length <= OPEN_PRS && prList}
        {item.prs.length > OPEN_PRS && (
          <details className="update-prs-more">
            <summary>入った変更（PR {item.prs.length} 件）</summary>
            {prList}
          </details>
        )}
        {item.otherCommits > 0 && <p className="hint">PR のない変更が {item.otherCommits} 件あります。</p>}
      </div>
    </li>
  );
}

export function UpdatesView({ refresh }: { refresh: number }) {
  const load = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      return api<UpdateLogResponse>('GET', '/api/update-log', undefined, signal);
    },
    [refresh],
  );
  const log = useLoader(load);
  const [target, setTarget] = useState<UpdateTarget | null>(null);
  const [query, setQuery] = useState('');
  const [shown, setShown] = useState<number>(UPDATE_LOG_LIMITS.page);

  const items = useMemo(() => log.data?.items ?? [], [log.data]);
  const words = useMemo(() => updateSearchWords(query), [query]);
  const searched = useMemo(() => items.filter((i) => matchesUpdateSearch(i, words)), [items, words]);
  const visible = useMemo(() => (target ? searched.filter((i) => i.target === target) : searched), [searched, target]);
  const counts = useMemo(() => {
    const c: Record<UpdateTarget, number> = { app: 0, bot: 0, site: 0, server: 0 };
    for (const i of searched) c[i.target] += 1;
    return c;
  }, [searched]);

  if (!log.data) {
    if (log.error?.status === 404) {
      return (
        <p className="status error" role="alert" data-testid="updates-forbidden">
          システムの更新の記録を見る権限がありません。
        </p>
      );
    }
    return <LoadStatus loader={log} what="システムの更新の記録" />;
  }
  const data = log.data;
  const choose = (next: UpdateTarget | null) => {
    setTarget(next);
    setShown(UPDATE_LOG_LIMITS.page);
  };

  return (
    <div className="updates" data-testid="updates">
      <p className="hint">
        本番の基盤システム（アプリ・Bot・Web サイト・サーバー）に入った変更です。画面のボタンでのアプリの更新は自動で載ります。そのほかは、担当者が記録を足したときに載ります。委員の使い方に関わるものは、<a href={NEWS_HREF}>掲示板 › News</a> に短くまとめています。
      </p>
      {data.record.state === 'unreadable' && (
        <p className="status error" role="alert" data-testid="updates-record-unreadable">
          更新の記録のファイルを読めないため、画面のボタンでの更新だけを表示しています（{data.record.reason}）。担当者に伝えてください。
        </p>
      )}
      {data.buttonProblem && (
        <p className="status error" role="alert" data-testid="updates-runs-unreadable">
          画面のボタンでの更新の記録を読めません。担当者に伝えてください。
        </p>
      )}
      <form className="gchat-search" role="search" onSubmit={(e) => e.preventDefault()}>
        <label htmlFor="updates-q">ことばで探す（題・PR の番号と題・版）</label>
        <div className="gchat-search-row">
          <input
            id="updates-q"
            type="search"
            value={query}
            maxLength={100}
            onChange={(e) => {
              setQuery(e.target.value);
              setShown(UPDATE_LOG_LIMITS.page);
            }}
            placeholder="例：公式LINE、#238"
            data-testid="updates-q"
          />
          {query && (
            <button type="button" className="secondary" onClick={() => setQuery('')} data-testid="updates-q-clear">
              検索を解除
            </button>
          )}
        </div>
      </form>
      <div className="logs-kinds update-targets" role="group" aria-label="対象">
        <button type="button" className={target === null ? undefined : 'secondary'} aria-pressed={target === null} onClick={() => choose(null)} data-testid="updates-target-all">
          すべて（{searched.length}）
        </button>
        {UPDATE_TARGETS.map((t) => (
          <button type="button" key={t} className={target === t ? undefined : 'secondary'} aria-pressed={target === t} onClick={() => choose(t)} data-testid={`updates-target-${t}`}>
            {UPDATE_TARGET_LABELS[t]}（{counts[t]}）
          </button>
        ))}
      </div>
      {items.length === 0 && (
        <p className="empty" data-testid="updates-empty">
          {data.record.state === 'missing' ? 'まだ記録がありません。' : '記録がありません。'}
        </p>
      )}
      {items.length > 0 && visible.length === 0 && (
        <p className="empty" data-testid="updates-none">
          条件に合う記録がありません。
          <button
            type="button"
            className="link-button"
            onClick={() => {
              setQuery('');
              choose(null);
            }}
          >
            条件を解除する
          </button>
        </p>
      )}
      {visible.length > 0 && (
        <>
          <p className="status" role="status" aria-live="polite" data-testid="updates-count">
            {visible.length} 件{visible.length > shown ? `（新しい ${shown} 件を表示）` : ''}
          </p>
          <ol className="update-list" data-testid="update-list">
            {visible.slice(0, shown).map((item) => (
              <UpdateRow key={item.id} item={item} />
            ))}
          </ol>
          {visible.length > shown && (
            <button type="button" className="secondary" onClick={() => setShown((n) => n + UPDATE_LOG_LIMITS.page)} data-testid="updates-more">
              続きの {Math.min(UPDATE_LOG_LIMITS.page, visible.length - shown)} 件を表示
            </button>
          )}
        </>
      )}
    </div>
  );
}
