import { useCallback, useEffect, useId, useState, type FormEvent } from 'react';
import {
  AVAILABILITY_DETAIL_LABELS,
  AVAILABILITY_STATE_LABELS,
  type AvailabilityAudience,
  type AvailabilityDetail,
  type AvailabilityMeResponse,
  type AvailabilityPhoneIssued,
  type AvailabilitySource,
} from '../../../shared/availability';
import { dateLabel } from '../../../shared/calendar';
import { api, fmtDate, toFailure } from '../../api';
import { useLoader } from '../../useLoader';
import { LoadStatus } from '../LoadStatus';
import { PhoneKey, PhoneState, ShortcutSteps } from './PhoneConnection';
import { forgetAvailability } from './useAvailability';
import './availability.css';

// 設定 › スケジュールの共有 (2026-11-20; named 空き具合の共有 until 2026-12-11): the signed-in member connects their own Google calendar, chooses who may see the
// busy periods and how coarse, or stops. Connecting is three steps: share the calendar with the committee's account
// in Google, type the calendar's ID here and get a time, put an event at that time in Google and press 確かめる.
// A server without the feature answers enabled: false: the part leaves the list.
// Where the server takes iPhones too (2026-12-28), the member first chooses which calendar to connect; an iPhone sends
// its busy periods itself, with a key made here (PhoneConnection.tsx).

const ME = '/api/availability/me';
const DEFAULT_DEPARTMENT = '役員会';

export function AvailabilityPanel({ onAvailable }: { onAvailable?: (available: boolean) => void }) {
  // A server from before this feature answers 404: the same as one where it is off.
  const load = useCallback(async (signal: AbortSignal) => {
    try {
      return await api<AvailabilityMeResponse>('GET', ME, undefined, signal);
    } catch (error) {
      if (toFailure(error).status === 404) return null;
      throw error;
    }
  }, []);
  const loader = useLoader(load);
  const [latest, setLatest] = useState<AvailabilityMeResponse | null>(null);
  const data = latest ?? loader.data;
  const [notice, setNotice] = useState<string | null>(null);
  // The iPhone's key just made: kept here because the step that made it is replaced by the connected one.
  const [phoneKey, setPhoneKey] = useState<string | null>(null);
  const absent = !loader.loading && !loader.error && (!data || !data.enabled);
  useEffect(() => {
    if (!loader.loading) onAvailable?.(!absent);
  }, [loader.loading, absent, onAvailable]);
  if (absent) return null;

  // The done message is kept here: the step that sent it is often replaced by the next one.
  const changed = (next: AvailabilityMeResponse, done: string | null) => {
    if (next.connection?.source !== 'iphone') setPhoneKey(null);
    setLatest(next);
    setNotice(done);
    forgetAvailability();
  };
  const issued = (answer: AvailabilityPhoneIssued, done: string) => {
    setPhoneKey(answer.key);
    changed(answer.me, done);
  };

  return (
    <section className="admin avail-settings" aria-labelledby="avail-title" data-testid="availability-settings">
      <h3 id="avail-title">スケジュールの共有</h3>
      <p className="hint">
        自分の{data?.iphone ? 'カレンダー（Google か iPhone）' : ' Google カレンダー'}の「予定あり」の時間だけを、タスクの担当を選ぶ欄とカレンダーに表示します。予定の題名・場所・メモはアプリに入りません。
      </p>
      <LoadStatus loader={loader} what="空き具合の設定" compact />
      {notice && (
        <p className="status ok" role="status" data-testid="availability-notice">
          {notice}
        </p>
      )}
      {data && data.enabled && (data.connection ? <Connected key={data.connection.updatedAt} me={data} phoneKey={phoneKey} onChanged={changed} onIssued={issued} /> : data.challenge ? <Checking me={data} onChanged={changed} /> : <Start me={data} onChanged={changed} onIssued={issued} />)}
    </section>
  );
}

type Changed = (next: AvailabilityMeResponse, done: string | null) => void;
type Issued = (answer: AvailabilityPhoneIssued, done: string) => void;

function useAction(onChanged: Changed) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, body: unknown, done: string | null) => send(async () => onChanged(await api<AvailabilityMeResponse>(method, path, body), done));
  async function send(request: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await request();
    } catch (failure) {
      setError(toFailure(failure).message);
    } finally {
      setBusy(false);
    }
  }
  // The error stays by the button that failed, and what was typed stays in the fields.
  const status = error && (
    <p className="status error" role="alert" data-testid="availability-message">
      {error}
    </p>
  );
  return { busy, run, send, status };
}

function ShareStep({ account }: { account: string }) {
  const [copied, setCopied] = useState<'ok' | 'failed' | null>(null);
  const copy = () => {
    if (!navigator.clipboard) return setCopied('failed');
    navigator.clipboard.writeText(account).then(
      () => setCopied('ok'),
      () => setCopied('failed'),
    );
  };
  return (
    <ol className="avail-steps">
      <li>
        パソコンのブラウザで Google カレンダーを開き、左の「マイカレンダー」で使うカレンダーの「︙」→「設定と共有」を開きます。
      </li>
      <li>
        「特定のユーザーまたはグループと共有する」の「ユーザーやグループを追加」に、委員会のアカウントのアドレスを入力します。
        <div className="avail-account">
          <code data-testid="availability-account">{account}</code>
          <button type="button" className="secondary" onClick={copy}>
            {copied === 'ok' ? 'コピーしました' : 'アドレスをコピー'}
          </button>
        </div>
        {copied === 'failed' && <p className="hint">コピーできませんでした。アドレスを選んで、手でコピーしてください。</p>}
      </li>
      <li>
        権限は<strong>「予定の表示（時間枠のみ、詳細は非表示）」</strong>を選んで送信します。ほかの権限にはしないでください。
      </li>
      <li>同じ設定画面の「カレンダーの統合」にある「カレンダー ID」を、下の欄に入力します（ふだんのカレンダーなら Gmail のアドレスと同じです）。</li>
    </ol>
  );
}

function AudienceFields({ me, audience, onAudience, detail, onDetail }: { me: AvailabilityMeResponse; audience: AvailabilityAudience; onAudience: (a: AvailabilityAudience) => void; detail: AvailabilityDetail; onDetail: (d: AvailabilityDetail) => void }) {
  const id = useId();
  const toggle = (list: string[], value: string, on: boolean) => (on ? [...new Set([...list, value])] : list.filter((v) => v !== value));
  const chosenPeople = audience.people.length;
  return (
    <>
      <fieldset className="avail-fieldset">
        <legend>見せる相手（自分はいつでも見られます）</legend>
        <label className="status-option">
          <input type="checkbox" checked={audience.everyone} onChange={(e) => onAudience({ ...audience, everyone: e.target.checked })} data-testid="availability-everyone" />
          委員全員
        </label>
        {!audience.everyone && (
          <>
            <p className="hint" id={`${id}-dept-hint`}>
              選んだ部局の委員が閲覧できます。
            </p>
            <div className="avail-options" role="group" aria-describedby={`${id}-dept-hint`}>
              {me.choices.departments.map((d) => (
                <label key={d} className="status-option">
                  <input type="checkbox" checked={audience.departments.includes(d)} onChange={(e) => onAudience({ ...audience, departments: toggle(audience.departments, d, e.target.checked) })} />
                  {d}
                </label>
              ))}
            </div>
            <details className="avail-people">
              <summary>人を選ぶ（{chosenPeople} 人を選択中）</summary>
              <div className="avail-options">
                {me.choices.people.map((p) => (
                  <label key={p.id} className="status-option">
                    <input type="checkbox" checked={audience.people.includes(p.id)} onChange={(e) => onAudience({ ...audience, people: toggle(audience.people, p.id, e.target.checked) })} />
                    {p.displayName}
                  </label>
                ))}
              </div>
            </details>
            {!audience.everyone && audience.departments.length === 0 && audience.people.length === 0 && <p className="status warning">相手を選んでいません。このままでは自分だけが閲覧できます。</p>}
          </>
        )}
      </fieldset>
      <fieldset className="avail-fieldset">
        <legend>見せ方</legend>
        {(['parts', 'blocks'] as const).map((d) => (
          <label key={d} className="avail-radio">
            <input type="radio" name={`${id}-detail`} checked={detail === d} onChange={() => onDetail(d)} />
            {AVAILABILITY_DETAIL_LABELS[d]}
          </label>
        ))}
      </fieldset>
    </>
  );
}

function Start({ me, onChanged, onIssued }: { me: AvailabilityMeResponse; onChanged: Changed; onIssued: Issued }) {
  const id = useId();
  const [source, setSource] = useState<AvailabilitySource>('google');
  const [calendarId, setCalendarId] = useState('');
  const [audience, setAudience] = useState<AvailabilityAudience>(() => ({ everyone: false, departments: me.choices.departments.includes(DEFAULT_DEPARTMENT) ? [DEFAULT_DEPARTMENT] : [], people: [] }));
  const [detail, setDetail] = useState<AvailabilityDetail>('parts');
  const { busy, run, send, status } = useAction(onChanged);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (source === 'iphone') void send(async () => onIssued(await api<AvailabilityPhoneIssued>('POST', `${ME}/iphone`, { audience, detail }), '送信用の鍵を作成しました。続けて iPhone でショートカットを作成してください。'));
    else void run('POST', `${ME}/challenge`, { calendarId, audience, detail }, null);
  };
  const choice = me.iphone && (
    <fieldset className="avail-fieldset">
      <legend>つなぐカレンダー</legend>
      {(
        [
          ['google', 'Google カレンダー'],
          ['iphone', 'iPhone のカレンダー（iCloud など。1 日 1 回ほど iPhone から送ります）'],
        ] as const
      ).map(([value, label]) => (
        <label key={value} className="avail-radio">
          <input type="radio" name={`${id}-source`} checked={source === value} onChange={() => setSource(value)} data-testid={`availability-source-${value}`} />
          {label}
        </label>
      ))}
    </fieldset>
  );
  if (source === 'iphone') {
    return (
      <form className="avail-form" onSubmit={submit} aria-label="iPhone のカレンダーをつなぐ">
        {choice}
        <AudienceFields me={me} audience={audience} onAudience={setAudience} detail={detail} onDetail={setDetail} />
        {status}
        <div className="actions">
          <button type="submit" disabled={busy} data-testid="availability-iphone-start">
            {busy ? '作成中…' : '次へ（送信用の鍵を作成）'}
          </button>
        </div>
        <p className="hint">次の画面で、iPhone の「ショートカット」アプリでの手順を表示します。iPhone でこの画面を開くと、鍵をそのまま貼り付けられます。</p>
      </form>
    );
  }
  return (
    <form className="avail-form" onSubmit={submit} aria-label="Google カレンダーをつなぐ">
      {choice}
      <h4>1. Google カレンダーで委員会のアカウントに共有する</h4>
      <ShareStep account={me.serviceAccount ?? ''} />
      <h4>2. カレンダー ID と見せる相手を選ぶ</h4>
      <label htmlFor={`${id}-cal`}>カレンダー ID</label>
      <input id={`${id}-cal`} type="email" inputMode="email" autoComplete="email" value={calendarId} required onChange={(e) => setCalendarId(e.target.value)} aria-describedby={`${id}-cal-hint`} data-testid="availability-calendar-id" />
      <p className="hint" id={`${id}-cal-hint`}>
        例：○○@gmail.com。このアドレスは自分にだけ表示され、ほかの委員には見えません。
      </p>
      <AudienceFields me={me} audience={audience} onAudience={setAudience} detail={detail} onDetail={setDetail} />
      {status}
      <div className="actions">
        <button type="submit" disabled={busy || !calendarId.trim()} data-testid="availability-challenge">
          {busy ? 'Google に確認中…' : '次へ（確認に使う時間を表示）'}
        </button>
      </div>
      <p className="hint">次の画面で出る時間に Google カレンダーで予定を 1 つ作成すると、自分のカレンダーだと確認できます。</p>
    </form>
  );
}

function Checking({ me, onChanged }: { me: AvailabilityMeResponse; onChanged: Changed }) {
  const ch = me.challenge!;
  const { busy, run, status } = useAction(onChanged);
  return (
    <div className="avail-form" data-testid="availability-checking">
      <h4>3. この時間に予定を 1 つ作成してください</h4>
      <p className="avail-slot" data-testid="availability-slot">
        {dateLabel(ch.date)} {ch.start}〜{ch.end}
      </p>
      <p className="hint">
        Google カレンダー（{ch.calendarId}）のこの時間に、題名は自由で予定を作成し、「予定あり」のまま保存してください。確認が済んだら、その予定は削除して構いません。
      </p>
      {status}
      <div className="actions">
        <button type="button" disabled={busy} onClick={() => void run('POST', `${ME}/verify`, {}, 'つなぎました。担当を選ぶ欄とカレンダーに出ます。')} data-testid="availability-verify">
          {busy ? '確認中…' : '確認'}
        </button>
        <button type="button" className="secondary" disabled={busy} onClick={() => void run('DELETE', `${ME}/challenge`, undefined, null)}>
          最初からやり直す
        </button>
      </div>
      <p className="hint">始めた日時：{fmtDate(ch.createdAt)}（7 日たつと、やり直しになります）</p>
    </div>
  );
}

function Connected({ me, phoneKey, onChanged, onIssued }: { me: AvailabilityMeResponse; phoneKey: string | null; onChanged: Changed; onIssued: Issued }) {
  const c = me.connection!;
  const iphone = c.source === 'iphone';
  const [audience, setAudience] = useState(c.audience);
  const [detail, setDetail] = useState(c.detail);
  const [confirming, setConfirming] = useState(false);
  const { busy, run, status } = useAction(onChanged);
  const reread = useAction(onChanged);
  const rekey = useAction(onChanged);
  const dirty = JSON.stringify(audience) !== JSON.stringify(c.audience) || detail !== c.detail;
  const stateText = c.state === 'ok' ? `${c.fetchedAt ? fmtDate(c.fetchedAt) : ''} に Google から読みました。` : AVAILABILITY_STATE_LABELS[c.state];
  const googleState = (
    <>
      <p className={`status ${c.state === 'ok' ? 'ok' : c.state === 'pending' || c.state === 'stale' ? 'info' : 'warning'}`} data-testid="availability-state">
        つないでいるカレンダー：{c.calendarId}。{stateText}
        {c.state === 'not_shared' && ` 委員会のアカウント（${me.serviceAccount}）への共有を、Google カレンダーで確認してください。`}
      </p>
      <p className="hint">
        {me.horizonDays} 日先までを、{me.refreshMinutes} 分ごとに読み込みます。終日の予定は、Google で「予定あり」にしたものだけが入ります。
      </p>
    </>
  );
  const phoneState = iphone && (
    <>
      <PhoneState me={me} />
      <div className="actions">
        <button type="button" className="secondary" disabled={reread.busy} onClick={() => void reread.run('GET', ME, undefined, null)} data-testid="availability-reload">
          {reread.busy ? '読み込み中…' : '再読み込み'}
        </button>
      </div>
      {reread.status}
      {phoneKey && <PhoneKey value={phoneKey} />}
      <ShortcutSteps me={me} open={phoneKey !== null || c.state === 'pending'} />
      {!phoneKey && (
        <div className="actions">
          <button type="button" className="secondary" disabled={rekey.busy} onClick={() => void rekey.send(async () => onIssued(await api<AvailabilityPhoneIssued>('POST', `${ME}/iphone/key`, {}), '新しい鍵を作成しました。ショートカットの Authorization の値を、新しい鍵に替えてください。'))} data-testid="availability-rekey">
            {rekey.busy ? '作成中…' : '送信用の鍵を作り直す'}
          </button>
          <span className="hint">鍵を忘れたとき・ほかの人に見られたとき。前の鍵は使えなくなります。</span>
        </div>
      )}
      {rekey.status}
    </>
  );
  return (
    <div className="avail-form" data-testid="availability-connected">
      {iphone ? phoneState : googleState}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void run('PUT', ME, { audience, detail }, '保存しました。');
        }}
        aria-label="見せる相手と見せ方"
      >
        <AudienceFields me={me} audience={audience} onAudience={setAudience} detail={detail} onDetail={setDetail} />
        {status}
        <div className="actions">
          <button type="submit" disabled={busy || !dirty} data-testid="availability-save">
            保存
          </button>
          <span className="hint">つないだ日時：{fmtDate(c.connectedAt)}</span>
        </div>
      </form>
      <h4>共有の停止</h4>
      {confirming ? (
        <div className="actions">
          <p className="hint">{iphone ? 'アプリから空き具合が消え、受け取った時刻も削除します。iPhone のオートメーションも停止してください。もう一度つなぐときは、新しい鍵が要ります。' : 'アプリから空き具合が消えます。もう一度つなぐときは、確認の手順からやり直しです。Google カレンダーの共有も解除してください。'}</p>
          <button type="button" className="danger" disabled={busy} onClick={() => void run('DELETE', ME, undefined, iphone ? '共有を停止しました。iPhone のオートメーションも停止してください。' : '共有を停止しました。Google カレンダーの共有も解除してください。')} data-testid="availability-disconnect">
            スケジュールの共有を停止
          </button>
          <button type="button" className="secondary" disabled={busy} onClick={() => setConfirming(false)}>
            続ける
          </button>
        </div>
      ) : (
        <button type="button" className="secondary" onClick={() => setConfirming(true)}>
          スケジュールの共有を停止…
        </button>
      )}
    </div>
  );
}
