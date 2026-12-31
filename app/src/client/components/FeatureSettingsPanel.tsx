import { useCallback, useEffect, useState } from 'react';
import {
  cleanSenderDomain,
  FEATURE_SETTINGS_ITEM_LABELS,
  LINE_FREE_MONTHLY_MESSAGES,
  monthlyLimitProblem,
  retentionDaysProblem,
  type AvailabilityCheckResult,
  type FeatureSettingsResponse,
  type FeatureSettingsSource,
  type LineGroupsSave,
  type LineMonthlyLimitSave,
  type MinutesRetentionPreview,
  type MinutesRetentionSave,
  type RestrictedSenderPreview,
  type RestrictedSenderSave,
} from '../../shared/feature-settings';
import { api, fmtDate, toFailure } from '../api';
import { useLoader } from '../useLoader';
import { ImpactNote } from './ImpactNote';
import { LoadStatus } from './LoadStatus';
import './feature-settings.css';

type Part = 'limit' | 'groups' | 'minutes' | 'senders' | 'check';
type History = FeatureSettingsResponse['history'][number];
type SaveBody = LineMonthlyLimitSave | LineGroupsSave | MinutesRetentionSave | RestrictedSenderSave;

const URL_SETTINGS = '/api/feature-settings';

const sourceText = (source: FeatureSettingsSource, at: string | null, by: string | null, file: string) =>
  source === 'saved' ? `この画面で変更（${at ? fmtDate(at) : '日時不明'}・${by ?? '不明'}）。設定ファイルの値は ${file}` : '設定ファイルの値（まだ変更していません）';

function historyText(h: History): string {
  const label = FEATURE_SETTINGS_ITEM_LABELS[h.item];
  if (h.item === 'restrictedSenderDomains') return `${label}：${h.after === null ? `削除 ${h.before ?? ''}` : `追加 ${h.after}`}`;
  const unit = h.item === 'lineMonthlyLimit' ? ' 通' : h.item === 'minutesAudioRetentionDays' ? ' 日' : '';
  const value = (v: string | null) => (v === 'allowed' ? '送信できる' : v === 'stopped' ? '停止' : `${v ?? '—'}${unit}`);
  return `${label}：${value(h.before)} → ${value(h.after)}${h.reset ? '（設定ファイルの値に戻す）' : ''}`;
}

/** The number typed in an <input type="number">, or null when it is not one. */
const typedNumber = (text: string): number | null => (/^\s*\d+\s*$/.test(text) ? Number(text) : null);

/**
 * 設定 › 機能の設定 (2026-12-11, ../../docs/feature-settings.md): the official LINE's monthly limit and group sending, the
 * days the meeting recordings are kept, the senders whose mail only the access administrators see, and a check of
 * スケジュールの共有's calendar connection — for the access administrators (the server answers 404 to the others and the
 * part leaves the list). The files give the first values. Each value is saved by itself and applies at once; a change
 * that deletes recordings, or hides or shows mail, says how much first, and a monthly limit past what LINE sends for
 * free says that it may cost. A conflict reloads.
 */
export function FeatureSettingsPanel({ onAvailable, demo = false }: { onAvailable?: (available: boolean) => void; demo?: boolean }) {
  const [refresh, setRefresh] = useState(0);
  const load = useCallback(
    async (signal: AbortSignal) => {
      void refresh;
      try {
        return await api<FeatureSettingsResponse>('GET', URL_SETTINGS, undefined, signal);
      } catch (error) {
        const status = toFailure(error).status;
        if (status === 404 || status === 403) return null;
        throw error;
      }
    },
    [refresh],
  );
  const loaded = useLoader(load);
  const [saved, setSaved] = useState<FeatureSettingsResponse | null>(null);
  const data = saved ?? loaded.data;
  const [busy, setBusy] = useState<Part | null>(null);
  const [errors, setErrors] = useState<Partial<Record<Part, string>>>({});
  const [done, setDone] = useState<Partial<Record<Part, string>>>({});

  const absent = !loaded.loading && !loaded.error && !data;
  useEffect(() => {
    if (!loaded.loading) onAvailable?.(!absent);
  }, [loaded.loading, absent, onAvailable]);
  if (absent) return null;

  /** Sends one value's save; on a conflict the screen reads the settings again and keeps what was typed. */
  async function save(part: Part, method: 'PUT' | 'POST', path: string, body: SaveBody, message: string): Promise<boolean> {
    setBusy(part);
    setErrors((e) => ({ ...e, [part]: undefined }));
    setDone({});
    try {
      setSaved(await api<FeatureSettingsResponse>(method, path, body));
      setDone({ [part]: message });
      return true;
    } catch (error) {
      const failure = toFailure(error);
      setErrors((e) => ({ ...e, [part]: failure.status === 409 ? `${failure.message}（入力した値は残っています）` : failure.message }));
      if (failure.status === 409) {
        setSaved(null);
        setRefresh((n) => n + 1);
      }
      return false;
    } finally {
      setBusy(null);
    }
  }

  const props = (part: Part) => ({ disabled: busy !== null || loaded.loading, busy: busy === part, error: errors[part], done: done[part], setError: (message: string | undefined) => setErrors((e) => ({ ...e, [part]: message })), save });

  return (
    <section className="admin feature-settings" aria-labelledby="feature-settings-title" data-testid="feature-settings">
      <h3 id="feature-settings-title">機能の設定</h3>
      <p className="hint">
        サーバーの設定ファイルで決めている機能の値を、この画面で変更します。保存するとすぐ反映されます（再起動は不要です）。
        {data && !data.canEdit && ' あなたは閲覧だけできます。'}
      </p>
      {/* The demo (2026-12-16): its own first values; of what is saved, only the days the recordings are kept apply (to the demo's minutes). */}
      {demo && (
        <p className="status info" data-testid="feature-settings-demo">
          デモの値です。議事録の録音を残す日数は、デモ（模擬）の議事録に効きます。ほかの値は記録されますが、ほかの機能（模擬の公式LINE など）には効きません。
        </p>
      )}
      <LoadStatus loader={loaded} what="機能の設定" compact />
      {data && (
        <>
          {data.unreadable && (
            <p className="status error" role="alert" data-testid="feature-settings-unreadable">
              保存した値を読み込めません（{data.unreadable}）。今はすべて設定ファイルの値で動いています。どれかの値を保存すると（同じ値をもう一度入力して保存してもかまいません）、この画面の値に切り替わります（読み込めないファイルは別名で残ります）。
            </p>
          )}
          {data.line && (
            <section className="feature-part" aria-labelledby="feature-line-title" data-testid="feature-line">
              <h4 id="feature-line-title">公式LINE の送信</h4>
              <LineLimitPart data={data} line={data.line} {...props('limit')} />
              <LineGroupsPart data={data} line={data.line} {...props('groups')} />
            </section>
          )}
          {data.minutes && <MinutesPart data={data} minutes={data.minutes} {...props('minutes')} />}
          <SendersPart data={data} {...props('senders')} />
          {data.availability && data.canEdit && <AvailabilityCheckPart serviceAccount={data.availability.serviceAccount} {...props('check')} />}
          <details className="feature-history" data-testid="feature-settings-history">
            <summary>最近の変更（{data.history.length} 件）</summary>
            {data.history.length ? (
              <ol>
                {data.history.map((h, i) => (
                  <li key={`${h.at}-${i}`}>
                    <strong>{historyText(h)}</strong>
                    <span className="hint">
                      {fmtDate(h.at)}・{h.actorName}
                    </span>
                  </li>
                ))}
              </ol>
            ) : (
              <p className="hint">この画面からの変更はまだありません。</p>
            )}
          </details>
        </>
      )}
    </section>
  );
}

interface PartProps {
  data: FeatureSettingsResponse;
  disabled: boolean;
  busy: boolean;
  error: string | undefined;
  done: string | undefined;
  setError: (message: string | undefined) => void;
  save: (part: Part, method: 'PUT' | 'POST', path: string, body: SaveBody, message: string) => Promise<boolean>;
}

function Result({ error, done }: { error: string | undefined; done: string | undefined }) {
  return (
    <>
      {error && (
        <p className="field-failed" role="alert">
          {error}
        </p>
      )}
      {done && (
        <p className="status ok" role="status">
          {done}
        </p>
      )}
    </>
  );
}

type LineView = NonNullable<FeatureSettingsResponse['line']>;

/** The messages the app may send in a month (what LINE bills by). */
function LineLimitPart({ data, line, disabled, busy, error, done, save }: PartProps & { line: LineView }) {
  const l = line.monthlyLimit;
  const [text, setText] = useState<string | null>(null);
  const value = text ?? String(l.value);
  const typed = typedNumber(value);
  const problem = text === null ? null : typed === null ? '上限は整数で入力してください。' : monthlyLimitProblem(typed);
  // The number typed, or the one in force while nothing is.
  const costs = problem === null && (typed ?? l.value) > LINE_FREE_MONTHLY_MESSAGES;
  // The same value is saved only to put an unreadable file right.
  const same = typed === l.value && !data.unreadable;
  const submit = async () => {
    if (typed === null || problem || same) return;
    if (await save('limit', 'PUT', '/api/feature-settings/line-monthly-limit', { value: typed, expectedVersion: data.version }, `月の送信の上限を ${typed} 通にしました。`)) setText(null);
  };
  return (
    <div data-testid="feature-line-limit">
      <h5>月の送信の上限</h5>
      <p className="status info" data-testid="feature-line-limit-state">
        今の上限：{l.value} 通／月
      </p>
      <p className="hint feature-source">今の値：{sourceText(l.source, l.updatedAt, l.updatedByName, `${l.file} 通`)}</p>
      {l.problem && <p className="status warning">{l.problem}</p>}
      <p className="hint">
        このアプリから送る公式LINE のメッセージの、月（日本時間）の上限です。上限に達すると、その月はアプリから送信できません。グループ・トークルームへの送信は人数分を数えます。
      </p>
      {costs && (
        <p className="status warning" data-testid="feature-line-limit-cost">
          料金がかからないのは月 {LINE_FREE_MONTHLY_MESSAGES} 通までです。{LINE_FREE_MONTHLY_MESSAGES} 通を超えて送るには LINE の有料プランが必要で、料金がかかることがあります。
        </p>
      )}
      {data.canEdit && (
        <div className="feature-row">
          <label>
            上限（通）
            <input type="number" inputMode="numeric" min={1} step={1} value={value} aria-invalid={problem ? true : undefined} onChange={(e) => setText(e.target.value)} />
          </label>
          <button type="button" disabled={disabled || text === null || problem !== null || same} onClick={() => void submit()}>
            {busy ? '保存中…' : '保存'}
          </button>
          {l.source === 'saved' && (
            <button
              type="button"
              className="secondary"
              disabled={disabled}
              onClick={() => void save('limit', 'PUT', '/api/feature-settings/line-monthly-limit', { value: null, expectedVersion: data.version }, `設定ファイルの値（${l.file} 通）に戻しました。`).then((ok) => ok && setText(null))}
            >
              設定ファイルの値に戻す
            </button>
          )}
        </div>
      )}
      {problem && <p className="field-failed">{problem}</p>}
      <Result error={error} done={done} />
    </div>
  );
}

/** Sending to groups and rooms (outside the committee's own chats). */
function LineGroupsPart({ data, line, disabled, busy, error, done, save }: PartProps & { line: LineView }) {
  const g = line.groups;
  return (
    <div data-testid="feature-line-groups">
      <h5>グループ・トークルームへの送信</h5>
      <p className={`status ${g.allowed ? 'info' : 'warning'}`} data-testid="feature-line-groups-state">
        {g.allowed ? 'グループ・トークルームにも送信できます' : 'グループ・トークルームへの送信は停止しています（閲覧だけできます）'}
      </p>
      <p className="hint feature-source">今の値：{sourceText(g.source, g.updatedAt, g.updatedByName, g.file ? '「送信できる」' : '「停止」')}</p>
      {g.problem && <p className="status warning">{g.problem}</p>}
      {g.allowed ? (
        <ImpactNote
          quiet
          affects="停止すると、公式LINE が入っているすべてのグループ・トークルームへ、アプリと Discord のどちらからも送信できなくなります（1 対 1 のトークはそのまま送信できます）。"
          undo="この画面の［グループへの送信を許可］で、いつでも送信できる状態に戻せます。"
        />
      ) : (
        <ImpactNote
          quiet
          affects="許可すると、公式LINE で送信できる委員が、公式LINE が入っているすべてのグループ・トークルームにも送信できます（アプリと Discord の両方）。月の通数は参加している人数分を数えます。"
          undo="この画面の［グループへの送信を停止］で、いつでも停止できます。"
        />
      )}
      {data.canEdit && (
        <div className="feature-row">
          {g.allowed ? (
            <button type="button" className="secondary major" disabled={disabled} onClick={() => void save('groups', 'PUT', '/api/feature-settings/line-groups', { stopped: true, expectedVersion: data.version }, 'グループ・トークルームへの送信を停止しました。')}>
              {busy ? '保存中…' : 'グループへの送信を停止'}
            </button>
          ) : (
            <button type="button" className="secondary" disabled={disabled} onClick={() => void save('groups', 'PUT', '/api/feature-settings/line-groups', { stopped: false, expectedVersion: data.version }, 'グループ・トークルームに送信できるようにしました。')}>
              {busy ? '保存中…' : 'グループへの送信を許可'}
            </button>
          )}
        </div>
      )}
      <Result error={error} done={done} />
    </div>
  );
}

type MinutesView = NonNullable<FeatureSettingsResponse['minutes']>;

/** The days the recordings are kept after the first confirmation (fewer days delete them at the next hourly run). */
function MinutesPart({ data, minutes, disabled, busy, error, done, setError, save }: PartProps & { minutes: MinutesView }) {
  const r = minutes.retention;
  const [text, setText] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<{ days: number; deleted: number } | null>(null);
  const [asking, setAsking] = useState(false);
  const value = text ?? String(r.value);
  const typed = typedNumber(value);
  const problem = text === null ? null : typed === null ? '日数は整数で入力してください。' : retentionDaysProblem(typed, r.max);

  const store = async (days: number | null) => {
    const message = days === null ? `設定ファイルの値（${r.file} 日）に戻しました。` : `録音を残す日数を ${days} 日にしました。`;
    if (await save('minutes', 'PUT', '/api/feature-settings/minutes-retention', { value: days, expectedVersion: data.version }, message)) {
      setText(null);
      setConfirm(null);
    }
  };
  // The same value is saved only to put an unreadable file right.
  const same = typed === r.value && !data.unreadable;
  /** Fewer days than now: first say how many recordings the next deletion removes. */
  const submit = async () => {
    if (typed === null || problem || same) return;
    if (typed >= r.value) return void store(typed);
    setAsking(true);
    setError(undefined);
    try {
      const preview = await api<MinutesRetentionPreview>('GET', `/api/feature-settings/minutes-retention/preview?days=${typed}`);
      setConfirm({ days: preview.days, deleted: preview.deleted });
    } catch (err) {
      setError(toFailure(err).message);
    } finally {
      setAsking(false);
    }
  };
  return (
    <section className="feature-part" aria-labelledby="feature-minutes-title" data-testid="feature-minutes">
      <h4 id="feature-minutes-title">議事録の録音を残す日数</h4>
      <p className="status info" data-testid="feature-minutes-state">
        議事録を確定してから {r.value} 日で、録音を削除します
      </p>
      <p className="hint feature-source">今の値：{sourceText(r.source, r.updatedAt, r.updatedByName, `${r.file} 日`)}</p>
      {r.problem && <p className="status warning">{r.problem}</p>}
      <p className="hint">
        録音を始める画面の案内（「音声は確定から {r.value} 日で消します」）にも、この日数が表示されます。文字起こしと議事録は削除しません。画面からは設定ファイルの値（{r.file} 日）
        {r.max > r.file ? `より長くすることもでき、${r.max} 日まで` : 'より短くすることだけが'}できます（{r.min} 日以上）。
      </p>
      {data.canEdit && (
        <div className="feature-row">
          <label>
            日数
            <input type="number" inputMode="numeric" min={r.min} max={r.max} step={1} value={value} aria-invalid={problem ? true : undefined} onChange={(e) => (setText(e.target.value), setConfirm(null))} />
          </label>
          <button type="button" disabled={disabled || asking || confirm !== null || text === null || problem !== null || same} onClick={() => void submit()}>
            {busy ? '保存中…' : asking ? '確認中…' : '保存'}
          </button>
          {r.source === 'saved' && (
            <button type="button" className="secondary" disabled={disabled || confirm !== null} onClick={() => void store(null)}>
              設定ファイルの値に戻す
            </button>
          )}
        </div>
      )}
      {problem && <p className="field-failed">{problem}</p>}
      {confirm && (
        <div className="feature-confirm" role="group" aria-label="録音を残す日数の変更の確認" data-testid="feature-minutes-confirm">
          {confirm.deleted > 0 ? (
            <ImpactNote affects={`確定から ${confirm.days} 日を過ぎた録音 ${confirm.deleted} 件（1 時間以内に削除されます）`} undo="削除した録音は元に戻せません。文字起こしと議事録は残ります。" />
          ) : (
            <p>{`今ある録音で、すぐに削除されるものはありません。これからは確定から ${confirm.days} 日で削除します。`}</p>
          )}
          <div className="feature-row">
            <button type="button" className={confirm.deleted > 0 ? 'danger' : undefined} disabled={disabled} onClick={() => void store(confirm.days)}>
              {busy ? '保存中…' : '変更する'}
            </button>
            <button type="button" className="secondary" disabled={disabled} onClick={() => setConfirm(null)}>
              キャンセル
            </button>
          </div>
        </div>
      )}
      <Result error={error} done={done} />
    </section>
  );
}

/** Senders whose every message only the access administrators read: added and removed here (the file's stay). */
function SendersPart({ data, disabled, busy, error, done, setError, save }: PartProps) {
  const s = data.restrictedSenders;
  const [text, setText] = useState('');
  const [confirm, setConfirm] = useState<(RestrictedSenderPreview & { remove: boolean }) | null>(null);
  const [asking, setAsking] = useState(false);
  const domain = cleanSenderDomain(text);
  /** How much mail it hides (or, removed, shows) comes first. */
  const ask = async (of: string, remove: boolean) => {
    if (!of) return;
    setAsking(true);
    setError(undefined);
    setConfirm(null);
    try {
      const preview = await api<RestrictedSenderPreview>('GET', `/api/feature-settings/restricted-senders/preview?domain=${encodeURIComponent(of)}`);
      if (preview.problem && !remove) setError(preview.problem);
      else setConfirm({ ...preview, remove });
    } catch (err) {
      setError(toFailure(err).message);
    } finally {
      setAsking(false);
    }
  };
  const add = async (d: string) => {
    if (await save('senders', 'POST', '/api/feature-settings/restricted-senders', { domain: d, expectedVersion: data.version }, `「${d}」を追加しました。`)) {
      setText('');
      setConfirm(null);
    }
  };
  const remove = async (d: string) => {
    if (await save('senders', 'POST', '/api/feature-settings/restricted-senders/remove', { domain: d, expectedVersion: data.version }, `「${d}」を削除しました。`)) setConfirm(null);
  };
  const all = [...s.file.map((d) => ({ d, from: '設定ファイル', added: false })), ...s.added.map((d) => ({ d, from: 'この画面で追加', added: true }))];
  return (
    <section className="feature-part" aria-labelledby="feature-senders-title" data-testid="feature-senders">
      <h4 id="feature-senders-title">権限管理者だけに表示する送信元</h4>
      <p className="hint">
        ここにあるドメイン（とその下のドメイン）から届いたメールは、件名・本文・添付を権限管理者にだけ表示します。ほかの委員には「認証メールのため非表示」とだけ表示されます。銀行・決済・各種サービスなど、ログイン用の確認コードや通知を送ってくる送信元を追加します。件名で分かるパスワードの再設定・確認コードなどは、ここに無くても非表示になります。
      </p>
      {s.problem && <p className="status warning">{s.problem}</p>}
      {all.length ? (
        <ul className="feature-senders" data-testid="feature-senders-list">
          {all.map(({ d, from, added }) => (
            <li key={d} className="feature-sender" data-domain={d}>
              <strong>{d}</strong>
              <span className="feature-sender-from">{from}</span>
              {data.canEdit && added && (
                <button type="button" className="secondary" aria-label={`${d} を削除`} disabled={disabled || asking} onClick={() => void ask(d, true)}>
                  削除
                </button>
              )}
            </li>
          ))}
        </ul>
      ) : (
        <p className="empty">まだありません。</p>
      )}
      {s.updatedAt && <p className="hint feature-source">最後の変更：{fmtDate(s.updatedAt)}・{s.updatedByName ?? '不明'}</p>}
      {data.canEdit && (
        <>
          {s.file.length > 0 && <p className="hint">「設定ファイル」の送信元は、この画面からは削除できません（サーバーの設定ファイルで変更します）。</p>}
          <div className="feature-row">
            <label>
              ドメイン（例：bank.example.jp）
              <input type="text" autoComplete="off" spellCheck={false} value={text} onChange={(e) => (setText(e.target.value), setConfirm(null))} />
            </label>
            <button type="button" disabled={disabled || asking || confirm !== null || !domain} onClick={() => void ask(domain, false)}>
              {asking ? '確認中…' : '追加'}
            </button>
          </div>
        </>
      )}
      {confirm?.remove && (
        <div className="feature-confirm" role="group" aria-label="送信元の削除の確認" data-testid="feature-senders-confirm">
          <p>「{confirm.domain}」を一覧から削除します。</p>
          <ImpactNote
            affects={`委員全員（${confirm.messages > 0 ? `今あるメール ${confirm.messages} 通も含めて、` : ''}この送信元のメールの件名・本文・添付が表示されるようになります。件名で認証メールと分かるものは非表示のままです）`}
            undo="同じドメインをもう一度追加すると、また非表示になります。"
          />
          <div className="feature-row">
            <button type="button" className="danger" disabled={disabled} onClick={() => void remove(confirm.domain)}>
              {busy ? '保存中…' : '削除する'}
            </button>
            <button type="button" className="secondary" disabled={disabled} onClick={() => setConfirm(null)}>
              キャンセル
            </button>
          </div>
        </div>
      )}
      {confirm && !confirm.remove && (
        <div className="feature-confirm" role="group" aria-label="送信元の追加の確認" data-testid="feature-senders-confirm">
          <p>「{confirm.domain}」から届いたメールを、権限管理者だけに表示します。</p>
          <ImpactNote
            affects={`権限管理者でない委員全員（${confirm.messages > 0 ? `今あるメール ${confirm.messages} 通も含めて、` : ''}件名・本文・添付が表示されなくなります）`}
            undo="この画面の一覧の［削除］で戻せます。"
          />
          <div className="feature-row">
            <button type="button" disabled={disabled} onClick={() => void add(confirm.domain)}>
              {busy ? '保存中…' : '追加する'}
            </button>
            <button type="button" className="secondary" disabled={disabled} onClick={() => setConfirm(null)}>
              キャンセル
            </button>
          </div>
        </div>
      )}
      <Result error={error} done={done} />
    </section>
  );
}

/** One free/busy query of a calendar (the next 7 days): whether the sharing and the server's key work. */
function AvailabilityCheckPart({ serviceAccount, disabled, error, setError }: Pick<PartProps, 'disabled' | 'error' | 'setError'> & { serviceAccount: string }) {
  const [calendarId, setCalendarId] = useState('');
  const [checking, setChecking] = useState(false);
  const [result, setResult] = useState<AvailabilityCheckResult | null>(null);
  const check = async () => {
    const id = calendarId.trim();
    if (!id) return;
    setChecking(true);
    setResult(null);
    setError(undefined);
    try {
      setResult(await api<AvailabilityCheckResult>('POST', '/api/feature-settings/availability-check', { calendarId: id }));
    } catch (err) {
      setError(toFailure(err).message);
    } finally {
      setChecking(false);
    }
  };
  return (
    <section className="feature-part" aria-labelledby="feature-check-title" data-testid="feature-availability-check">
      <h4 id="feature-check-title">スケジュールの共有の接続確認</h4>
      <p className="hint">
        委員の Google カレンダーが共有されているか、サーバーの鍵と Google Calendar API が使えるかを確認します。今日から 7 日の「予定あり」の件数だけを表示します（予定の時刻・題名は表示しません）。入力したカレンダー ID は保存しません。
      </p>
      <p className="hint feature-source">サービスアカウント：{serviceAccount}</p>
      <div className="feature-row">
        <label>
          カレンダー ID（Gmail のアドレスなど）
          <input type="text" autoComplete="off" spellCheck={false} value={calendarId} maxLength={254} onChange={(e) => (setCalendarId(e.target.value), setResult(null))} />
        </label>
        <button type="button" disabled={disabled || checking || !calendarId.trim()} onClick={() => void check()}>
          {checking ? '確認中…' : '確認'}
        </button>
      </div>
      {result && (
        <p className={`status ${result.outcome === 'ok' ? 'ok' : result.outcome === 'not_shared' ? 'warning' : 'error'}`} role="status" data-testid="feature-availability-result">
          {result.message}
        </p>
      )}
      {error && (
        <p className="field-failed" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
