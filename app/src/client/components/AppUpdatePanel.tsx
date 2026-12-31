import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from 'react';
import {
  APP_UPDATE_CI_LABELS,
  APP_UPDATE_LIMITS,
  APP_UPDATE_PHASE_LABELS,
  APP_UPDATE_REAUTH_REQUIRED,
  APP_UPDATE_REPOSITORY_URL,
  isActiveAppUpdatePhase,
  shortCommit,
  type AppUpdateAvailable,
  type AppUpdateCancelBody,
  type AppUpdateChange,
  type AppUpdateRequestBody,
  type AppUpdateRequestFile,
  type AppUpdateResponse,
  type AppUpdateStatus,
  type AppUpdateVersion,
} from '../../shared/app-update';
import { api, fmtDate, toFailure, type ApiFailure } from '../api';
import { useLoader } from '../useLoader';
import { Facts } from './books/common';
import { LoadStatus } from './LoadStatus';
import './app-update.css';

// 設定 › システムの更新 (2026-12-11, ../../docs/app-update.md, master administrators only): the version running, main's
// head and the changes in between, as the host's updater last checked them, and a button that asks the host to update
// to main's head (the password typed again first). The app only writes the request; the host builds and swaps, and
// the app itself stops for some tens of seconds meanwhile: while a request waits or a run goes on, the screen asks
// again every 10 seconds and says so when the server cannot be reached. A server without the route or a person
// without the grant (404) takes the part off the list. 今すぐ確かめる (2026-12-11, contract §13) asks the host to check
// main again now rather than at its next hourly check (no password: nothing of the app changes); the screen then asks
// again every 10 seconds until the time of the check changes, for 3 minutes at most. A request the host has not taken
// yet can be withdrawn (依頼を取り消す, contract §14) when the server says so (canCancel: the host's tool takes requests
// by one rename); with a tool from before it the button is not shown, and only a request left waiting long says why.

const URL_UPDATE = '/api/app-update';
const URL_CANCEL = '/api/app-update/cancel';

/** Said on a screen whose request was withdrawn on another one. */
const WITHDRAWN_ELSEWHERE = 'この依頼は取り消されました。本番の版は変わっていません。';

/** A request still waiting after this long is said to be left (the host's tool takes one within seconds). */
const PENDING_TOO_LONG_MS = 15 * 60_000;

/** When this page was loaded: a run that ended after it left this page on the version from before. */
const PAGE_LOADED_AT = Date.now();

/** The server could not be reached, or its proxy answered for it (the app is being swapped). */
const unreachable = (f: ApiFailure) => f.status === 0 || f.status === 502 || f.status === 503 || f.status === 504;

const versionText = (v: AppUpdateVersion) => (v.tag ? `${v.tag}（${shortCommit(v.commit)}）` : shortCommit(v.commit));

/** How long the app stops while it is swapped (the host's deploy: stop, check, start, healthy). */
const OUTAGE = '数十秒〜2 分ほど';

function PhaseChip({ phase }: { phase: AppUpdateStatus['phase'] }) {
  const tone = phase === 'done' ? 'ok' : phase === 'failed' ? 'alert' : phase === 'refused' ? 'warn' : 'active';
  return <span className={`chip app-update-chip ${tone}`}>{APP_UPDATE_PHASE_LABELS[phase]}</span>;
}

function ChangeLink({ change }: { change: AppUpdateChange }) {
  const href = change.pr !== null ? `${APP_UPDATE_REPOSITORY_URL}/pull/${change.pr}` : `${APP_UPDATE_REPOSITORY_URL}/commit/${change.commit}`;
  return (
    <a href={href} target="_blank" rel="noopener noreferrer">
      {change.pr !== null ? `#${change.pr}` : shortCommit(change.commit)}
    </a>
  );
}

export function AppUpdatePanel({ onAvailable }: { onAvailable?: (available: boolean) => void }) {
  const [round, setRound] = useState(0);
  const load = useCallback(
    async (signal: AbortSignal) => {
      void round;
      try {
        return await api<AppUpdateResponse>('GET', URL_UPDATE, undefined, signal);
      } catch (error) {
        const status = toFailure(error).status;
        if (status === 404 || status === 403) return null;
        throw error;
      }
    },
    [round],
  );
  const loader = useLoader(load);
  // The answer of the request, shown until the next reading replaces it.
  const [saved, setSaved] = useState<{ value: AppUpdateResponse; over: AppUpdateResponse | null } | null>(null);
  const data = saved && saved.over === loader.data ? saved.value : loader.data;
  const absent = !loader.loading && !loader.error && !data;
  useEffect(() => {
    if (!loader.loading) onAvailable?.(!absent);
  }, [loader.loading, absent, onAvailable]);

  const [confirming, setConfirming] = useState(false);
  const [password, setPassword] = useState('');
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState<string | null>(null);
  const [cancelled, setCancelled] = useState<string | null>(null);
  // The request this screen wrote, followed until the host says how it ended (the host may take request.json a moment
  // before it writes its state). Given up after a while: the server's own reason then says what is going on.
  const [following, setFollowing] = useState<{ id: string; since: number; requestedAt: string } | null>(null);
  // 今すぐ確かめる: followed until available.json's time of check changes from the one shown when it was pressed, or
  // given up after refreshFollowMs. Whether it ended is read from the list itself (not kept), so nothing is set from
  // an effect but the give-up of its timer.
  const [checking, setChecking] = useState<{ since: number; before: string } | null>(null);
  const [checkGaveUp, setCheckGaveUp] = useState(false);
  const [checkError, setCheckError] = useState<string | null>(null);

  const status = data?.installed && data.status.state === 'ok' ? data.status.value : null;
  const pending = data?.installed && data.request.state === 'ok' ? data.request.value : null;
  const pendingTooLong = !!data && pending !== null && Date.parse(data.readAt) - Date.parse(pending.requestedAt) > PENDING_TOO_LONG_MS;
  const running = status !== null && isActiveAppUpdatePhase(status.phase);
  // The host's state is about this request: its id, or a refusal of a request whose id it could not read, written after it.
  const followed =
    following !== null &&
    status !== null &&
    !running &&
    (status.requestId === following.id || (status.requestId === null && Date.parse(status.updatedAt) >= Date.parse(following.requestedAt) - 1000));
  // The request followed here was withdrawn on another screen (another device or tab): no longer waited for.
  const withdrawnElsewhere = following !== null && !!data?.installed && data.withdrawnId === following.id && pending === null && !running;
  const waitingForHost = following !== null && !followed && !withdrawnElsewhere;
  const inFlight = !!data?.installed && (pending !== null || running || waitingForHost);
  const ended = status?.phase === 'done' ? Date.parse(status.finishedAt ?? status.updatedAt) : NaN;
  const pageIsOld = ended > PAGE_LOADED_AT;

  // Followed until the host says how it ended, or for 15 minutes at most.
  useEffect(() => {
    if (!following) return;
    const left = followed || withdrawnElsewhere ? 0 : following.since + 15 * 60_000 - Date.now();
    const timer = window.setTimeout(() => {
      setFollowing(null);
      if (withdrawnElsewhere) {
        setSent(null);
        setCancelled(WITHDRAWN_ELSEWHERE);
      }
    }, Math.max(0, left));
    return () => window.clearTimeout(timer);
  }, [following, followed, withdrawnElsewhere]);
  // A check asked for ends when the host has written a new list (its time of check changed), or is given up.
  const checkedAt = data?.installed && data.available.state === 'ok' ? data.available.value.checkedAt : null;
  const checkDone = checking !== null && checkedAt !== null && checkedAt !== checking.before;
  const checkActive = checking !== null && !checkDone && !checkGaveUp;
  useEffect(() => {
    if (!checkActive || !checking) return;
    const timer = window.setTimeout(() => setCheckGaveUp(true), Math.max(0, checking.since + APP_UPDATE_LIMITS.refreshFollowMs - Date.now()));
    return () => window.clearTimeout(timer);
  }, [checkActive, checking]);
  // Asked again every 10 seconds while something goes on, whether the last answer came or not.
  useEffect(() => {
    if ((!inFlight && !checkActive) || loader.loading) return;
    const timer = window.setTimeout(() => setRound((n) => n + 1), APP_UPDATE_LIMITS.pollMs);
    return () => window.clearTimeout(timer);
  }, [inFlight, checkActive, loader.loading, round]);
  // Read once more when the minute after a check is over, so that 今すぐ確かめる can be pressed again without a reload.
  const checkOpensIn = data && checkedAt ? Date.parse(checkedAt) + APP_UPDATE_LIMITS.refreshGapMs - Date.parse(data.readAt) : 0;
  useEffect(() => {
    if (checkOpensIn <= 0 || inFlight || checkActive || loader.loading) return;
    const timer = window.setTimeout(() => setRound((n) => n + 1), checkOpensIn + 500);
    return () => window.clearTimeout(timer);
  }, [checkOpensIn, inFlight, checkActive, loader.loading, round]);
  const checkNote: { tone: 'ok' | 'warning' | 'error'; text: string } | null = checkError
    ? { tone: 'error', text: checkError }
    : checkDone && checkedAt
      ? { tone: 'ok', text: `確かめ直しました（${fmtDate(checkedAt)}）。` }
      : checking && checkGaveUp
        ? { tone: 'warning', text: 'サーバーの道具がまだ確かめ直していません。しばらくしてから再読み込みしてください。' }
        : null;

  if (absent) return null;

  const offline = inFlight && !!loader.error && unreachable(loader.error);

  const reload = () => {
    setError(null);
    setSent(null);
    setCancelled(null);
    setRound((n) => n + 1);
  };

  const askCheck = async () => {
    const before = data?.installed && data.available.state === 'ok' ? data.available.value.checkedAt : null;
    if (!before) return;
    setBusy(true);
    setCheckError(null);
    setChecking(null);
    setCheckGaveUp(false);
    try {
      const next = await api<AppUpdateResponse>('POST', '/api/app-update/refresh', {});
      setSaved({ value: next, over: loader.data });
      setChecking({ since: Date.now(), before });
    } catch (err) {
      setCheckError(toFailure(err).message);
      setRound((n) => n + 1);
    } finally {
      setBusy(false);
    }
  };

  const open = () => {
    setConfirming(true);
    setPassword('');
    setPasswordError(null);
    setError(null);
    setSent(null);
    setCancelled(null);
  };

  // The request shown as waiting is withdrawn; when the host took it first, the server says so and the screen reads again.
  const cancel = async (id: string) => {
    setCancelling(true);
    setError(null);
    setSent(null);
    setCancelled(null);
    try {
      const next = await api<AppUpdateResponse>('POST', URL_CANCEL, { id } satisfies AppUpdateCancelBody);
      setSaved({ value: next, over: loader.data });
      setFollowing(null);
      setCancelled('依頼を取り消しました。本番の版は変わっていません。');
    } catch (err) {
      setError(toFailure(err).message);
      setRound((n) => n + 1);
    } finally {
      setCancelling(false);
    }
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const available = data?.available.state === 'ok' ? data.available.value : null;
    if (!available) return;
    setBusy(true);
    setPasswordError(null);
    setError(null);
    try {
      try {
        await api('POST', '/api/auth/reauth', { password });
      } catch (err) {
        setPasswordError(toFailure(err).message);
        return;
      }
      setPassword('');
      const next = await api<AppUpdateResponse>('POST', '/api/app-update/request', { commit: available.main.commit } satisfies AppUpdateRequestBody);
      setSaved({ value: next, over: loader.data });
      setConfirming(false);
      if (next.request.state === 'ok') setFollowing({ id: next.request.value.id, since: Date.now(), requestedAt: next.request.value.requestedAt });
      setSent('更新を依頼しました。サーバーの道具が版を確かめてから入れ替えます。この画面は 10 秒ごとに進み具合を読み込みます。');
    } catch (err) {
      const f = toFailure(err);
      if (f.body?.error === APP_UPDATE_REAUTH_REQUIRED) setPasswordError(f.message);
      else {
        setError(f.message);
        setConfirming(false);
        setRound((n) => n + 1);
      }
    } finally {
      setBusy(false);
    }
  };

  const available = data?.installed && data.available.state === 'ok' ? data.available.value : null;
  // 今すぐ確かめる, right under 確かめた時刻 (only for a host that takes it).
  const checkBusy = checkActive || data?.refreshPending === true;
  const checkPart =
    available?.refreshRequests && data?.installed ? (
      <div className="app-update-check" data-testid="app-update-check">
        <button type="button" className="secondary" onClick={() => void askCheck()} disabled={!data.canRefresh || busy || checkBusy} data-testid="app-update-check-now">
          {checkBusy ? '確かめています…' : '今すぐ確かめる'}
        </button>
        <span className="hint">
          {checkBusy
            ? 'サーバーの道具が main を確かめ直しています。10 秒ごとに読み込み直しています。'
            : (data.refreshBlocked ?? '新しい版は 1 時間ごとに確かめています。マージした直後などは、ここから今すぐ確かめられます。')}
        </span>
        {checkNote && !checkActive && (
          <p className={`status ${checkNote.tone}`} role={checkNote.tone === 'error' ? 'alert' : 'status'} data-testid="app-update-check-note">
            {checkNote.text}
          </p>
        )}
      </div>
    ) : null;

  return (
    <section className="admin app-update" aria-labelledby="app-update-title" data-testid="app-update">
      <h3 id="app-update-title">システムの更新</h3>
      <p className="hint">
        統合アプリを、GitHub の main にある新しい版に更新します。押すと、サーバーの道具が版を確かめてから新しい版を作って入れ替えます（入れ替えの間、アプリは{OUTAGE}止まります）。委員に関わる変更は、更新のあとに Bot が書いて事務 › News に載せます。失敗したときは Discord の #システム課only にも送信されます。
      </p>
      {(!inFlight || !data) && <LoadStatus loader={loader} what="システムの更新" compact />}
      {inFlight && loader.error && !offline && (
        <p className="status error" role="alert">
          進み具合を読み込めませんでした：{loader.error.message}
        </p>
      )}
      {data && !data.installed && (
        <p className="status info" data-testid="app-update-absent">
          この機能はまだ置かれていません（サーバーに更新の道具が入っていません）。それまでは、今までどおり担当者が更新します。
        </p>
      )}
      {data?.installed && (
        <>
          {offline && (
            <p className="status warning" role="status" data-testid="app-update-offline">
              入れ替え中のため一時的に接続できません。10 秒ごとに読み込み直しています。
            </p>
          )}
          {sent && !withdrawnElsewhere && (
            <p className="status ok" role="status" data-testid="app-update-sent">
              {sent}
            </p>
          )}
          {(cancelled || withdrawnElsewhere) && (
            <p className="status ok" role="status" data-testid="app-update-cancelled">
              {cancelled ?? WITHDRAWN_ELSEWHERE}
            </p>
          )}
          {error && (
            <p className="status error" role="alert" data-testid="app-update-error">
              {error}
            </p>
          )}
          <Progress status={status} pending={pending} pendingTooLong={pendingTooLong} following={waitingForHost} />
          {pending && data.canCancel && (
            <div className="app-update-action">
              <button type="button" className="secondary" onClick={() => void cancel(pending.id)} disabled={cancelling || busy} data-testid="app-update-cancel">
                {cancelling ? '取り消し中…' : '依頼を取り消す'}
              </button>
            </div>
          )}
          {pending && !data.canCancel && pendingTooLong && data.cancelBlocked && (
            <p className="hint" data-testid="app-update-cancel-blocked">
              この依頼は画面から取り消せません：{data.cancelBlocked}
            </p>
          )}
          {pageIsOld && !inFlight && (
            <p className="status ok" role="status" data-testid="app-update-reload">
              更新が終わりました。開いているこの画面は前の版のままです。
              <button type="button" onClick={() => window.location.reload()}>
                画面を再読み込み
              </button>
            </p>
          )}

          <h4 className="app-update-heading">今の版と新しい版</h4>
          {data.available.state === 'missing' && <p className="hint">新しい版をまだ確かめていません（サーバーの道具が main を一度取ると表示されます）。</p>}
          {data.available.state === 'unreadable' && (
            <p className="status error" data-testid="app-update-unreadable">
              新しい版の一覧（available.json）を読めません（{data.available.reason}）。今は更新できません。
            </p>
          )}
          {available && <Versions available={available} stale={data.stale} check={checkPart} />}

          {data.status.state === 'unreadable' && (
            <p className="status error" data-testid="app-update-status-unreadable">
              更新の状態（status.json）を読めません（{data.status.reason}）。今は更新できません。
            </p>
          )}

          {!inFlight && !confirming && (
            <div className="app-update-action">
              {data.canRequest && available ? (
                <button type="button" onClick={open} disabled={busy || loader.loading} data-testid="app-update-start">
                  この版に更新
                </button>
              ) : (
                data.blocked && (
                  <p className="status info" data-testid="app-update-blocked">
                    今は更新できません：{data.blocked}
                  </p>
                )
              )}
            </div>
          )}
          {confirming && available && (
            <div className="app-update-confirm" role="group" aria-labelledby="app-update-confirm-title" data-testid="app-update-confirm">
              <h4 id="app-update-confirm-title">更新の確認</h4>
              <ul>
                <li>
                  main の {shortCommit(available.main.commit)} に更新します。入る変更は {available.changes.length} 件です。
                </li>
                <li>入れ替えの間、アプリが{OUTAGE}止まります。使っている人の画面は、その間読み込みに失敗します。</li>
                {(available.rentalChanged || available.swChanged) && <li className="app-update-confirm-warn">物品画面が変わります。貸出・返却の日は避けてください。</li>}
                {available.swChanged && <li>端末に古い画面が残ることがあります。更新のあと、使う人にアプリを開き直してもらってください。</li>}
                <li>失敗したときは、サーバーの道具が前の版に戻します。</li>
              </ul>
              <form onSubmit={submit} className="app-update-form">
                <label>
                  ログインのパスワード
                  <input
                    type="password"
                    autoComplete="current-password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    aria-invalid={passwordError ? true : undefined}
                    aria-describedby={passwordError ? 'app-update-password-error' : undefined}
                    required
                    autoFocus
                    data-testid="app-update-password"
                  />
                </label>
                {passwordError && (
                  <span className="field-error" id="app-update-password-error" role="alert">
                    {passwordError}
                  </span>
                )}
                <div className="app-update-form-actions">
                  <button type="submit" disabled={busy || password.length === 0} data-testid="app-update-confirm-submit">
                    {busy ? '確認中…' : '更新する'}
                  </button>
                  <button type="button" className="secondary" disabled={busy} onClick={() => (setConfirming(false), setPassword(''), setPasswordError(null))}>
                    キャンセル
                  </button>
                </div>
              </form>
            </div>
          )}

          {available && <Changes available={available} />}

          {status && !isActiveAppUpdatePhase(status.phase) && <LastResult status={status} />}

          <div className="app-update-meta">
            <span data-testid="app-update-read-at">{fmtDate(data.readAt)} 時点</span>
            <button type="button" className="secondary" onClick={reload} disabled={loader.loading || busy || cancelling}>
              再読み込み
            </button>
          </div>
        </>
      )}
    </section>
  );
}

/** A request waiting for the host, or a run going on. */
function Progress({ status, pending, pendingTooLong, following }: { status: AppUpdateStatus | null; pending: AppUpdateRequestFile | null; pendingTooLong: boolean; following: boolean }) {
  if (status && isActiveAppUpdatePhase(status.phase)) {
    return (
      <div className="app-update-progress" role="status" data-testid="app-update-progress">
        <div className="app-update-progress-head">
          <PhaseChip phase={status.phase} />
          <span className="hint">10 秒ごとに読み込み直しています</span>
        </div>
        {status.message && <p className="app-update-message">{status.message}</p>}
        {status.phase === 'deploying' && <p className="hint">入れ替えの間、アプリは{OUTAGE}止まります。</p>}
        <p className="hint">
          {versionText(status.from)} → {status.to ? versionText(status.to) : '—'}・依頼：{status.requestedBy.name || '不明'}・始まり：{fmtDate(status.startedAt)}・最後の更新：{fmtDate(status.updatedAt)}
        </p>
      </div>
    );
  }
  if (pending) {
    return (
      <div className="app-update-progress" role="status" data-testid="app-update-progress">
        <p>
          {fmtDate(pending.requestedAt)} に {pending.requestedBy.name || '不明'} さんが {shortCommit(pending.commit)} への更新を依頼しました。サーバーの道具が受け付けるのを待っています。
        </p>
        {pendingTooLong && <p className="status warning">15 分以上受け付けられていません。サーバーの更新の道具が動いているか確認してください。</p>}
      </div>
    );
  }
  if (following) {
    return (
      <div className="app-update-progress" role="status" data-testid="app-update-progress">
        <p>サーバーの道具が依頼を受け付けるのを待っています。</p>
      </div>
    );
  }
  return null;
}

function Versions({ available, stale, check }: { available: AppUpdateAvailable; stale: boolean; check: ReactNode }) {
  return (
    <>
      <Facts
        items={[
          ['今の版', <span data-testid="app-update-current">{versionText(available.current)}</span>],
          [
            'main の先頭',
            <span data-testid="app-update-main">
              {shortCommit(available.main.commit)}・{fmtDate(available.main.committedAt)}・CI：{APP_UPDATE_CI_LABELS[available.main.ci]}
            </span>,
          ],
          ['確かめた時刻', <span data-testid="app-update-checked-at">{fmtDate(available.checkedAt)}</span>],
        ]}
      />
      {check}
      {stale && (
        <p className="status warning" data-testid="app-update-stale">
          新しい版を確かめたのが {APP_UPDATE_LIMITS.staleHours} 時間より前です。サーバーの道具が止まっている可能性があります。
        </p>
      )}
      {(available.rentalChanged || available.swChanged) && (
        <p className="status warning app-update-rental" role="note" data-testid="app-update-rental">
          物品画面が変わります。貸出・返却の日は避けてください。
        </p>
      )}
      {available.swChanged && (
        <p className="hint" data-testid="app-update-sw">
          端末に古い画面が残ることがあります。更新のあと、使う人にアプリを開き直してもらってください。
        </p>
      )}
    </>
  );
}

function Changes({ available }: { available: AppUpdateAvailable }) {
  return (
    <>
      <h4 className="app-update-heading">入る変更（{available.changes.length} 件・新しい順）</h4>
      {available.changes.length === 0 ? (
        <p className="empty">今の版と main の先頭の間に、変更はありません。</p>
      ) : (
        <ul className="app-update-changes" data-testid="app-update-changes">
          {available.changes.map((c) => (
            <li key={c.commit}>
              <ChangeLink change={c} /> {c.title}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

/** The last run that ended: who asked, when it ended, from which version to which. */
function LastResult({ status }: { status: AppUpdateStatus }) {
  return (
    <div data-testid="app-update-last">
      <h4 className="app-update-heading">最後の結果</h4>
      <div className="app-update-progress-head">
        <PhaseChip phase={status.phase} />
      </div>
      {status.requestId === null && <p className="app-update-message">依頼を受け付けられませんでした（依頼のファイルの形が違いました）。</p>}
      {status.message && <p className="app-update-message">{status.message}</p>}
      <Facts
        items={[
          ['依頼した人', status.requestedBy.name || '不明'],
          ['終わった時刻', fmtDate(status.finishedAt ?? status.updatedAt)],
          ['版', `${versionText(status.from)} → ${status.to ? versionText(status.to) : '—'}`],
        ]}
      />
    </div>
  );
}
