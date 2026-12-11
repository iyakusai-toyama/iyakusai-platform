import { useCallback, useEffect, useState, type FormEvent } from 'react';
import {
  daysLeftLabel,
  EXTERNAL_DEADLINE_LIMITS,
  isDeadlineDate,
  watchSummary,
  WATCH_LEVEL_LABELS,
  worstWatchLevel,
  type ExternalDeadlineView,
  type ExternalDeadlinesSave,
  type WatchLevel,
  type WatchResponse,
} from '../../shared/watch';
import {
  featureConfigFix,
  featureConfigSummary,
  featureSettingsLevel,
  featureWatchLevel,
  featureWatchLevels,
  FEATURE_CONFIG_STATE_LABELS,
  type FeatureConfigView,
} from '../../shared/feature-config';
import { api, fmtDate, toFailure } from '../api';
import { useLoader } from '../useLoader';
import { LoadStatus } from './LoadStatus';
import './watch.css';

// 設定 › 期限と見張り (2026-12-11, ../../docs/watch.md, access administrators): what breaks silently, on one screen.
// Each check shows its level (正常・注意・警告・分からない — 分からない is never counted as fine), when it was last seen,
// the days left of a deadline, and what to look at. The master administrators add, edit and delete the deadlines
// outside the app. Asked when the settings open and with 再読み込み (the server keeps its TLS handshakes a while).
// Below the checks, the optional features (2026-12-11): on, not set up, or stopped and why, as the server's start saw
// them; a stopped one counts as 警告 at the top.
// A server without the route (404) or a person without the grant (404) takes the part off the list.

const URL_WATCH = '/api/system/watch';

function LevelChip({ level }: { level: WatchLevel }) {
  return <span className={`chip watch-chip ${level}`}>{WATCH_LEVEL_LABELS[level]}</span>;
}

const statusClass = (level: WatchLevel) => (level === 'alert' ? 'error' : level === 'warn' ? 'warning' : level === 'ok' ? 'ok' : 'info');

interface Draft {
  /** null: a new deadline. */
  id: string | null;
  name: string;
  date: string;
  note: string;
}

const EMPTY_DRAFT: Draft = { id: null, name: '', date: '', note: '' };

function draftProblem(d: Draft): string | null {
  if (!d.name.trim()) return '名前を入力してください。';
  if (d.name.trim().length > EXTERNAL_DEADLINE_LIMITS.name) return `名前は ${EXTERNAL_DEADLINE_LIMITS.name} 文字までです。`;
  if (!isDeadlineDate(d.date)) return '期限の日付を入力してください。';
  if (d.note.trim().length > EXTERNAL_DEADLINE_LIMITS.note) return `メモは ${EXTERNAL_DEADLINE_LIMITS.note} 文字までです。`;
  return null;
}

export function WatchPanel({ onAvailable }: { onAvailable?: (available: boolean) => void }) {
  const [round, setRound] = useState(0);
  const load = useCallback(
    async (signal: AbortSignal) => {
      void round;
      try {
        return await api<WatchResponse>('GET', URL_WATCH, undefined, signal);
      } catch (error) {
        const status = toFailure(error).status;
        if (status === 404 || status === 403) return null;
        throw error;
      }
    },
    [round],
  );
  const loader = useLoader(load);
  const [saved, setSaved] = useState<WatchResponse | null>(null);
  const data = saved ?? loader.data;
  const absent = !loader.loading && !loader.error && !data;
  useEffect(() => {
    if (!loader.loading) onAvailable?.(!absent);
  }, [loader.loading, absent, onAvailable]);
  useEffect(() => setSaved(null), [loader.data]);

  const [draft, setDraft] = useState<Draft | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  if (absent) return null;

  const reload = () => {
    setDone(null);
    setError(null);
    setRound((n) => n + 1);
  };

  const saveList = async (items: ExternalDeadlinesSave['items'], message: string) => {
    if (!data) return;
    setBusy(true);
    setError(null);
    setDone(null);
    try {
      const next = await api<WatchResponse>('PUT', '/api/system/deadlines', { items, expectedVersion: data.deadlines.version } satisfies ExternalDeadlinesSave);
      setSaved(next);
      setDraft(null);
      setRemoving(null);
      setDone(message);
    } catch (err) {
      setError(toFailure(err).message);
    } finally {
      setBusy(false);
    }
  };

  const current = (data?.deadlines.items ?? []).map((d) => ({ id: d.id, name: d.name, date: d.date, note: d.note }));

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!draft) return;
    const problem = draftProblem(draft);
    if (problem) {
      setError(problem);
      return;
    }
    const item = { id: draft.id, name: draft.name.trim(), date: draft.date, note: draft.note.trim() };
    const items = draft.id === null ? [...current, item] : current.map((d) => (d.id === draft.id ? item : d));
    void saveList(items, draft.id === null ? `「${item.name}」を追加しました。` : `「${item.name}」を保存しました。`);
  };

  const remove = (d: ExternalDeadlineView) => void saveList(current.filter((x) => x.id !== d.id), `「${d.name}」を削除しました。`);

  const form = (d: Draft) => (
    <form className="watch-form" onSubmit={submit} data-testid="watch-deadline-form" aria-label={d.id === null ? '期限の追加' : '期限の編集'}>
      <label>
        名前（例：ドメイン iyakusai.example）
        <input type="text" value={d.name} maxLength={EXTERNAL_DEADLINE_LIMITS.name} onChange={(e) => setDraft({ ...d, name: e.target.value })} required />
      </label>
      <label>
        期限（この日まで有効）
        <input type="date" value={d.date} min="2000-01-01" max="2100-12-31" onChange={(e) => setDraft({ ...d, date: e.target.value })} required />
      </label>
      <label>
        メモ（任意・どこで更新するか など。この画面にだけ表示）
        <input type="text" value={d.note} maxLength={EXTERNAL_DEADLINE_LIMITS.note} onChange={(e) => setDraft({ ...d, note: e.target.value })} />
      </label>
      <p className="hint">パスワード・契約番号・カード番号は入力しないでください。名前と日付は、期限が近づくと Discord の #システム課only にも知らせます。</p>
      <div className="watch-form-actions">
        <button type="submit" disabled={busy}>
          {busy ? '保存中…' : d.id === null ? '追加' : '保存'}
        </button>
        <button type="button" className="secondary" disabled={busy} onClick={() => (setDraft(null), setError(null))}>
          キャンセル
        </button>
      </div>
    </form>
  );

  const levels = data ? [...data.items.map((i) => i.level), ...featureWatchLevels(data.features), ...data.deadlines.items.map((d) => d.level)] : [];
  const top = worstWatchLevel(levels);

  return (
    <section className="admin watch" aria-labelledby="watch-title" data-testid="watch">
      <h3 id="watch-title">期限と見張り</h3>
      <p className="hint">止まっても気づきにくいもの・期限で切れるものを 1 か所にまとめています。確認できないものは「分からない」と表示します（正常という意味ではありません）。</p>
      <LoadStatus loader={loader} what="期限と見張り" compact />
      {data && (
        <>
          <p className={`status ${statusClass(top)}`} role="status" data-testid="watch-summary">
            {watchSummary(levels)}
          </p>
          <div className="watch-meta">
            <span data-testid="watch-checked-at">{fmtDate(data.checkedAt)} 時点</span>
            <button type="button" className="secondary" onClick={reload} disabled={loader.loading || busy}>
              再読み込み
            </button>
          </div>

          <ul className="watch-items" aria-label="見張っている項目" data-testid="watch-items">
            {data.items.map((item) => (
              <li key={item.key} className="watch-item" data-key={item.key} data-level={item.level}>
                <div className="watch-item-head">
                  <LevelChip level={item.level} />
                  <strong>{item.label}</strong>
                  {item.daysLeft !== null && <span className="watch-days">{daysLeftLabel(item.daysLeft)}</span>}
                </div>
                <p className="watch-item-summary">{item.summary}</p>
                <p className="hint">
                  最後に確認：{item.checkedAt ? fmtDate(item.checkedAt) : '—'}
                  <br />
                  見るところ：{item.hint}
                </p>
              </li>
            ))}
          </ul>

          <FeatureConfigs view={data.features} />

          <h4 className="watch-heading">外の期限（ドメイン・契約など）</h4>
          {!data.deadlines.available && <p className="hint">このサーバーには外の期限の保存先がありません。</p>}
          {data.deadlines.unreadable && (
            <p className="status error" role="alert" data-testid="watch-deadlines-unreadable">
              保存した期限を読み込めません（{data.deadlines.unreadable}）。いまは空として表示しています。{data.deadlines.canEdit ? '追加して保存すると、新しい一覧に切り替わります（読めないファイルは別名で残ります）。' : ''}
            </p>
          )}
          {data.deadlines.available && data.deadlines.items.length === 0 && !data.deadlines.unreadable && (
            <p className="empty">まだ登録がありません。{data.deadlines.canEdit ? 'ドメインやサーバーの契約の期限を追加してください。' : '追加できるのはマスター管理者です。'}</p>
          )}
          {data.deadlines.items.length > 0 && (
            <ul className="watch-items" aria-label="外の期限" data-testid="watch-deadlines">
              {data.deadlines.items.map((d) =>
                draft && draft.id === d.id ? (
                  <li key={d.id} className="watch-item">
                    {form(draft)}
                  </li>
                ) : (
                  <li key={d.id} className="watch-item" data-key={`ext:${d.id}`} data-level={d.level}>
                    <div className="watch-item-head">
                      <LevelChip level={d.level} />
                      <strong>{d.name}</strong>
                      <span className="watch-days">
                        {d.date}・{daysLeftLabel(d.daysLeft)}
                      </span>
                    </div>
                    {d.note && <p className="watch-item-summary">{d.note}</p>}
                    {data.deadlines.canEdit &&
                      (removing === d.id ? (
                        <div className="watch-form-actions" role="group" aria-label={`「${d.name}」の削除の確認`}>
                          <span>「{d.name}」を削除しますか？</span>
                          <button type="button" className="danger" disabled={busy} onClick={() => remove(d)}>
                            削除する
                          </button>
                          <button type="button" className="secondary" disabled={busy} onClick={() => setRemoving(null)}>
                            キャンセル
                          </button>
                        </div>
                      ) : (
                        <div className="watch-form-actions">
                          <button type="button" className="secondary" disabled={busy || draft !== null} onClick={() => (setDraft({ id: d.id, name: d.name, date: d.date, note: d.note }), setDone(null), setError(null))}>
                            編集
                          </button>
                          <button type="button" className="secondary" disabled={busy || draft !== null} onClick={() => (setRemoving(d.id), setDone(null))}>
                            削除
                          </button>
                        </div>
                      ))}
                  </li>
                ),
              )}
            </ul>
          )}
          {data.deadlines.canEdit && draft?.id === null && form(draft)}
          {data.deadlines.canEdit && draft === null && data.deadlines.items.length < EXTERNAL_DEADLINE_LIMITS.items && (
            <p>
              <button type="button" disabled={busy} onClick={() => (setDraft(EMPTY_DRAFT), setDone(null), setError(null), setRemoving(null))}>
                ＋ 期限を追加
              </button>
            </p>
          )}
          {error && (
            <p className="status error" role="alert" data-testid="watch-error">
              {error}
            </p>
          )}
          {done && (
            <p className="status ok" role="status" data-testid="watch-done">
              {done}
            </p>
          )}
          {data.deadlines.updatedAt && (
            <p className="hint">
              最後の変更：{fmtDate(data.deadlines.updatedAt)}・{data.deadlines.updatedByName ?? '不明'}
            </p>
          )}

          <h4 className="watch-heading">Discord への知らせ</h4>
          <Notices data={data} />
        </>
      )}
    </section>
  );
}

/**
 * The optional features (each on with its own file next to mailbox.json): what stopped and why, and what to do. Left
 * out on a server without the mail configuration (the demo runs some of them on synthetic data) or older than this.
 */
function FeatureConfigs({ view }: { view: FeatureConfigView | null | undefined }) {
  if (!view) return null;
  const summary = featureConfigSummary(view);
  return (
    <>
      <h4 className="watch-heading" id="watch-features-title">
        任意の機能の設定
      </h4>
      <p className="hint" data-testid="watch-features-read-at">
        アプリの起動時（{fmtDate(view.readAt)}）に設定ファイルを読み込んだ結果です。設定ファイルを修正したあとは、アプリを再起動するまでこの表示は変わりません。
      </p>
      {summary && (
        <p className="status error" data-testid="watch-features-summary">
          {summary}
        </p>
      )}
      <ul className="watch-items" aria-labelledby="watch-features-title" data-testid="watch-features">
        {view.items.map((f) => {
          const fix = featureConfigFix(f);
          return (
            <li key={f.key} className="watch-item" data-key={`feature:${f.key}`} data-state={f.state}>
              <div className="watch-item-head">
                <span className={`chip watch-chip ${featureWatchLevel(f.state) ?? 'none'}`}>{FEATURE_CONFIG_STATE_LABELS[f.state]}</span>
                <strong>{f.label}</strong>
                <span className="watch-days">{f.file}</span>
              </div>
              {f.reason && <p className="watch-item-summary">理由：{f.reason}</p>}
              {fix && <p className="hint">{f.state === 'off' ? fix : `対処：${fix}`}</p>}
            </li>
          );
        })}
      </ul>
      {view.screen && (view.screen.unreadable || view.screen.problems.length > 0) && (
        <div className="watch-item" data-testid="watch-feature-settings" data-level={featureSettingsLevel(view.screen) ?? 'ok'}>
          <div className="watch-item-head">
            <span className={`chip watch-chip ${featureSettingsLevel(view.screen) ?? 'ok'}`}>{WATCH_LEVEL_LABELS[featureSettingsLevel(view.screen) ?? 'ok']}</span>
            <strong>機能の設定（画面で変更した値）</strong>
            <span className="watch-days">{view.screen.file}</span>
          </div>
          {view.screen.unreadable ? (
            <p className="watch-item-summary">
              理由：保存した値を読み込めません（{view.screen.unreadable}）。公式LINE の送信・録音を残す日数・権限管理者だけに表示する送信元は、設定ファイルの値で動いています。画面で追加した送信元のメールは、件名・本文で認証メールと判定できないものが委員全員に表示されています。
            </p>
          ) : (
            <ul className="watch-item-summary">
              {view.screen.problems.map((p) => (
                <li key={p.label}>
                  {p.label}：{p.reason}
                </li>
              ))}
            </ul>
          )}
          <p className="hint">対処：設定 › 機能の設定 で値を保存し直すと、その値に切り替わります（再起動は不要です）。</p>
        </div>
      )}
    </>
  );
}

/** Whether the Bot posts the notices, what is waiting, and the last one posted. */
function Notices({ data }: { data: WatchResponse }) {
  const n = data.notices;
  return (
    <div data-testid="watch-notices">
      <p className="hint">期限の 30 日前・7 日前・当日（その後は 1 日 1 回）と、Bot の AI が答えられなくなったとき・戻ったときに、Bot が Discord へ 1 通ずつ送信します。</p>
      <p data-testid="watch-notices-route">
        {n.botSeenAt === null
          ? 'Bot からまだ報告がありません（Bot が古い版か、アプリとの連携が無い）。知らせは送信されません。'
          : n.posting
            ? `Bot が送信先に送信します（Bot の最後の報告 ${fmtDate(n.botSeenAt)}）。`
            : `Bot に送信先が設定されていないため、送信しません（Bot の最後の報告 ${fmtDate(n.botSeenAt)}）。Bot の設定 [kiban] の watch_channel_id で決めます。`}
      </p>
      {n.pending.length > 0 && (
        <>
          <p>まだ送信していない知らせ（{n.pending.length} 件）：</p>
          <ul className="watch-notice-list" data-testid="watch-notices-pending">
            {n.pending.map((p) => (
              <li key={p.id}>{p.text}</li>
            ))}
          </ul>
        </>
      )}
      <p className="hint" data-testid="watch-notices-last">
        {n.lastSent ? `最後に送信した知らせ：${fmtDate(n.lastSent.at)}「${n.lastSent.text}」` : 'まだ送信した知らせはありません。'}
      </p>
    </div>
  );
}
