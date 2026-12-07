import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { cleanMemberName, MEMBER_NAME_LIMITS, memberNameProblem, type MemberNameSave, type MemberNamesResponse } from '../../shared/member-names';
import { api, fmtDate, toFailure } from '../api';
import { useLoader } from '../useLoader';
import { LoadStatus } from './LoadStatus';
import './member-names.css';

type Member = MemberNamesResponse['members'][number];
type Other = MemberNamesResponse['others'][number];

/** The last save, shown at its row with a way back. */
interface Done {
  discordUserId: string;
  before: string | null;
  after: string | null;
  /** A member listed here (a name in the roster of someone else could not be put back). */
  undoable: boolean;
  undone: boolean;
}

/** How a person is told apart where the name is not the point: the student ID, else the login ID, else the Discord ID's end. */
const whoOf = (p: { discordUserId: string; studentId: string | null; loginId?: string }) =>
  p.studentId ? `学籍番号 ${p.studentId}` : p.loginId ? `ログインID ${p.loginId}` : `Discord ID …${p.discordUserId.slice(-4)}`;
const nameText = (name: string | null) => name ?? '（名前なし）';
/** For the search: NFKC, lower case and no spaces, so 「合成太郎」 finds 「合成 太郎」. */
const fold = (text: string) => text.normalize('NFKC').toLowerCase().replace(/\s+/g, '');
const without = <T,>(record: Record<string, T>, key: string): Record<string, T> => {
  if (!(key in record)) return record;
  const rest = { ...record };
  delete rest[key];
  return rest;
};

function doneText(d: Done): string {
  if (d.undone) return '元に戻しました。';
  if (d.after === null) return `名前を削除しました（${nameText(d.before)}）。`;
  if (d.before === null) return '保存しました。';
  return `保存しました（${d.before} → ${d.after}）。`;
}

/**
 * 委員の氏名 (2026-12-07, ../../docs/member-names.md): the real name the app and the Bot show for each member, for
 * the master administrators (the server answers 404 to the others and the part leaves the list). Members without a
 * name come first, and stay where they are once given one until the list is read again, so the next one can be typed
 * at once (Enter saves and moves on). Each row is saved by itself; a box being typed in keeps its text through the
 * saves of other rows and a reload.
 */
export function MemberNamesPanel({ onAvailable }: { onAvailable?: (available: boolean) => void }) {
  const [refresh, setRefresh] = useState(0);
  const load = useCallback(
    async (signal: AbortSignal) => {
      void refresh;
      try {
        return await api<MemberNamesResponse>('GET', '/api/member-names', undefined, signal);
      } catch (error) {
        if (toFailure(error).status === 404) return null;
        throw error;
      }
    },
    [refresh],
  );
  const loaded = useLoader(load);
  const [saved, setSaved] = useState<MemberNamesResponse | null>(null);
  const data = saved ?? loaded.data;
  // Discord user ID -> the text in its box, for the boxes changed here.
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [rowErrors, setRowErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [done, setDone] = useState<Done | null>(null);
  const [filter, setFilter] = useState('');
  const inputs = useRef(new Map<string, HTMLInputElement>());

  // The order of the list as last read, and who had no name then: rows keep their places until it is read again.
  const order = useMemo(() => {
    const members = loaded.data?.members ?? [];
    return { all: members.map((m) => m.discordUserId), unnamed: new Set(members.filter((m) => m.name === null).map((m) => m.discordUserId)) };
  }, [loaded.data]);

  const absent = !loaded.loading && !loaded.error && !data;
  useEffect(() => {
    if (!loaded.loading) onAvailable?.(!absent);
  }, [loaded.loading, absent, onAvailable]);

  if (absent) return null;

  const reload = () => {
    setSaved(null);
    setDone(null);
    setRefresh((n) => n + 1);
  };

  const byUid = new Map((data?.members ?? []).map((m) => [m.discordUserId, m]));
  const listedOrder = [...order.all.filter((uid) => byUid.has(uid)), ...(data?.members ?? []).map((m) => m.discordUserId).filter((uid) => !order.all.includes(uid))];
  const needle = fold(filter);
  // A row being typed in, with an error, or just saved stays whatever the search: found by a name and then renamed, it
  // would otherwise leave the list (and the focus) in the middle of typing, or take its 「元に戻す」 with it.
  const held = (uid: string) => uid in drafts || uid in rowErrors || done?.discordUserId === uid;
  const shown = (m: Member) => !needle || held(m.discordUserId) || fold(`${m.name ?? ''} ${m.studentId ?? ''} ${m.loginId}`).includes(needle);
  const firstGroup = listedOrder.filter((uid) => order.unnamed.has(uid)).map((uid) => byUid.get(uid)!);
  const secondGroup = listedOrder.filter((uid) => !order.unnamed.has(uid)).map((uid) => byUid.get(uid)!);
  const visibleFirst = firstGroup.filter(shown);
  const visibleSecond = secondGroup.filter(shown);
  const others = (data?.others ?? []).filter((o) => !needle || held(o.discordUserId) || fold(`${o.name} ${o.studentId ?? ''}`).includes(needle));
  const unnamedNow = (data?.members ?? []).filter((m) => m.name === null).length;
  const remaining = firstGroup.filter((m) => m.name === null).length;
  const disabled = busy !== null || loaded.loading;
  // A name of someone not listed that was just taken out: its section stays (open) to say so, even when it was the last.
  const doneOther = done && !byUid.has(done.discordUserId) ? done : null;

  async function save(discordUserId: string, name: string | null, o: { undo?: Done; queue?: boolean } = {}) {
    if (!data) return;
    const member = byUid.get(discordUserId);
    const before = member ? member.name : (data.others.find((x) => x.discordUserId === discordUserId)?.name ?? null);
    setBusy(discordUserId);
    setRowErrors((e) => without(e, discordUserId));
    try {
      const body: MemberNameSave = { discordUserId, name, expectedVersion: data.version, ...(data.initialUnreadable ? { startEmpty: true } : {}) };
      const result = await api<MemberNamesResponse>('PUT', '/api/member-names', body);
      setSaved(result);
      setDrafts((d) => without(d, discordUserId));
      setDone(o.undo ? { ...o.undo, undone: true } : { discordUserId, before, after: name, undoable: member !== undefined, undone: false });
      if (o.queue && name !== null) {
        // On to the next member of the first group still without a name (Enter, a name, Enter, ...). Its box is on the
        // screen already: the rows of the first group do not move until the list is read again.
        const names = new Map(result.members.map((m) => [m.discordUserId, m.name]));
        const queue = visibleFirst.map((m) => m.discordUserId);
        const at = queue.indexOf(discordUserId);
        const next = [...queue.slice(at + 1), ...queue.slice(0, at)].find((uid) => names.get(uid) === null);
        if (next) inputs.current.get(next)?.focus();
      }
    } catch (error) {
      const failure = toFailure(error);
      if (failure.status === 409) {
        setRowErrors((e) => ({ ...e, [discordUserId]: `${failure.message}（画面は再読み込みしました。入力した名前は残っています。）` }));
        reload();
      } else {
        setRowErrors((e) => ({ ...e, [discordUserId]: failure.message }));
      }
    } finally {
      setBusy(null);
    }
  }

  const row = (m: Member, queue: boolean) => (
    <NameRow
      key={m.discordUserId}
      member={m}
      draft={drafts[m.discordUserId]}
      error={rowErrors[m.discordUserId] ?? null}
      done={done?.discordUserId === m.discordUserId ? done : null}
      busy={busy === m.discordUserId}
      disabled={disabled}
      inputRef={(el) => {
        if (el) inputs.current.set(m.discordUserId, el);
        else inputs.current.delete(m.discordUserId);
      }}
      onDraft={(text) => setDrafts((d) => (text === null ? without(d, m.discordUserId) : { ...d, [m.discordUserId]: text }))}
      onSave={(name) => void save(m.discordUserId, name, { queue })}
      onUndo={() => done && void save(done.discordUserId, done.before, { undo: done })}
    />
  );

  return (
    <section className="admin member-names" aria-labelledby="member-names-title" data-testid="member-names">
      <h3 id="member-names-title">委員の氏名</h3>
      <p className="hint">アプリの画面と Bot には、委員をここの名前で出します（名前が無い人は学籍番号で出ます）。保存するとすぐ効きます。氏名は個人情報なので、この画面はマスター管理者だけが開けます。</p>
      <LoadStatus loader={loaded} what="委員の氏名" compact />
      {data && (
        <>
          <Notices data={data} />
          {unnamedNow > 0 && (
            <p className="status warning" data-testid="member-names-unnamed">
              名前のない委員が {unnamedNow} 人います。アプリでは学籍番号などで出ています。
            </p>
          )}
          <label className="rental-access-search">
            名前・学籍番号で絞り込み
            <input type="search" value={filter} onChange={(e) => setFilter(e.target.value)} />
          </label>
          {data.members.length === 0 && <p className="empty">まだ委員のアカウントがありません。委員が利用登録すると、ここに出ます。</p>}
          {data.members.length > 0 && visibleFirst.length + visibleSecond.length === 0 && <p className="empty">該当する委員がいません。絞り込みを変えてください。</p>}
          {visibleFirst.length > 0 && (
            <>
              <h4 className="member-names-group">{remaining > 0 ? `名前のない委員（あと ${remaining} 人）` : '名前のない委員（全員の名前を保存しました）'}</h4>
              <ul className="rows member-name-list" aria-label="名前のない委員" data-testid="member-names-first">
                {visibleFirst.map((m) => row(m, true))}
              </ul>
            </>
          )}
          {visibleSecond.length > 0 && (
            <>
              <h4 className="member-names-group">{firstGroup.length > 0 ? `名前のある委員（${secondGroup.length} 人）` : `委員（${secondGroup.length} 人）`}</h4>
              <ul className="rows member-name-list" aria-label="名前のある委員" data-testid="member-names-second">
                {visibleSecond.map((m) => row(m, false))}
              </ul>
            </>
          )}
          {data.members.length > 0 && (
            <p className="member-names-reload">
              <button type="button" className="secondary" disabled={busy !== null} onClick={reload}>
                再読み込み
              </button>
              {firstGroup.some((m) => m.name !== null) && <span className="hint">名前を保存した人は、再読み込みすると下の一覧へ移ります。</span>}
            </p>
          )}
          {(data.others.length > 0 || doneOther) && (
            <OthersList
              others={others}
              total={data.others.length}
              done={doneOther}
              errors={rowErrors}
              busy={busy}
              disabled={disabled}
              onRemove={(o) => void save(o.discordUserId, null)}
            />
          )}
          <details className="rental-access-history" data-testid="member-names-history">
            <summary>最近の変更（{data.history.length} 件）</summary>
            {data.history.length ? (
              <ol>
                {data.history.map((h, i) => (
                  <li key={`${h.at}-${i}`}>
                    <strong>
                      {whoOf(h)}：{nameText(h.before)} → {nameText(h.after)}
                    </strong>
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

/** Where the names come from, and why a roster cannot be read. */
function Notices({ data }: { data: MemberNamesResponse }) {
  return (
    <>
      <p className="hint" data-testid="member-names-source">
        今の名簿：
        {data.source === 'saved'
          ? `この画面で保存したもの（${data.updatedAt ? fmtDate(data.updatedAt) : '日時不明'}・${data.updatedByName ?? '不明'}）`
          : 'サーバーの名簿ファイルの初めの値（まだこの画面で保存していません。最初に保存するとき、ファイルの名前をすべてコピーしてから変えます）'}
      </p>
      {data.unreadable && (
        <p className="status error" role="alert" data-testid="member-names-unreadable">
          この画面で保存した名簿を読めません（{data.unreadable}）。いまはサーバーの名簿ファイルの初めの値で名前を出しています。名前を 1 人保存すると、初めの値をコピーした名簿に切り替わります（読めないファイルは別の名前で残ります）。
        </p>
      )}
      {data.initialUnreadable && (
        <p className="status error" role="alert" data-testid="member-names-initial-unreadable">
          サーバーの名簿ファイル（初めの値）を読めません（{data.initialUnreadable}）。いまは誰の名前も出ていません。ここで名前を保存すると、そのファイルは使わず、空の名簿から始めます。
        </p>
      )}
    </>
  );
}

function NameRow({
  member,
  draft,
  error,
  done,
  busy,
  disabled,
  inputRef,
  onDraft,
  onSave,
  onUndo,
}: {
  member: Member;
  draft: string | undefined;
  error: string | null;
  done: Done | null;
  busy: boolean;
  disabled: boolean;
  inputRef: (el: HTMLInputElement | null) => void;
  /** null: back to the saved name. */
  onDraft: (text: string | null) => void;
  /** null: take the name out. */
  onSave: (name: string | null) => void;
  onUndo: () => void;
}) {
  const savedName = member.name ?? '';
  const value = draft ?? savedName;
  const cleaned = cleanMemberName(value);
  const changed = cleaned !== savedName;
  const removing = changed && cleaned === '';
  const problem = changed && !removing ? memberNameProblem(cleaned) : null;
  const canSave = changed && !problem && !disabled;
  const who = whoOf(member);
  const submit = () => {
    if (canSave) onSave(removing ? null : cleaned);
  };
  return (
    <li className={`member-name${changed ? ' changed' : ''}`} data-member={member.discordUserId}>
      <div className="member-name-who">
        <strong>{who}</strong>
        <span className="hint">
          {member.departments.join('・') || '委員'}
          {member.pending ? '・登録の途中' : ''}
        </span>
        <span className="member-name-id">Discord ID {member.discordUserId}</span>
      </div>
      <div className="member-name-edit">
        <div className="member-name-field">
          <label>
            氏名
            <input
              ref={inputRef}
              type="text"
              value={value}
              maxLength={MEMBER_NAME_LIMITS.name}
              autoComplete="off"
              spellCheck={false}
              aria-label={`${who} の氏名`}
              aria-invalid={problem ? true : undefined}
              onChange={(e) => onDraft(e.target.value)}
              onKeyDown={(e) => {
                // A name is typed through the IME: the Enter (or Escape) that ends a conversion is not a save (keyCode 229:
                // Safari, where isComposing is already false), since each Enter here saves at once.
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key === 'Enter') {
                  e.preventDefault();
                  submit();
                } else if (e.key === 'Escape' && draft !== undefined) {
                  e.preventDefault();
                  onDraft(null);
                }
              }}
            />
          </label>
          {/* Out of sight (its place kept, so the box does not move) until the name is changed: a disabled save on every row is noise. */}
          <button type="button" className={removing ? 'secondary' : changed || busy ? undefined : 'member-name-save-idle'} disabled={!canSave} onClick={submit}>
            {busy ? '保存中…' : removing ? '名前を削除' : '保存'}
          </button>
        </div>
        {problem && <p className="field-failed">{problem}</p>}
        {error && (
          <p className="field-failed" role="alert">
            {error}
          </p>
        )}
        {done && (
          <p className="member-name-done" role="status">
            {doneText(done)}
            {done.undoable && !done.undone && (
              <button type="button" className="quiet" disabled={disabled} onClick={onUndo}>
                元に戻す
              </button>
            )}
          </p>
        )}
      </div>
    </li>
  );
}

/** Names in the roster of nobody listed: someone who has not registered, or who left. They can be taken out. */
function OthersList({
  others,
  total,
  done,
  errors,
  busy,
  disabled,
  onRemove,
}: {
  others: Other[];
  total: number;
  done: Done | null;
  errors: Record<string, string>;
  busy: string | null;
  disabled: boolean;
  onRemove: (other: Other) => void;
}) {
  return (
    <details className="member-names-others" data-testid="member-names-others">
      <summary>委員の一覧にいない人の名前（{total} 件）</summary>
      <p className="hint">
        まだ利用登録していない人か、Discord のサーバーを抜けた人の名前です。削除しても、その人が利用登録すれば「名前のない委員」に出るので、そこで入力し直せます。抜けた人の名前を削除すると、年度の切り替えの棚卸しなどでは学籍番号で出ます。
      </p>
      {done && (
        <p className="status ok" role="status">
          {doneText(done)}
        </p>
      )}
      {others.length ? (
        <ul className="rows">
          {others.map((o) => (
            <li key={o.discordUserId} className="member-names-other" data-member={o.discordUserId}>
              <div className="member-name-who">
                <strong>{o.name}</strong>
                <span className="hint">
                  {o.account === 'retired' ? 'サーバーを抜けた人（アカウントは無効）' : 'アカウントなし（まだ利用登録していない）'}
                  {o.studentId ? `・学籍番号 ${o.studentId}` : ''}
                </span>
                <span className="member-name-id">Discord ID {o.discordUserId}</span>
              </div>
              <button type="button" className="secondary" disabled={disabled} onClick={() => onRemove(o)} aria-label={`${o.name} さんの名前を削除`}>
                {busy === o.discordUserId ? '削除中…' : '名前を削除'}
              </button>
              {errors[o.discordUserId] && (
                <p className="field-failed" role="alert">
                  {errors[o.discordUserId]}
                </p>
              )}
            </li>
          ))}
        </ul>
      ) : (
        total > 0 && <p className="empty">該当する名前がありません。絞り込みを変えてください。</p>
      )}
    </details>
  );
}
