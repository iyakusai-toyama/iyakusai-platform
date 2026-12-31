import { useCallback, useEffect, useState } from 'react';
import {
  AUTH_SETTINGS_LIMITS,
  cleanSharedNote,
  DISCORD_USER_ID,
  sharedNoteProblem,
  staffRangeProblem,
  type AuthSettingsResponse,
  type BulkRegistrationSave,
  type SharedAccountsSave,
  type TemporaryStaffRangeSave,
} from '../../shared/auth-settings';
import { api, fmtDate, toFailure } from '../api';
import { useLoader } from '../useLoader';
import { LoadStatus } from './LoadStatus';
import './registration-settings.css';

type Part = 'bulk' | 'shared' | 'staff';
type History = AuthSettingsResponse['history'][number];

const pad = (n: number) => String(n).padStart(2, '0');
/** A time as the value of <input type="datetime-local"> (the browser's own time zone). */
const localValue = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
/** The value of <input type="datetime-local"> as a time, or null. */
function fromLocalValue(value: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(value);
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]));
  return Number.isNaN(d.getTime()) ? null : d;
}
/** Three hours from now, rounded up to the next 10 minutes: the evening of a bulk issue. */
function suggestedEnd(now = new Date()): string {
  const d = new Date(now.getTime() + 3 * 3_600_000);
  d.setSeconds(0, 0);
  d.setMinutes(Math.ceil(d.getMinutes() / 10) * 10);
  return localValue(d);
}

const savedText = (source: 'saved' | 'config' | 'environment', at: string | null, by: string | null) =>
  source === 'saved' ? `この画面で保存したもの（${at ? fmtDate(at) : '日時不明'}・${by ?? '不明'}）` : '初期値（まだ保存していません）';

function historyText(h: History): string {
  if (h.kind === 'bulk') return h.after ? `一括登録の受付：${fmtDate(h.after)} まで受け付ける` : '一括登録の受付：停止';
  if (h.kind === 'staff') return `臨時スタッフの番号帯：${h.before ?? 'なし'} → ${h.after ?? 'なし'}`;
  const parts = [...h.added.map((id) => `追加 …${id.slice(-4)}`), ...h.removed.map((id) => `削除 …${id.slice(-4)}`)];
  return `共用アカウント：${parts.join('・') || 'メモを変更'}`;
}

/**
 * 登録と臨時スタッフ (2026-12-11, ../../docs/auth-settings.md): when the committee's bulk issue of registration codes is
 * open, the shared Discord accounts that may never register, and the number range of the temporary staff accounts — for
 * the master administrators (the server answers 404 to the others and the part leaves the list). Each part is saved by
 * itself and applies at once; the server says why it refuses a value. A conflict reloads.
 */
export function RegistrationSettingsPanel({ onAvailable }: { onAvailable?: (available: boolean) => void }) {
  const [refresh, setRefresh] = useState(0);
  const load = useCallback(
    async (signal: AbortSignal) => {
      void refresh;
      try {
        return await api<AuthSettingsResponse>('GET', '/api/auth-settings', undefined, signal);
      } catch (error) {
        if (toFailure(error).status === 404) return null;
        throw error;
      }
    },
    [refresh],
  );
  const loaded = useLoader(load);
  const [saved, setSaved] = useState<AuthSettingsResponse | null>(null);
  const data = saved ?? loaded.data;
  const [busy, setBusy] = useState<Part | null>(null);
  const [errors, setErrors] = useState<Partial<Record<Part, string>>>({});
  const [done, setDone] = useState<Partial<Record<Part, string>>>({});

  const absent = !loaded.loading && !loaded.error && !data;
  useEffect(() => {
    if (!loaded.loading) onAvailable?.(!absent);
  }, [loaded.loading, absent, onAvailable]);
  if (absent) return null;

  /** Sends one part's save; on a conflict the screen reads the settings again and keeps what was typed. */
  async function save(part: Part, path: string, body: BulkRegistrationSave | SharedAccountsSave | TemporaryStaffRangeSave, message: string): Promise<boolean> {
    setBusy(part);
    setErrors((e) => ({ ...e, [part]: undefined }));
    setDone({});
    try {
      setSaved(await api<AuthSettingsResponse>('PUT', path, body));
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

  const disabled = busy !== null || loaded.loading;

  return (
    <section className="admin registration-settings" aria-labelledby="registration-settings-title" data-testid="registration-settings">
      <h3 id="registration-settings-title">登録と臨時スタッフ</h3>
      <p className="hint">委員の利用登録と、臨時スタッフのログインに関わる設定です。保存するとすぐ反映されます。</p>
      <LoadStatus loader={loaded} what="登録と臨時スタッフ" compact />
      {data && (
        <>
          {data.unreadable && (
            <p className="status error" role="alert" data-testid="registration-settings-unreadable">
              保存した設定を読み込めません（{data.unreadable}）。今は 3 つとも初期値で動いています。どれかを保存すると、その値からこの画面の値に切り替わります。
            </p>
          )}
          <BulkPart data={data} disabled={disabled} busy={busy === 'bulk'} error={errors.bulk} done={done.bulk} save={save} />
          <SharedPart data={data} disabled={disabled} busy={busy === 'shared'} error={errors.shared} done={done.shared} save={save} />
          <StaffPart data={data} disabled={disabled} busy={busy === 'staff'} error={errors.staff} done={done.staff} save={save} />
          <details className="rental-access-history" data-testid="registration-settings-history">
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
  data: AuthSettingsResponse;
  disabled: boolean;
  busy: boolean;
  error: string | undefined;
  done: string | undefined;
  save: (part: Part, path: string, body: BulkRegistrationSave | SharedAccountsSave | TemporaryStaffRangeSave, message: string) => Promise<boolean>;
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

/** The committee's bulk issue of registration codes: open until a time (eight days ahead at most) or stopped. */
function BulkPart({ data, disabled, busy, error, done, save }: PartProps) {
  const b = data.bulkRegistration;
  const [end, setEnd] = useState<string | null>(null);
  const now = new Date();
  const value = end ?? (b.open && b.until ? localValue(new Date(b.until)) : suggestedEnd(now));
  const latest = new Date(now.getTime() + AUTH_SETTINGS_LIMITS.bulkDays * 86_400_000);
  const chosen = fromLocalValue(value);
  const problem = !chosen ? '終了の日時を入力してください。' : chosen.getTime() <= now.getTime() ? '終了の日時は今より後にしてください。' : chosen.getTime() > latest.getTime() ? `受け付けられるのは、今から ${AUTH_SETTINGS_LIMITS.bulkDays} 日後までです。` : null;
  const open = async () => {
    if (!chosen || problem) return;
    if (await save('bulk', '/api/auth-settings/bulk-registration', { until: chosen.toISOString(), expectedVersion: data.version }, `${fmtDate(chosen.toISOString())} まで受け付けます。`)) setEnd(null);
  };
  return (
    <section className="registration-part" aria-labelledby="registration-bulk-title" data-testid="registration-bulk">
      <h4 id="registration-bulk-title">一括登録の受付</h4>
      <p className="hint">
        Discord の Bot から、まだ利用登録していない委員の登録コードをまとめて発行する口です。新しい委員がそろって登録する日だけ、終了の日時を決めて受け付けます。受け付けられるのは最長 {AUTH_SETTINGS_LIMITS.bulkDays} 日です（登録コードの期限も最長 {AUTH_SETTINGS_LIMITS.bulkDays} 日です）。
      </p>
      <p className={`status ${b.open ? 'warning' : 'info'}`} data-testid="registration-bulk-state">
        {b.open && b.until ? `受け付けています（${fmtDate(b.until)} まで）` : b.until ? `受け付けていません（${fmtDate(b.until)} に終了）` : '受け付けていません'}
      </p>
      <p className="hint registration-source">今の値：{savedText(b.source, b.updatedAt, b.updatedByName)}</p>
      <div className="registration-row">
        <label>
          終了の日時
          <input type="datetime-local" value={value} min={localValue(now)} max={localValue(latest)} aria-invalid={problem ? true : undefined} onChange={(e) => setEnd(e.target.value)} />
        </label>
        <button type="button" disabled={disabled || problem !== null} onClick={() => void open()}>
          {busy ? '保存中…' : b.open ? '終了の日時を変更' : '受付を開始'}
        </button>
        {b.open && (
          <button
            type="button"
            className="secondary"
            disabled={disabled}
            onClick={() => void save('bulk', '/api/auth-settings/bulk-registration', { until: null, expectedVersion: data.version }, '受付を停止しました。')}
          >
            受付を停止
          </button>
        )}
      </div>
      {problem && end !== null && <p className="field-failed">{problem}</p>}
      <Result error={error} done={done} />
    </section>
  );
}

/** The shared Discord accounts (a PC of the committee room…): they may never register or sign in. */
function SharedPart({ data, disabled, busy, error, done, save }: PartProps) {
  const s = data.sharedAccounts;
  const [id, setId] = useState('');
  const [note, setNote] = useState('');
  const typedId = id.normalize('NFKC').trim();
  const cleanedNote = cleanSharedNote(note);
  const idProblem = typedId === '' ? null : !DISCORD_USER_ID.test(typedId) ? 'Discord の ID は 17〜20 桁の数字です（Discord の「ユーザー ID をコピー」で写せます）。' : s.accounts.some((a) => a.discordUserId === typedId) ? 'その ID はもう一覧にあります。' : null;
  const noteProblem = sharedNoteProblem(cleanedNote);
  const list = s.accounts.map(({ discordUserId, note }) => ({ discordUserId, note }));
  const add = async () => {
    if (typedId === '' || idProblem || noteProblem) return;
    if (await save('shared', '/api/auth-settings/shared-accounts', { accounts: [...list, { discordUserId: typedId, note: cleanedNote }], expectedVersion: data.version }, `…${typedId.slice(-4)} を追加しました。`)) {
      setId('');
      setNote('');
    }
  };
  const remove = (discordUserId: string) =>
    void save('shared', '/api/auth-settings/shared-accounts', { accounts: list.filter((a) => a.discordUserId !== discordUserId), expectedVersion: data.version }, `…${discordUserId.slice(-4)} を削除しました。`);
  return (
    <section className="registration-part" aria-labelledby="registration-shared-title" data-testid="registration-shared">
      <h4 id="registration-shared-title">共用アカウント（登録させない Discord アカウント）</h4>
      <p className="hint">
        共用の PC など、個人のものでない Discord アカウントです。ここにあるアカウントは、利用登録もログインもできません。マスター管理者の Discord ID は追加できません。Bot
        の設定にも共用アカウントの一覧があり、そちらにあるアカウントは、ここで削除しても登録できません。
      </p>
      <p className="hint registration-source">今の一覧：{savedText(s.source, s.updatedAt, s.updatedByName)}</p>
      {s.accounts.length ? (
        <ul className="rows registration-shared-list">
          {s.accounts.map((a) => (
            <li key={a.discordUserId} className="registration-shared" data-shared={a.discordUserId}>
              <div className="registration-shared-who">
                <strong>{a.note || '（メモなし）'}</strong>
                <span className="registration-shared-id">Discord ID {a.discordUserId}</span>
                {a.account && a.account.status !== 'retired' && <span className="registration-shared-warn">この ID の委員のアカウント（{a.account.name}）はログインできません。</span>}
              </div>
              <button type="button" className="secondary" disabled={disabled} onClick={() => remove(a.discordUserId)} aria-label={`Discord ID …${a.discordUserId.slice(-4)} を共用アカウントから削除`}>
                削除
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="empty">共用アカウントはありません。</p>
      )}
      <div className="registration-row">
        <label>
          Discord ID
          <input type="text" inputMode="numeric" autoComplete="off" spellCheck={false} value={id} maxLength={24} aria-invalid={idProblem ? true : undefined} onChange={(e) => setId(e.target.value)} />
        </label>
        <label>
          メモ（任意）
          <input type="text" autoComplete="off" value={note} aria-invalid={noteProblem ? true : undefined} onChange={(e) => setNote(e.target.value)} />
        </label>
        <button type="button" disabled={disabled || typedId === '' || idProblem !== null || noteProblem !== null} onClick={() => void add()}>
          {busy ? '保存中…' : '追加'}
        </button>
      </div>
      {(idProblem || noteProblem) && <p className="field-failed">{idProblem ?? noteProblem}</p>}
      <Result error={error} done={done} />
    </section>
  );
}

/** The number range of the temporary staff accounts (eight digits each end). */
function StaffPart({ data, disabled, busy, error, done, save }: PartProps) {
  const t = data.temporaryStaff;
  const [first, setFirst] = useState<string | null>(null);
  const [last, setLast] = useState<string | null>(null);
  const firstValue = first ?? t.range?.first ?? '';
  const lastValue = last ?? t.range?.last ?? '';
  const typed = (v: string) => v.normalize('NFKC').trim();
  const changed = first !== null || last !== null;
  const problem = changed ? staffRangeProblem(typed(firstValue), typed(lastValue)) : null;
  const same = t.range !== null && typed(firstValue) === t.range.first && typed(lastValue) === t.range.last;
  const submit = async () => {
    if (problem || same) return;
    const range = { first: typed(firstValue), last: typed(lastValue) };
    if (await save('staff', '/api/auth-settings/temporary-staff-range', { range, expectedVersion: data.version }, `番号帯を ${range.first}〜${range.last} にしました。`)) {
      setFirst(null);
      setLast(null);
    }
  };
  return (
    <section className="registration-part" aria-labelledby="registration-staff-title" data-testid="registration-staff">
      <h4 id="registration-staff-title">臨時スタッフの番号帯</h4>
      <p className="hint">
        医薬祭の当日に物品の作業だけをする、臨時スタッフのアカウントの番号（8 桁）の範囲です。実在の学籍番号や委員のログイン ID と重ならない範囲にします。今ある臨時スタッフのアカウントが外れる番号帯や、委員の番号が入る番号帯は保存できません。
      </p>
      {t.disabled && (
        <p className="status warning" data-testid="registration-staff-disabled">
          サーバーの設定（SMM_TEMPORARY_STAFF_DISABLED）で、臨時スタッフのログインは停止されています。この画面からは再開できません。
        </p>
      )}
      <p className="status info" data-testid="registration-staff-state">
        {t.range ? `今の番号帯：${t.range.first}〜${t.range.last}` : '番号帯はありません（臨時スタッフのアカウントは使えません）'}
        {`・臨時スタッフのアカウント ${t.accounts.total} 件`}
        {t.accounts.total > 0 && `（ログインできる ${t.accounts.active} 件・番号 ${t.accounts.lowest}〜${t.accounts.highest}）`}
      </p>
      <p className="hint registration-source">今の値：{savedText(t.source, t.updatedAt, t.updatedByName)}</p>
      <div className="registration-row">
        <label>
          始まりの番号
          <input type="text" inputMode="numeric" autoComplete="off" maxLength={8} value={firstValue} aria-invalid={problem ? true : undefined} onChange={(e) => setFirst(e.target.value)} />
        </label>
        <label>
          終わりの番号
          <input type="text" inputMode="numeric" autoComplete="off" maxLength={8} value={lastValue} aria-invalid={problem ? true : undefined} onChange={(e) => setLast(e.target.value)} />
        </label>
        <button type="button" disabled={disabled || !changed || problem !== null || same} onClick={() => void submit()}>
          {busy ? '保存中…' : '保存'}
        </button>
        {t.range && t.accounts.total === 0 && (
          <button
            type="button"
            className="secondary"
            disabled={disabled}
            onClick={() =>
              void save('staff', '/api/auth-settings/temporary-staff-range', { range: null, expectedVersion: data.version }, '番号帯を解除しました。').then((ok) => {
                if (ok) {
                  setFirst(null);
                  setLast(null);
                }
              })
            }
          >
            番号帯を解除
          </button>
        )}
      </div>
      {problem && <p className="field-failed">{problem}</p>}
      <Result error={error} done={done} />
    </section>
  );
}
