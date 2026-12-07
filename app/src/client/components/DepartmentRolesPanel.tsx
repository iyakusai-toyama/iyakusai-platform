import { useCallback, useEffect, useMemo, useState } from 'react';
import { DISCORD_ROLE_ID, departmentNameProblem, departmentRoleChanges, roleShortName, type DepartmentRoleChange, type DepartmentRolesPreview, type DepartmentRolesResponse } from '../../shared/department-roles';
import { api, fmtDate, toFailure } from '../api';
import { useLoader } from '../useLoader';
import { LoadStatus } from './LoadStatus';
import './department-roles.css';

/** The choice of the select that opens a box for a name not in the list. */
const OTHER = '__other__';
/** How long the screen waits after the last choice before asking whose departments it would change. */
const PREVIEW_DELAY_MS = 300;

type Row = DepartmentRolesResponse['roles'][number];
type Preview = { key: string; result: DepartmentRolesPreview | null; error: string | null };

const departmentsText = (names: string[]) => (names.length ? names.join('・') : '（部署なし）');
const changeText = (c: DepartmentRoleChange) => `${c.before ?? '（部署なし）'} → ${c.after ?? '（部署なし）'}`;

/**
 * The whole table as the screen would save it: the saved table with the rows changed here. Null while a typed name is
 * empty or cannot be a department (its row says why).
 */
function nextTable(saved: Record<string, string>, choice: Record<string, string>, typed: Record<string, string>): Record<string, string> | null {
  const out: Record<string, string> = { ...saved };
  for (const [roleId, value] of Object.entries(choice)) {
    const name = value === OTHER ? (typed[roleId] ?? '').normalize('NFC').trim() : value;
    if (value === OTHER && departmentNameProblem(name) !== null) return null;
    if (name) out[roleId] = name;
    else delete out[roleId];
  }
  return out;
}

/**
 * ロールと部署 (2026-12-07, ../../docs/department-roles.md): which department each Discord role stands for, for
 * the master administrators (the server answers 404 to the others and the part leaves the list). The roles are told
 * apart by who holds them, since the app does not know their names. Choices are kept on the screen until saved; while
 * there are any, a bar under the list says whose departments they would change (asked of the server), and one save
 * replaces the whole table. A conflict reloads.
 */
export function DepartmentRolesPanel({ onAvailable }: { onAvailable?: (available: boolean) => void }) {
  const [refresh, setRefresh] = useState(0);
  const load = useCallback(
    async (signal: AbortSignal) => {
      void refresh;
      try {
        return await api<DepartmentRolesResponse>('GET', '/api/department-roles', undefined, signal);
      } catch (error) {
        if (toFailure(error).status === 404) return null;
        throw error;
      }
    },
    [refresh],
  );
  const loaded = useLoader(load);
  const [saved, setSaved] = useState<DepartmentRolesResponse | null>(null);
  const data = saved ?? loaded.data;
  // roleId -> '' (no department), a department, or OTHER (a name typed in `typed`); only the rows changed here.
  const [choice, setChoice] = useState<Record<string, string>>({});
  const [typed, setTyped] = useState<Record<string, string>>({});
  const [added, setAdded] = useState<string[]>([]);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);

  const absent = !loaded.loading && !loaded.error && !data;
  useEffect(() => {
    if (!loaded.loading) onAvailable?.(!absent);
  }, [loaded.loading, absent, onAvailable]);

  const table = data?.departmentRoleIds ?? {};
  const next = data ? nextTable(table, choice, typed) : null;
  const changes = data && next ? departmentRoleChanges(table, next) : [];
  const pending = Object.keys(choice).length > 0;
  // An unreadable saved table is put right by saving the table shown, even unchanged.
  const savable = !!data && next !== null && (changes.length > 0 || data.unreadable !== null);
  const key = next ? JSON.stringify(Object.entries(next).sort(([a], [b]) => a.localeCompare(b))) : '';

  useEffect(() => {
    if (!savable || !next) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      api<DepartmentRolesPreview>('POST', '/api/department-roles/preview', { departmentRoleIds: next }, controller.signal).then(
        (result) => setPreview({ key, result, error: null }),
        (error: unknown) => {
          if (!controller.signal.aborted) setPreview({ key, result: null, error: toFailure(error).message });
        },
      );
    }, PREVIEW_DELAY_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
    // `key` stands for `next` (a new object at every render).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, savable]);

  const rows = useMemo<Row[]>(() => {
    if (!data) return [];
    const listed = new Set(data.roles.map((r) => r.roleId));
    return [...data.roles, ...added.filter((roleId) => !listed.has(roleId)).map((roleId) => ({ roleId, holders: 0, examples: [] }))];
  }, [data, added]);

  if (absent) return null;

  const reset = () => {
    setChoice({});
    setTyped({});
    setAdded([]);
    setPreview(null);
  };

  const current = preview && preview.key === key ? preview : null;
  const ready = savable && current?.result != null && !busy;

  async function save() {
    if (!data || !next || !current?.result) return;
    const moved = current.result.changes.length;
    setBusy(true);
    setMessage(null);
    try {
      const result = await api<DepartmentRolesResponse>('PUT', '/api/department-roles', { departmentRoleIds: next, expectedVersion: data.version });
      setSaved(result);
      reset();
      setMessage({ text: moved ? `保存しました。${moved} 人の部署が変わりました（もう効いています）。` : '保存しました。', error: false });
    } catch (error) {
      const failure = toFailure(error);
      setMessage({ text: failure.message, error: true });
      if (failure.status === 409) {
        reset();
        setSaved(null);
        setRefresh((n) => n + 1);
      }
    } finally {
      setBusy(false);
    }
  }

  const choose = (roleId: string, value: string) => {
    setMessage(null);
    setChoice((c) => {
      const rest = { ...c };
      if (value === (table[roleId] ?? '')) delete rest[roleId];
      else rest[roleId] = value;
      return rest;
    });
  };

  return (
    <section className="admin department-roles" aria-labelledby="department-roles-title" data-testid="department-roles">
      <h3 id="department-roles-title">ロールと部署</h3>
      <p className="hint">
        Discord のロールごとに、このアプリでの部署を決めます。委員の部署と、部局に付与した権限（メール・公式LINE・掲示板・会計など）は、ロールとこの対応で決まります。保存するとすぐ効きます。
      </p>
      <p className="hint">
        ロールの名前はアプリから見えないので、持っている委員の名前で見分けてください。人数と名前は、各委員が最後にアプリを使ったときのものです（付けたばかりのロールは、持つ人が次にアプリを開くと出ます）。
      </p>
      <LoadStatus loader={loaded} what="ロールと部署の対応" compact />
      {message && (
        <p className={`status ${message.error ? 'error' : 'ok'}`} role={message.error ? 'alert' : 'status'} data-testid="department-roles-message">
          {message.text}
        </p>
      )}
      {data && (
        <>
          <Notices data={data} />
          {rows.length ? (
            <ul className="rows department-role-list" aria-label="ロールの一覧">
              {rows.map((row) => (
                <RoleRow
                  key={row.roleId}
                  row={row}
                  saved={table[row.roleId] ?? ''}
                  value={choice[row.roleId] ?? table[row.roleId] ?? ''}
                  typed={typed[row.roleId] ?? ''}
                  candidates={data.candidates}
                  disabled={busy}
                  onChoose={(value) => choose(row.roleId, value)}
                  onType={(text) => setTyped((t) => ({ ...t, [row.roleId]: text }))}
                />
              ))}
            </ul>
          ) : (
            <p className="empty">まだロールがありません。委員がアプリにログインすると、その人のロールがここに出ます。</p>
          )}
          {(pending || data.unreadable) && (
            <SaveBar
              changes={changes}
              pending={pending}
              incomplete={next === null}
              unreadable={data.unreadable !== null}
              preview={savable ? current : null}
              ready={ready}
              busy={busy}
              onSave={() => void save()}
              onReset={reset}
            />
          )}
          <AddRole
            listed={rows.map((r) => r.roleId)}
            disabled={busy}
            onAdd={(roleId) => {
              setAdded((a) => [...a, roleId]);
              setMessage(null);
            }}
          />
          <details className="rental-access-history" data-testid="department-roles-history">
            <summary>最近の変更（{data.history.length} 件）</summary>
            {data.history.length ? (
              <ol>
                {data.history.map((h, i) => (
                  <li key={`${h.at}-${i}`}>
                    {h.changes.map((c) => (
                      <strong key={c.roleId}>
                        {roleShortName(c.roleId)}：{changeText(c)}
                      </strong>
                    ))}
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

/** Where the table comes from, why a saved one cannot be read, who has no department, and what cannot be chosen. */
function Notices({ data }: { data: DepartmentRolesResponse }) {
  const without = data.withoutDepartment;
  return (
    <>
      <p className="hint" data-testid="department-roles-source">
        今の対応：
        {data.source === 'saved'
          ? `この画面で保存したもの（${data.updatedAt ? fmtDate(data.updatedAt) : '日時不明'}・${data.updatedByName ?? '不明'}）`
          : 'サーバーの設定ファイルの初めの値（まだこの画面で保存していません）'}
      </p>
      {data.unreadable && (
        <p className="status error" role="alert" data-testid="department-roles-unreadable">
          この画面で保存した対応表を読めません（{data.unreadable}）。いまはサーバーの設定ファイルの初めの値で動いています。下の「保存し直す」で、今の一覧の対応を保存し直せます（読めないファイルは別の名前で残ります）。
        </p>
      )}
      {without.count > 0 && (
        <p className="status warning" data-testid="department-roles-without">
          部署の付かない委員が {without.count} 人います（{without.examples.join('、')}
          {without.count > without.examples.length ? ' ほか' : ''}）。部局に付与した権限を受けません。その人のロールに部署を選んでください。
        </p>
      )}
      {data.candidates.length === 0 && (
        <p className="hint">
          部署の候補がありません。先に「<a href="#/settings/assignments">部署の割り振り</a>」で部署を作成するか、「ほかの名前を入力…」で名前を入力してください。
        </p>
      )}
      {data.unusableCandidates.length > 0 && (
        <p className="hint">
          {`部署の割り振りの${data.unusableCandidates.map((n) => `「${n}」`).join('')}は選べません。アプリはひとりの部署を「・」でつないで扱うため、「・」の入った名前は部署の名前にできません。`}
        </p>
      )}
    </>
  );
}

function RoleRow({
  row,
  saved,
  value,
  typed,
  candidates,
  disabled,
  onChoose,
  onType,
}: {
  row: Row;
  saved: string;
  value: string;
  typed: string;
  candidates: string[];
  disabled: boolean;
  onChoose: (value: string) => void;
  onType: (text: string) => void;
}) {
  const name = roleShortName(row.roleId);
  const who = row.holders ? `${row.holders} 人：${row.examples.join('、')}${row.holders > row.examples.length ? ' ほか' : ''}` : '持っている委員はいません';
  // The saved name stays choosable even when it is not among the candidates (a name from the configuration).
  const options = saved && !candidates.includes(saved) ? [saved, ...candidates] : candidates;
  const after = value === OTHER ? typed.normalize('NFC').trim() : value;
  // A name not typed yet is no change (the save bar asks for it).
  const changed = (value !== OTHER || after !== '') && after !== saved;
  const problem = value === OTHER && after ? departmentNameProblem(after) : null;
  return (
    <li className={`department-role${changed ? ' changed' : ''}`} data-role={row.roleId}>
      <div className="department-role-who">
        <strong>{name}</strong>
        <span className="hint">{who}</span>
        <span className="department-role-id">ID {row.roleId}</span>
      </div>
      <div className="department-role-choice">
        <label>
          部署
          <select aria-label={`${name}（${who}）の部署`} value={value} disabled={disabled} onChange={(e) => onChoose(e.target.value)}>
            <option value="">（部署なし）</option>
            {options.map((d) => (
              <option key={d} value={d}>
                {d}
              </option>
            ))}
            <option value={OTHER}>ほかの名前を入力…</option>
          </select>
        </label>
        {value === OTHER && (
          <label>
            部署の名前
            <input type="text" value={typed} disabled={disabled} maxLength={80} aria-invalid={problem ? true : undefined} onChange={(e) => onType(e.target.value)} />
          </label>
        )}
        {problem && <p className="field-failed">{problem}</p>}
        {changed && (
          <p className="department-role-change">
            変更：{saved || '（部署なし）'} → {after || '（部署なし）'}
          </p>
        )}
      </div>
    </li>
  );
}

/** Kept under the list while there are changes: whose departments they change (asked of the server), then one save. */
function SaveBar({
  changes,
  pending,
  incomplete,
  unreadable,
  preview,
  ready,
  busy,
  onSave,
  onReset,
}: {
  changes: DepartmentRoleChange[];
  /** Some row was changed here (also when its typed name is not complete yet). */
  pending: boolean;
  incomplete: boolean;
  unreadable: boolean;
  preview: Preview | null;
  ready: boolean;
  busy: boolean;
  onSave: () => void;
  onReset: () => void;
}) {
  const moved = preview?.result?.changes ?? [];
  let status: string;
  if (incomplete) status = '「ほかの名前を入力…」を選んだ行に、部署の名前を入力してください（使えない名前はその行に理由が出ます）。';
  else if (!changes.length && !unreadable) status = '変更はありません。';
  else if (preview?.error) status = preview.error;
  else if (!preview?.result) status = '部署が変わる委員を確認しています…';
  else status = moved.length ? `この変更で ${moved.length} 人の部署が変わります。` : 'この変更で部署が変わる委員はいません。';
  return (
    <div className="department-roles-save" role="region" aria-label="変更の保存" data-testid="department-roles-save">
      <p className="department-roles-save-status">
        {changes.length > 0 && (
          <strong>
            変更 {changes.length} 件
            {changes.length <= 3 ? `（${changes.map((c) => `${roleShortName(c.roleId)}：${changeText(c)}`).join('、')}）` : ''}。
          </strong>
        )}
        <span role={preview?.error ? 'alert' : 'status'} className={preview?.error ? 'field-failed' : undefined}>
          {status}
        </span>
      </p>
      {moved.length > 0 && (
        <details className="department-roles-moved" open={moved.length <= 3}>
          <summary>部署が変わる委員（{moved.length} 人）</summary>
          <ul>
            {moved.map((m, i) => (
              <li key={`${m.name}-${i}`}>
                {m.name}：{departmentsText(m.before)} → {departmentsText(m.after)}
              </li>
            ))}
          </ul>
        </details>
      )}
      <div className="department-roles-save-actions">
        <button type="button" disabled={!ready} onClick={onSave}>
          {busy ? '保存中…' : unreadable && !pending ? '保存し直す' : '保存する'}
        </button>
        {pending && (
          <button type="button" className="secondary" disabled={busy} onClick={onReset}>
            変更を取り消す
          </button>
        )}
      </div>
    </div>
  );
}

/** A role nobody holds yet (as far as the app has seen) is added by its ID, then given a department like the others. */
function AddRole({ listed, disabled, onAdd }: { listed: string[]; disabled: boolean; onAdd: (roleId: string) => void }) {
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const add = () => {
    const roleId = text.normalize('NFKC').trim();
    if (!DISCORD_ROLE_ID.test(roleId)) return setError('ロールの ID は 17〜20 桁の数字です。');
    if (listed.includes(roleId)) return setError(`${roleShortName(roleId)} はもう一覧にあります。`);
    setError(null);
    setText('');
    onAdd(roleId);
  };
  return (
    <details className="department-roles-add">
      <summary>一覧にないロールを ID で追加</summary>
      <p className="hint">
        まだ誰も持っていないロール（持つ人がまだアプリを開いていないロール）に、先に部署を決めておくときに使います。ID は Discord の［ユーザー設定 › 詳細設定］で開発者モードを入れ、サーバー設定のロールを右クリック →「ロール ID をコピー」で取れます。
      </p>
      <div className="department-roles-add-row">
        <label>
          ロールの ID
          <input
            type="text"
            inputMode="numeric"
            autoComplete="off"
            value={text}
            disabled={disabled}
            aria-invalid={error ? true : undefined}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                add();
              }
            }}
          />
        </label>
        <button type="button" className="secondary" disabled={disabled || !text.trim()} onClick={add}>
          一覧に追加
        </button>
      </div>
      {error && (
        <p className="field-failed" role="alert">
          {error}
        </p>
      )}
    </details>
  );
}
