import { useCallback, useEffect, useState, type FormEvent, type KeyboardEvent } from 'react';
import {
  CLAUDE_TOKEN_LIMITS,
  CLAUDE_TOKEN_PHASE_LABELS,
  CLAUDE_TOKEN_REAUTH_REQUIRED,
  claudeTokenPrintText,
  claudeTokenShapeProblem,
  isActiveClaudeTokenPhase,
  type ClaudeTokenCancelBody,
  type ClaudeTokenReplaceBody,
  type ClaudeTokenRequestView,
  type ClaudeTokenResponse,
  type ClaudeTokenStatus,
} from '../../shared/claude-token';
import { api, fmtDate, toFailure } from '../api';
import { useLoader } from '../useLoader';
import { Facts } from './books/common';
import { LoadStatus } from './LoadStatus';
import './app-update.css';
import './claude-token.css';

// 設定 › Bot の AI（Claude）(2026-12-11, ../../docs/contracts/claude-token.md): the long-lived Claude token the Bot, the
// task suggestions and the minutes' summaries use is replaced here. Two steps, so the token's field and the login
// password's are never in one form (a password manager could take the pair for a change of password and keep the
// token): the token is pasted (type=password, autocomplete off, never shown again, kept only in this component's
// memory until the request is sent or cancelled), then the login password is typed again and the server seals the
// token for the host tool. The screen follows the request every 5 seconds until the host says how it ended. A server
// without the route, a person who may not replace it (404) or a server whose host tool is not set up (installed: false)
// takes the part off the list.

const URL_TOKEN = '/api/claude-token';

type Step = { at: 'idle' } | { at: 'token'; error: string | null } | { at: 'confirm'; token: string; password: string; error: string | null };

function PhaseChip({ phase }: { phase: ClaudeTokenStatus['phase'] }) {
  const tone = phase === 'done' ? 'ok' : phase === 'failed' ? 'alert' : phase === 'refused' ? 'warn' : 'active';
  return <span className={`chip app-update-chip ${tone}`}>{CLAUDE_TOKEN_PHASE_LABELS[phase]}</span>;
}

/** Hints for the password managers that the token's field is not a password to keep. */
const NOT_A_PASSWORD = { 'data-1p-ignore': 'true', 'data-lpignore': 'true', 'data-bwignore': 'true', 'data-form-type': 'other' } as const;

export function ClaudeTokenPanel({ onAvailable }: { onAvailable?: (available: boolean) => void }) {
  const [round, setRound] = useState(0);
  const load = useCallback(
    async (signal: AbortSignal) => {
      void round;
      try {
        return await api<ClaudeTokenResponse>('GET', URL_TOKEN, undefined, signal);
      } catch (error) {
        const status = toFailure(error).status;
        if (status === 404 || status === 403) return null;
        throw error;
      }
    },
    [round],
  );
  const loader = useLoader(load);
  // The answer of a press, shown until the next reading replaces it.
  const [saved, setSaved] = useState<{ value: ClaudeTokenResponse; over: ClaudeTokenResponse | null } | null>(null);
  const data = saved && saved.over === loader.data ? saved.value : loader.data;
  // Not set up on this server (no host.json) counts as absent: the part is not listed.
  const absent = !loader.loading && !loader.error && (!data || !data.installed);
  useEffect(() => {
    if (!loader.loading) onAvailable?.(!absent);
  }, [loader.loading, absent, onAvailable]);

  const [step, setStep] = useState<Step>({ at: 'idle' });
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState<string | null>(null);
  const [following, setFollowing] = useState<{ id: string; since: number } | null>(null);

  const status = data?.installed && data.status.state === 'ok' ? data.status.value : null;
  const pending = data?.installed && data.request.state === 'ok' ? data.request.value : null;
  const running = status !== null && isActiveClaudeTokenPhase(status.phase);
  const followed = following !== null && status !== null && !running && status.requestId === following.id;
  const withdrawnElsewhere = following !== null && !!data?.installed && data.withdrawnId === following.id && pending === null && !running;
  const waitingForHost = following !== null && !followed && !withdrawnElsewhere;
  const inFlight = !!data?.installed && (pending !== null || running || waitingForHost);

  // Followed until the host says how it ended, or for 10 minutes at most (the trial question takes up to 4).
  useEffect(() => {
    if (!following) return;
    const left = followed || withdrawnElsewhere ? 0 : following.since + 10 * 60_000 - Date.now();
    const timer = window.setTimeout(() => {
      // The result (or the withdrawal) is shown in its place: 依頼しました is over.
      if (followed || withdrawnElsewhere) setSent(null);
      setFollowing(null);
    }, Math.max(0, left));
    return () => window.clearTimeout(timer);
  }, [following, followed, withdrawnElsewhere]);
  useEffect(() => {
    if (!inFlight || loader.loading) return;
    const timer = window.setTimeout(() => setRound((n) => n + 1), CLAUDE_TOKEN_LIMITS.pollMs);
    return () => window.clearTimeout(timer);
  }, [inFlight, loader.loading, round]);

  if (absent || !data) {
    return absent ? null : <LoadStatus loader={loader} what="Bot の AI の設定" compact />;
  }
  const host = data.host!;

  const close = () => {
    setStep({ at: 'idle' });
    setDraft('');
  };
  const reload = () => {
    setError(null);
    setSent(null);
    setRound((n) => n + 1);
  };

  // Step 1 → 2: the shape is checked here too (the server checks it again); nothing of the token is shown but its length.
  const next = () => {
    const token = draft.trim();
    const problem = claudeTokenShapeProblem(token, data.maxTokenLength);
    if (problem) {
      setStep({ at: 'token', error: problem });
      return;
    }
    setDraft('');
    setStep({ at: 'confirm', token, password: '', error: null });
  };
  const onTokenKey = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      next();
    }
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (step.at !== 'confirm') return;
    setBusy(true);
    setError(null);
    try {
      try {
        await api('POST', '/api/auth/reauth', { password: step.password });
      } catch (err) {
        setStep({ ...step, error: toFailure(err).message });
        return;
      }
      const result = await api<ClaudeTokenResponse>('POST', `${URL_TOKEN}/replace`, { token: step.token } satisfies ClaudeTokenReplaceBody);
      setSaved({ value: result, over: loader.data });
      close();
      if (result.request.state === 'ok') setFollowing({ id: result.request.value.id, since: Date.now() });
      setSent('入れ替えを依頼しました。サーバーの道具が新しいトークンを設定して、試しの問い合わせで確認します（数十秒〜4 分ほど）。');
    } catch (err) {
      const f = toFailure(err);
      if (f.body?.error === CLAUDE_TOKEN_REAUTH_REQUIRED) setStep({ ...step, password: '', error: f.message });
      else {
        close();
        setError(f.message);
        setRound((n) => n + 1);
      }
    } finally {
      setBusy(false);
    }
  };

  const cancel = async (id: string) => {
    setBusy(true);
    setError(null);
    setSent(null);
    try {
      const result = await api<ClaudeTokenResponse>('POST', `${URL_TOKEN}/cancel`, { id } satisfies ClaudeTokenCancelBody);
      setSaved({ value: result, over: loader.data });
      setFollowing(null);
      setSent('依頼を取り消しました。Bot の設定は変わっていません。');
    } catch (err) {
      setError(toFailure(err).message);
      setRound((n) => n + 1);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="admin app-update claude-token" aria-labelledby="claude-token-title" data-testid="claude-token" data-live-private="Bot の AI のトークン">
      <h3 id="claude-token-title">Bot の AI（Claude）</h3>
      <p className="hint">
        Bot・タスク候補の抽出・議事録の要約が使う Claude の長期トークンを入れ替えます。貼り付けたトークンはサーバーの道具の鍵で暗号化して渡し、試しの問い合わせで確認できなければ前の設定に戻します。結果は Discord の #システム課only にも送信されます。
      </p>
      {loader.error && <LoadStatus loader={loader} what="Bot の AI の設定" compact />}
      {sent && (
        <p className="status ok" role="status" data-testid="claude-token-sent">
          {sent}
        </p>
      )}
      {withdrawnElsewhere && (
        <p className="status ok" role="status" data-testid="claude-token-withdrawn">
          この依頼は取り消されました。Bot の設定は変わっていません。
        </p>
      )}
      {error && (
        <p className="status error" role="alert" data-testid="claude-token-error">
          {error}
        </p>
      )}
      <Progress status={status} pending={pending} readAt={data.readAt} following={waitingForHost} />
      {pending && data.canCancel && (
        <div className="app-update-action">
          <button type="button" className="secondary" onClick={() => void cancel(pending.id)} disabled={busy} data-testid="claude-token-cancel">
            依頼を取り消す
          </button>
        </div>
      )}

      <h4 className="app-update-heading">今の状態</h4>
      <Facts
        items={[
          [
            '受け付け',
            <span data-testid="claude-token-accepting">{host.accepting ? '受け付けています' : `受け付けていません（${host.reason || '理由は書かれていません'}）`}</span>,
          ],
          ['今のトークン', <span data-testid="claude-token-current">{host.current ? claudeTokenPrintText(host.current) : '設定されていません'}</span>],
          ['サーバーの道具の確認', <span data-testid="claude-token-checked-at">{fmtDate(host.checkedAt)}</span>],
        ]}
      />
      {data.stale && (
        <p className="status warning" data-testid="claude-token-stale">
          サーバーの道具の確認が {CLAUDE_TOKEN_LIMITS.staleHours} 時間より前です。道具が停止している可能性があります。
        </p>
      )}

      <h4 className="app-update-heading">新しいトークンに入れ替える</h4>
      {!inFlight && step.at === 'idle' && (
        <div className="app-update-action">
          {data.canRequest ? (
            <button type="button" onClick={() => (setStep({ at: 'token', error: null }), setError(null), setSent(null))} disabled={busy} data-testid="claude-token-start">
              トークンを入れ替える
            </button>
          ) : (
            data.blocked && (
              <p className="status info" data-testid="claude-token-blocked">
                今は入れ替えられません：{data.blocked}
              </p>
            )
          )}
        </div>
      )}
      {step.at === 'token' && (
        <div className="app-update-confirm" role="group" aria-labelledby="claude-token-step1" data-testid="claude-token-step1">
          <h4 id="claude-token-step1">1. 新しいトークンを貼り付ける</h4>
          <div className="app-update-form">
            <label>
              新しい長期トークン
              <input
                type="password"
                name="claude-long-lived-token"
                autoComplete="off"
                spellCheck={false}
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={onTokenKey}
                aria-invalid={step.error ? true : undefined}
                aria-describedby={step.error ? 'claude-token-shape-error' : 'claude-token-how'}
                autoFocus
                data-testid="claude-token-input"
                {...NOT_A_PASSWORD}
              />
            </label>
            {step.error && (
              <span className="field-error" id="claude-token-shape-error" role="alert">
                {step.error}
              </span>
            )}
            <div className="app-update-form-actions">
              <button type="button" onClick={next} disabled={draft.trim().length === 0} data-testid="claude-token-next">
                次へ
              </button>
              <button type="button" className="secondary" onClick={close}>
                キャンセル
              </button>
            </div>
          </div>
          <HowTo />
        </div>
      )}
      {step.at === 'confirm' && (
        <div className="app-update-confirm" role="group" aria-labelledby="claude-token-step2" data-testid="claude-token-confirm">
          <h4 id="claude-token-step2">2. 入れ替えの確認</h4>
          <ul>
            <li data-testid="claude-token-length">{step.token.length} 文字のトークンに入れ替えます（トークンはこの画面に表示しません）。</li>
            <li>Bot・タスク候補の抽出・議事録の要約は、次の呼び出しから新しいトークンを使います（再起動はしません）。</li>
            <li>試しの問い合わせで確認できなければ、サーバーの道具が前の設定に戻します。</li>
          </ul>
          <form onSubmit={submit} className="app-update-form">
            <label>
              ログインのパスワード
              <input
                type="password"
                autoComplete="current-password"
                value={step.password}
                onChange={(e) => setStep({ ...step, password: e.target.value })}
                aria-invalid={step.error ? true : undefined}
                aria-describedby={step.error ? 'claude-token-password-error' : undefined}
                required
                autoFocus
                data-testid="claude-token-password"
              />
            </label>
            {step.error && (
              <span className="field-error" id="claude-token-password-error" role="alert">
                {step.error}
              </span>
            )}
            <div className="app-update-form-actions">
              <button type="submit" disabled={busy || step.password.length === 0} data-testid="claude-token-submit">
                {busy ? '送信中…' : '入れ替える'}
              </button>
              <button type="button" className="secondary" disabled={busy} onClick={() => (setStep({ at: 'token', error: null }), setDraft(''))}>
                戻る
              </button>
              <button type="button" className="secondary" disabled={busy} onClick={close}>
                キャンセル
              </button>
            </div>
          </form>
        </div>
      )}

      {status && !isActiveClaudeTokenPhase(status.phase) && <LastResult status={status} />}
      {data.status.state === 'unreadable' && (
        <p className="status error" data-testid="claude-token-status-unreadable">
          状態（status.json）を読めません（{data.status.reason}）。
        </p>
      )}

      <div className="app-update-meta">
        <span>{fmtDate(data.readAt)} 時点</span>
        <button type="button" className="secondary" onClick={reload} disabled={loader.loading || busy}>
          再読み込み
        </button>
      </div>
    </section>
  );
}

/** How to get a token (no account names or addresses here). */
function HowTo() {
  return (
    <details className="claude-token-how" id="claude-token-how" data-testid="claude-token-how">
      <summary>トークンの取得方法</summary>
      <ol>
        <li>委員会の共用アカウントで Claude にログインできる PC で、ターミナルを開いて <code>claude setup-token</code> を実行します。</li>
        <li>開いたブラウザで、委員会の共用アカウントのまま許可します。</li>
        <li>
          ターミナルに表示された <code>sk-ant-oat</code> で始まる長い文字列をコピーして、上の欄に貼り付けます。
        </li>
        <li>コピーしたトークンは、チャット・メモ・ファイルなどに残さないでください。入れ替えのあとは、この画面にも表示されません。</li>
      </ol>
    </details>
  );
}

/** A request waiting for the host, or a run going on. */
function Progress({ status, pending, readAt, following }: { status: ClaudeTokenStatus | null; pending: ClaudeTokenRequestView | null; readAt: string; following: boolean }) {
  if (status && isActiveClaudeTokenPhase(status.phase)) {
    return (
      <div className="app-update-progress" role="status" data-testid="claude-token-progress">
        <div className="app-update-progress-head">
          <PhaseChip phase={status.phase} />
          <span className="hint">5 秒ごとに再読み込みしています</span>
        </div>
        {status.message && <p className="app-update-message">{status.message}</p>}
        <p className="hint">
          依頼：{status.requestedBy.name || '不明'}・始まり：{fmtDate(status.startedAt)}
          {status.token ? `・トークン：${claudeTokenPrintText(status.token)}` : ''}
        </p>
      </div>
    );
  }
  if (pending) {
    const left = Date.parse(readAt) - Date.parse(pending.requestedAt) > CLAUDE_TOKEN_LIMITS.pendingTooLongMs;
    return (
      <div className="app-update-progress" role="status" data-testid="claude-token-progress">
        <p>
          {fmtDate(pending.requestedAt)} に {pending.requestedBy.name || '不明'} さんが入れ替えを依頼しました（{claudeTokenPrintText(pending.token)}）。サーバーの道具が受け付けるのを待っています。
        </p>
        {left && <p className="status warning">15 分以上受け付けられていません。サーバーの道具が動いているか確認してください（30 分たつと、この依頼は断られます）。</p>}
      </div>
    );
  }
  if (following) {
    return (
      <div className="app-update-progress" role="status" data-testid="claude-token-progress">
        <p>サーバーの道具が依頼を受け付けるのを待っています。</p>
      </div>
    );
  }
  return null;
}

/** The last run that ended. */
function LastResult({ status }: { status: ClaudeTokenStatus }) {
  return (
    <div data-testid="claude-token-last">
      <h4 className="app-update-heading">最後の結果</h4>
      <div className="app-update-progress-head">
        <PhaseChip phase={status.phase} />
      </div>
      {status.message && <p className="app-update-message">{status.message}</p>}
      <Facts
        items={[
          ['依頼した人', status.requestedBy.name || '不明'],
          ['終わった時刻', fmtDate(status.finishedAt ?? status.updatedAt)],
          ['トークン', status.token ? claudeTokenPrintText(status.token) : '—'],
          ['答えたモデル', status.model ?? ''],
        ]}
      />
    </div>
  );
}
