import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { ApiFailure, api, fmtDate, fmtListDate, toFailure } from '../../api';
import { useConfirm } from '../../confirm';
import { passkeysSupported } from '../../passkey';
import { reauthFailureMessage, reauthWithPasskey, reauthWithPassword } from '../../reauth';
import { overLimit } from '../../textLimit';
import { useLoader } from '../../useLoader';
import { ImpactNote } from '../ImpactNote';
import { ConfirmForm } from '../ConfirmForm';
import { LoadStatus } from '../LoadStatus';
import { OverLimit } from '../OverLimit';
import { MFA_REQUIRED } from '../../../shared/mfa';
import {
  VAULT_AWAY_MINUTES,
  VAULT_EMAIL,
  VAULT_LIMITS,
  VAULT_REAUTH_REQUIRED,
  VAULT_ROLE_LABELS,
  vaultRoleRank,
  type VaultEntriesResponse,
  type VaultEntryItem,
  type VaultEntryResponse,
  type VaultMembersResponse,
  type VaultMetaResponse,
  type VaultPrintResponse,
  type VaultRevealField,
  type VaultRevealResponse,
  type VaultSectionSummary,
  type VaultSectionsResponse,
} from '../../../shared/vault';
import { VaultSectionTools } from './VaultSectionTools';
import { VaultPrintSheet } from './VaultPrintSheet';
import { VaultSecondFactor } from './VaultSecondFactor';
import { VaultSettings } from './VaultSettings';
import { closeVault, hasOpening, vaultApi } from './vaultApi';
import './vault.css';

// パスワード帳 (2026-11-23, its own tab). One screen: the groups as filters, a search, and the passwords with their copy
// buttons, the most frequent task. Values (passwords, notes) are fetched one at a time on a button, kept in this
// component's state only (never the address, the title, storage or a loader's cache), and dropped when the browser tab
// is hidden (the list stays, 2026-12-31: people go back and forth to paste what they copied) and when the screen locks:
// after as long without use as a typed password is good for (the server's revealMinutes: 60 minutes on the committee's
// server since 2026-11-23, the chair's choice), and when the screen is left. A copied value is cleared from the
// clipboard two minutes later.
//
// With 開くたびに2段階認証 on (2026-12-24, an administrator's setting), each opening asks for the second factor as well:
// coming to this tab, after 閉じる, after the time without use, a reload, and after more than VAULT_AWAY_MINUTES in another
// browser tab (within them the same opening goes on).
//
// Words (2026-11-24, the chair's choice): a section is a グループ on the screen, an entry a パスワード, and the people
// who may open a group are always 見られる人. The API and the code keep section/entry.

const CLIPBOARD_CLEAR_MINUTES = 2;
const CLIPBOARD_CLEAR_MS = CLIPBOARD_CLEAR_MINUTES * 60_000;
const ALL = 'all';

type Revealed = Record<string, Partial<Record<VaultRevealField, string>>>;
type Editing = { mode: 'new' } | { mode: 'edit'; entry: VaultEntryItem } | null;
type Tool = 'members' | 'events' | null;
type CopyField = 'username' | 'email';
/** A line under the toolbar; after a change, it offers to print the group's paper copy again. */
type Notice = { text: string; error: boolean; printSection?: string };
const COPY_LABELS: Record<CopyField, string> = { username: 'ユーザー名', email: '登録メールアドレス' };
/** The list's narrower label for the same field (the form and the paper copy say it in full). */
const LIST_LABELS: Record<CopyField, string> = { username: 'ユーザー名', email: '登録メール' };

// The clipboard is cleared that long after a copy even when the book has closed meanwhile. The timer lives outside the components, and a clear the browser refused because the
// page was not in front is tried again when the page comes back.
let clipboardDue: number | null = null;
let clipboardTimer: number | null = null;
let clipboardWatched = false;
function clearClipboardIfDue(): void {
  if (clipboardDue === null || Date.now() < clipboardDue) return;
  navigator.clipboard.writeText('').then(
    () => {
      clipboardDue = null;
    },
    () => undefined,
  );
}
function scheduleClipboardClear(): void {
  clipboardDue = Date.now() + CLIPBOARD_CLEAR_MS;
  if (clipboardTimer !== null) window.clearTimeout(clipboardTimer);
  clipboardTimer = window.setTimeout(() => {
    clipboardTimer = null;
    clearClipboardIfDue();
  }, CLIPBOARD_CLEAR_MS);
  if (!clipboardWatched) {
    clipboardWatched = true;
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') clearClipboardIfDue();
    });
    window.addEventListener('focus', clearClipboardIfDue);
  }
}

const isReauth = (err: unknown) => err instanceof ApiFailure && err.status === 401 && err.body?.error === VAULT_REAUTH_REQUIRED;
/** The server says the book is not open on this page (開くたびに2段階認証). */
const isUnopened = (err: unknown) => err instanceof ApiFailure && err.status === 403 && err.body?.error === MFA_REQUIRED;
const fold = (s: string) => s.normalize('NFKC').toLowerCase();
const newToken = () => {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return `tok-${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
};
/** A random password: 20 characters from letters and digits without the ones that look alike (l, 1, O, 0). */
export function randomPassword(length = 20): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  const out: string[] = [];
  const bytes = new Uint8Array(1);
  while (out.length < length) {
    crypto.getRandomValues(bytes);
    // Rejection keeps every character equally likely (256 is not a multiple of the alphabet's length).
    if (bytes[0]! < Math.floor(256 / alphabet.length) * alphabet.length) out.push(alphabet[bytes[0]! % alphabet.length]!);
  }
  return out.join('');
}

export function VaultPanel({ active, onAvailable }: { active: boolean; onAvailable?: (available: boolean) => void }) {
  const [metaRefresh, setMetaRefresh] = useState(0);
  const loadMeta = useCallback(
    (signal: AbortSignal) => {
      void metaRefresh;
      return api<VaultMetaResponse>('GET', '/api/vault/meta', undefined, signal);
    },
    [metaRefresh],
  );
  const meta = useLoader(loadMeta);
  const m = meta.data;
  // A server without the password book (404), an error, or a person on no group: no part at all, never an error.
  const absent = meta.error !== null || (!!m && (!m.enabled || !m.canOpen));
  const known = !meta.loading || m !== null;
  useEffect(() => {
    if (known) onAvailable?.(!absent);
  }, [known, absent, onAvailable]);
  const metaChanged = useCallback(() => setMetaRefresh((n) => n + 1), []);
  if (absent || !m) return null;
  // The settings keep their parts mounted: while another part is shown, nothing of the password book is on the page.
  if (!active) return null;
  return <VaultBook meta={m} onMetaChanged={metaChanged} />;
}

type Phase = 'password' | 'factor' | 'open' | 'closed';

function VaultBook({ meta, onMetaChanged }: { meta: VaultMetaResponse; onMetaChanged: () => void }) {
  const [sectionsRefresh, setSectionsRefresh] = useState(0);
  const loadSections = useCallback(
    (signal: AbortSignal) => {
      void sectionsRefresh;
      return api<VaultSectionsResponse>('GET', '/api/vault/sections', undefined, signal);
    },
    [sectionsRefresh],
  );
  const sections = useLoader(loadSections);
  const list = useMemo(() => sections.data?.sections ?? [], [sections.data]);
  const reloadSections = useCallback(() => setSectionsRefresh((n) => n + 1), []);
  // No group yet (an administrator's first visit): the two first steps instead of an empty list.
  const firstRun = sections.data !== null && list.length === 0;

  const required = meta.secondFactor?.required ?? false;
  const [phase, setPhase] = useState<Phase>(meta.freshUntil === null ? 'password' : required ? 'factor' : 'open');
  const [closedWhy, setClosedWhy] = useState('');
  // A new key opens the list afresh: its values start empty every time.
  const [openKey, setOpenKey] = useState(0);
  const [selected, setSelected] = useState<string>(ALL);
  const [tool, setTool] = useState<Tool>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [printing, setPrinting] = useState<VaultPrintResponse | null>(null);
  // The group whose print is being confirmed (its own button, or the one offered after a change).
  const [printAsk, setPrintAsk] = useState<string | null>(null);
  const [freshUntil, setFreshUntil] = useState<string | null>(meta.freshUntil);
  const [seenFresh, setSeenFresh] = useState<string | null>(meta.freshUntil);
  if (seenFresh !== meta.freshUntil) {
    setSeenFresh(meta.freshUntil);
    setFreshUntil(meta.freshUntil);
  }
  /** Until when this opening is good (開くたびに2段階認証), else null. */
  const [openUntil, setOpenUntil] = useState<string | null>(null);
  const [showSettings, setShowSettings] = useState(false);
  // Leaving the password book (another tab of the app, signing out) ends its opening.
  useEffect(() => closeVault, []);

  const byId = useMemo(() => new Map(list.map((s) => [s.id, s])), [list]);
  // A group that went away (removed, or the person was taken off it) falls back to all.
  const current = selected !== ALL && sections.data && !byId.has(selected) ? ALL : selected;
  const section = current === ALL ? null : (byId.get(current) ?? null);

  const askPassword = useCallback(() => {
    setPhase('password');
    setPrinting(null);
    setPrintAsk(null);
    setFreshUntil(null);
    setMessage(null);
    setNotice(null);
  }, []);
  const askFactor = useCallback(() => {
    closeVault();
    setOpenUntil(null);
    setPhase('factor');
    setPrinting(null);
    setPrintAsk(null);
    setMessage(null);
  }, []);
  const fail = useCallback(
    (err: unknown) => {
      if (isReauth(err)) askPassword();
      else if (isUnopened(err)) askFactor();
      else setMessage(toFailure(err).message);
    },
    [askPassword, askFactor],
  );
  const close = useCallback((why: string) => {
    closeVault();
    setPhase('closed');
    setClosedWhy(why);
    setShowSettings(false);
    setPrinting(null);
    setPrintAsk(null);
    setTool((t) => (t === 'events' ? null : t));
  }, []);
  const showList = () => {
    setPhase('open');
    setOpenKey((n) => n + 1);
    setMessage(null);
  };
  /** The password is good: the list, or the second factor first when this opening needs one. */
  const reopen = () => {
    if (required && !hasOpening()) askFactor();
    else showList();
  };
  /** The password was typed (on the lock screen, or inside a form whose window had run out). */
  const reauthed = useCallback(() => {
    onMetaChanged();
    setFreshUntil(new Date(Date.now() + meta.revealMinutes * 60_000).toISOString());
  }, [onMetaChanged, meta.revealMinutes]);
  const donePrinting = useCallback(() => setPrinting(null), []);
  const print = async (s: VaultSectionSummary) => {
    setMessage(null);
    try {
      setPrinting(await vaultApi<VaultPrintResponse>('POST', `/api/vault/sections/${s.id}/print`, {}));
      reloadSections();
    } catch (err) {
      fail(err);
    }
  };
  const askPrint = useCallback((sectionId: string) => {
    setSelected(sectionId);
    setTool(null);
    setPrintAsk(sectionId);
  }, []);
  const created = (id: string, name: string) => {
    reloadSections();
    onMetaChanged();
    setSelected(id);
    setTool(null);
    setNotice(`グループ「${name}」を作成しました。`);
  };
  const entriesChanged = useCallback(() => {
    reloadSections();
    setNotice(null);
  }, [reloadSections]);

  // Both are UTC strings of one form: the earlier one is the smaller.
  const until = freshUntil && openUntil && openUntil < freshUntil ? openUntil : freshUntil;
  const freshLabel = until ? new Date(until).toLocaleTimeString('ja-JP', { timeZone: 'Asia/Tokyo', hour: '2-digit', minute: '2-digit' }) : null;

  return (
    <section className="vault-panel" aria-labelledby="vault-title" data-testid="vault-panel">
      <div className="vault-head">
        <h3 id="vault-title">パスワード帳</h3>
        {phase === 'open' && (
          <div className="vault-head-actions">
            {freshLabel && (
              <span className="hint vault-fresh" data-testid="vault-fresh">
                {freshLabel} まで開いています
              </span>
            )}
            {meta.canAdminister && meta.secondFactor?.available && (
              <button type="button" className="quiet" aria-expanded={showSettings} onClick={() => setShowSettings((v) => !v)} data-testid="vault-settings-open">
                設定
              </button>
            )}
            <button type="button" className="secondary" onClick={() => close('閉じました。')} data-testid="vault-lock">
              閉じる
            </button>
          </div>
        )}
      </div>
      <p className="hint vault-intro">表示・コピー・印刷はすべて記録されます。</p>

      {phase === 'password' ? (
        <VaultReauth
          minutes={meta.revealMinutes}
          factorNext={required}
          onDone={() => {
            reauthed();
            reopen();
          }}
        />
      ) : phase === 'factor' ? (
        <>
          {notice && (
            <p className="status ok" role="status">
              {notice}
            </p>
          )}
          <VaultSecondFactor
            intro="パスワード帳は、開くたびに本人確認が必要です。"
            onOpened={(openedUntil) => {
              setOpenUntil(openedUntil);
              showList();
            }}
            onPassword={askPassword}
          />
        </>
      ) : (
        <>
          {phase === 'open' && showSettings && (
            <VaultSettings
              onChanged={(on) => {
                onMetaChanged();
                setNotice(on ? 'パスワード帳は、開くたびに2段階認証が必要になりました。' : '開くたびの2段階認証をやめました。');
                if (on) askFactor();
                else {
                  closeVault();
                  setOpenUntil(null);
                }
              }}
              onFail={fail}
            />
          )}
          {firstRun ? (
            phase === 'open' &&
            (sections.data?.canAdminister ? (
              <FirstSteps onCreated={created} onFail={fail} />
            ) : (
              <p className="hint">閲覧できるグループがありません。グループを管理する人か権限管理者に依頼してください。</p>
            ))
          ) : (
            <SectionBar
              sections={list}
              selected={current}
              onSelect={(id) => {
                setSelected(id);
                setTool(null);
                setNotice(null);
              }}
            >
              {sections.data?.canAdminister && <NewSection onCreated={created} onFail={fail} />}
            </SectionBar>
          )}
          <LoadStatus loader={sections} what="グループ" compact />
          {section && (
            <VaultSectionTools
              key={section.id}
              section={section}
              open={phase === 'open'}
              canAdminister={meta.canAdminister}
              tool={tool}
              onTool={setTool}
              confirmingPrint={printAsk === section.id}
              onConfirmPrint={(show) => setPrintAsk(show ? section.id : null)}
              onPrint={() => void print(section)}
              onChanged={() => {
                reloadSections();
                onMetaChanged();
              }}
              onRemoved={() => {
                setSelected(ALL);
                reloadSections();
                onMetaChanged();
              }}
              onFail={fail}
            />
          )}
          {notice && (
            <p className="status ok" role="status" data-testid="vault-notice">
              {notice}
            </p>
          )}
          {message && (
            <p className="status error" role="alert">
              {message}
            </p>
          )}
          {phase === 'closed' ? (
            <div className="vault-locked" data-testid="vault-locked">
              <p>{closedWhy}</p>
              <button type="button" onClick={reopen}>
                パスワード帳を開く
              </button>
            </div>
          ) : (
            !firstRun && (
              <OpenBook
                key={openKey}
                idleMinutes={meta.revealMinutes}
                awayMinutes={required ? VAULT_AWAY_MINUTES : null}
                selected={current}
                sections={list}
                byId={byId}
                onClearFilter={() => setSelected(ALL)}
                onFail={fail}
                onClose={close}
                onHidden={donePrinting}
                onChanged={entriesChanged}
                onAskPrint={askPrint}
                onReauthed={reauthed}
                onReopened={setOpenUntil}
              />
            )
          )}
        </>
      )}
      {printing && <VaultPrintSheet data={printing} onDone={donePrinting} />}
    </section>
  );
}

/** The list and its values. Mounted while the book is open; closing it (or losing the password) unmounts it. */
function OpenBook({
  idleMinutes,
  awayMinutes,
  selected,
  sections,
  byId,
  onClearFilter,
  onFail,
  onClose,
  onHidden,
  onChanged,
  onAskPrint,
  onReauthed,
  onReopened,
}: {
  idleMinutes: number;
  /** How long another browser tab may be in front before the book closes (開くたびに2段階認証); null: until the time without use. */
  awayMinutes: number | null;
  selected: string;
  sections: VaultSectionSummary[];
  byId: Map<string, VaultSectionSummary>;
  onClearFilter: () => void;
  onFail: (err: unknown) => void;
  onClose: (why: string) => void;
  /** Another browser tab came to the front: the values outside this list (a paper copy being printed) go too. */
  onHidden: () => void;
  onChanged: () => void;
  onAskPrint: (sectionId: string) => void;
  onReauthed: () => void;
  /** The second factor was passed inside a form: this opening is good until then. */
  onReopened: (until: string) => void;
}) {
  const [refresh, setRefresh] = useState(0);
  const load = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      return vaultApi<VaultEntriesResponse>('GET', '/api/vault/entries', undefined, signal);
    },
    [refresh],
  );
  const loader = useLoader(load);
  const entries = loader.data;
  const reauthNeeded = isReauth(loader.error) || isUnopened(loader.error);
  useEffect(() => {
    if (reauthNeeded) onFail(loader.error);
  }, [reauthNeeded, loader.error, onFail]);

  const [revealed, setRevealed] = useState<Revealed>({});
  const [query, setQuery] = useState('');
  const [editing, setEditing] = useState<Editing>(null);
  const [message, setMessage] = useState<Notice | null>(null);
  // Bumped when the tab is hidden while a form is open: the form puts its new password back to dots.
  const [maskTick, setMaskTick] = useState(0);
  const editingRef = useRef<Editing>(null);
  useEffect(() => {
    editingRef.current = editing;
  }, [editing]);

  // Hidden tab: the values shown go, the new password of a form goes back to dots, and the rest stays (people go to the
  // service's own page to paste what they copied, or to copy its address or ID). As long without use as a typed password
  // is good for, or away for longer than awayMinutes with no form open: close (which drops everything here).
  const rootRef = useRef<HTMLDivElement>(null);
  const lastUse = useRef(0);
  useEffect(() => {
    lastUse.current = Date.now();
    const touch = () => {
      lastUse.current = Date.now();
    };
    let awayUntil: number | null = null;
    let awayTimer: number | undefined;
    const leave = () => onClose(`${awayMinutes} 分以上離れていたため、閉じました。`);
    const hidden = () => {
      window.clearTimeout(awayTimer);
      if (document.visibilityState === 'hidden') {
        setRevealed({});
        setMaskTick((n) => n + 1);
        onHidden();
        if (awayMinutes === null || editingRef.current) return;
        awayUntil = Date.now() + awayMinutes * 60_000;
        awayTimer = window.setTimeout(leave, awayMinutes * 60_000);
        return;
      }
      // The timer alone would not do: a page the browser had put to sleep wakes with its timers late.
      if (awayUntil !== null && Date.now() > awayUntil) leave();
      awayUntil = null;
    };
    const root = rootRef.current;
    root?.addEventListener('pointerdown', touch);
    root?.addEventListener('keydown', touch);
    document.addEventListener('visibilitychange', hidden);
    const idleMs = idleMinutes * 60_000;
    const timer = window.setInterval(() => {
      if (Date.now() - lastUse.current > idleMs) onClose(`${idleMinutes} 分操作が無かったため、非表示にしました。`);
    }, 15_000);
    return () => {
      root?.removeEventListener('pointerdown', touch);
      root?.removeEventListener('keydown', touch);
      document.removeEventListener('visibilitychange', hidden);
      window.clearTimeout(awayTimer);
      window.clearInterval(timer);
    };
  }, [onClose, onHidden, idleMinutes, awayMinutes]);

  const failHere = (err: unknown) => {
    if (isReauth(err) || isUnopened(err)) onFail(err);
    else setMessage({ text: toFailure(err).message, error: true });
  };
  const copyText = async (text: string, what: string, clearLater: boolean) => {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      setMessage({ text: `${what}をコピーできませんでした。「表示」で確認してください。`, error: true });
      return;
    }
    if (!clearLater) {
      setMessage({ text: `${what}をコピーしました。`, error: false });
      return;
    }
    scheduleClipboardClear();
    setMessage({ text: `${what}をコピーしました（${CLIPBOARD_CLEAR_MINUTES} 分後に消去）。`, error: false });
  };
  const reveal = async (entry: VaultEntryItem, field: VaultRevealField, purpose: 'show' | 'copy' | 'edit'): Promise<string | null> => {
    setMessage(null);
    try {
      return (await vaultApi<VaultRevealResponse>('POST', `/api/vault/entries/${entry.id}/reveal`, { field, purpose })).value;
    } catch (err) {
      failHere(err);
      return null;
    }
  };
  const copyPassword = async (entry: VaultEntryItem) => {
    const value = await reveal(entry, 'password', 'copy');
    if (value !== null) await copyText(value, `「${entry.name}」のパスワード`, true);
  };
  const toggleShow = async (entry: VaultEntryItem, field: VaultRevealField) => {
    if (revealed[entry.id]?.[field] !== undefined) {
      setRevealed((r) => ({ ...r, [entry.id]: { ...r[entry.id], [field]: undefined } }));
      return;
    }
    const value = await reveal(entry, field, 'show');
    // Answered after the tab was hidden: not put on the page behind the person's back.
    if (value !== null && document.visibilityState !== 'hidden') setRevealed((r) => ({ ...r, [entry.id]: { ...r[entry.id], [field]: value } }));
  };

  const editable = sections.filter((s) => vaultRoleRank(s.myRole) >= vaultRoleRank('edit'));
  const section = selected === ALL ? null : (byId.get(selected) ?? null);
  const shown = useMemo(() => {
    const terms = fold(query).split(/\s+/).filter(Boolean);
    return (entries?.entries ?? []).filter((e) => {
      if (selected !== ALL && e.sectionId !== selected) return false;
      if (terms.length === 0) return true;
      const text = fold(`${e.name} ${e.purpose} ${e.url} ${e.username} ${e.email} ${byId.get(e.sectionId)?.name ?? ''}`);
      return terms.every((t) => text.includes(t));
    });
  }, [entries, selected, query, byId]);
  // Nothing registered yet: no search, and registering is the one thing to do (the button is the strong one).
  const empty = entries !== null && entries.entries.length === 0;

  return (
    <div ref={rootRef} className="vault-open">
      <div className="vault-toolbar">
        {!empty && (
          <label className="vault-search">
            <span className="sr-only">サイト名・用途・ユーザー名・URL で検索</span>
            <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="サイト名・用途・ユーザー名・URL で検索" data-testid="vault-search" />
          </label>
        )}
        {editable.length > 0 && (
          <button type="button" className={empty ? undefined : 'secondary'} onClick={() => setEditing({ mode: 'new' })} disabled={editing?.mode === 'new'} data-testid="vault-add">
            パスワードを登録
          </button>
        )}
      </div>
      {message && (
        <p className={`status ${message.error ? 'error' : 'ok'}`} role={message.error ? 'alert' : 'status'}>
          {message.text}
          {message.printSection && (
            <>
              {' '}
              <button type="button" className="link-button" onClick={() => onAskPrint(message.printSection!)} data-testid="vault-reprint">
                紙の控えを再印刷
              </button>
            </>
          )}
        </p>
      )}
      {entries && entries.unreadable > 0 && (
        <p className="status error" role="alert">
          開けないパスワードが {entries.unreadable} 件あります。権限管理者に連絡してください。
        </p>
      )}
      {editing && (
        <EntryForm
          key={editing.mode === 'edit' ? editing.entry.id : 'new'}
          editing={editing}
          sections={editable}
          defaultSection={section && vaultRoleRank(section.myRole) >= vaultRoleRank('edit') ? section.id : (editable[0]?.id ?? '')}
          minutes={idleMinutes}
          maskTick={maskTick}
          onRevealNotes={(entry) => reveal(entry, 'notes', 'edit')}
          onDone={(text, sectionId) => {
            setEditing(null);
            setMessage({ text, error: false, printSection: sectionId });
            setRevealed({});
            setRefresh((n) => n + 1);
            onChanged();
          }}
          onCancel={() => setEditing(null)}
          onFail={failHere}
          onReauthed={onReauthed}
          onReopened={onReopened}
        />
      )}
      {!reauthNeeded && <LoadStatus loader={loader} what="パスワード" compact />}
      {entries && (
        <EntryList
          entries={shown}
          total={entries.entries.length}
          filtered={query.trim() !== '' || selected !== ALL}
          showSection={selected === ALL && sections.length > 1}
          sections={byId}
          revealed={revealed}
          onCopyPassword={(e) => void copyPassword(e)}
          onCopyField={(e, field) => void copyText(e[field], `「${e.name}」の${COPY_LABELS[field]}`, false)}
          onToggle={(e, field) => void toggleShow(e, field)}
          onEdit={(e) => setEditing({ mode: 'edit', entry: e })}
          onClear={() => {
            setQuery('');
            onClearFilter();
          }}
          canAdd={editable.length > 0}
        />
      )}
    </div>
  );
}

/** `factorNext`: the second factor is asked after the password (開くたびに2段階認証); a passkey here is both at once. */
function VaultReauth({ minutes, factorNext, onDone }: { minutes: number; factorNext: boolean; onDone: () => void }) {
  const passkey = !!useConfirm()?.passkey && passkeysSupported();
  return (
    <ConfirmForm
      className="vault-reauth"
      testId="vault-reauth"
      submitLabel={factorNext ? '次へ' : 'パスワード帳を開く'}
      intro={
        <p>
          {factorNext
            ? passkey
              ? 'パスキーなら 1 回で開けます。パスワードを入力したときは、続けて2段階認証を行います。'
              : 'ログインのパスワードを入力してください。続けて2段階認証を行います。'
            : `本人確認をすると、${minutes} 分間開きます。`}
        </p>
      }
      onDone={onDone}
    />
  );
}

const isStale = (s: VaultSectionSummary) => s.entryCount > 0 && (s.lastPrintedAt === null || s.changesSincePrint > 0);

function SectionBar({ sections, selected, onSelect, children }: { sections: VaultSectionSummary[]; selected: string; onSelect: (id: string) => void; children?: ReactNode }) {
  if (sections.length === 0) return children ? <div className="vault-sections">{children}</div> : null;
  const total = sections.reduce((n, s) => n + (s.myRole ? s.entryCount : 0), 0);
  return (
    <div className="vault-sections">
      <div className="filter-chips" role="group" aria-label="グループ">
        <button type="button" className="filter-chip" aria-pressed={selected === ALL} onClick={() => onSelect(ALL)}>
          すべて <span className="option-count">{total}</span>
        </button>
        {sections.map((s) => (
          <button key={s.id} type="button" className="filter-chip" aria-pressed={selected === s.id} onClick={() => onSelect(s.id)} data-testid={`vault-section-${s.name}`}>
            {s.name} <span className="option-count">{s.entryCount}</span>
            {isStale(s) && <span className="vault-stale-dot" aria-label="紙の控えが古い" title="紙の控えが古い" />}
          </button>
        ))}
        {children}
      </div>
      {sections.some(isStale) && (
        <p className="hint vault-legend">
          <span className="vault-stale-dot" aria-hidden="true" /> 紙の控えが古いグループ
        </p>
      )}
    </div>
  );
}

/** An administrator's first visit: make a group, then register in it. */
function FirstSteps({ onCreated, onFail }: { onCreated: (id: string, name: string) => void; onFail: (err: unknown) => void }) {
  return (
    <div className="vault-first" data-testid="vault-first">
      <h4>はじめに</h4>
      <ol className="vault-steps">
        <li>
          <p>
            <strong>グループを作成</strong>：システム・会計など、閲覧できる人ごとに分けます。
          </p>
          <NewSection startOpen onCreated={onCreated} onFail={onFail} />
        </li>
        <li className="vault-step-later">
          <p>
            <strong>パスワードを登録</strong>：グループを作成すると登録できます。
          </p>
        </li>
      </ol>
    </div>
  );
}

function NewSection({ startOpen = false, onCreated, onFail }: { startOpen?: boolean; onCreated: (id: string, name: string) => void; onFail: (err: unknown) => void }) {
  const [open, setOpen] = useState(startOpen);
  const [name, setName] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  if (!open) {
    return (
      <button type="button" className="link-button vault-new-section" onClick={() => setOpen(true)} data-testid="vault-new-section">
        ＋ グループを作成
      </button>
    );
  }
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const res = await vaultApi<{ section: VaultSectionSummary }>('POST', '/api/vault/sections', { name, note });
      setOpen(startOpen);
      setName('');
      setNote('');
      onCreated(res.section.id, res.section.name);
    } catch (err) {
      onFail(err);
    } finally {
      setBusy(false);
    }
  };
  const tooLong = overLimit('名前', name.trim(), VAULT_LIMITS.sectionName) !== null || overLimit('説明', note.trim(), VAULT_LIMITS.sectionNote) !== null;
  return (
    <form className="account-form vault-form vault-section-form" onSubmit={submit} data-testid="vault-section-form">
      <label>
        グループの名前
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="例：システム" required data-testid="vault-section-name" />
      </label>
      <OverLimit label="名前" value={name.trim()} max={VAULT_LIMITS.sectionName} />
      <label>
        説明（任意）
        <input value={note} onChange={(e) => setNote(e.target.value)} />
      </label>
      <OverLimit label="説明" value={note.trim()} max={VAULT_LIMITS.sectionNote} />
      <p className="hint">作成した人がこのグループの「管理する」になります。</p>
      <div className="admin-actions">
        <button type="submit" disabled={busy || name.trim() === '' || tooLong} data-testid="vault-section-create">
          {busy ? '作成中…' : '作成'}
        </button>
        {!startOpen && (
          <button type="button" className="secondary" onClick={() => setOpen(false)}>
            キャンセル
          </button>
        )}
      </div>
    </form>
  );
}

function EntryList(props: {
  entries: VaultEntryItem[];
  total: number;
  filtered: boolean;
  showSection: boolean;
  sections: Map<string, VaultSectionSummary>;
  revealed: Revealed;
  onCopyPassword: (e: VaultEntryItem) => void;
  onCopyField: (e: VaultEntryItem, field: CopyField) => void;
  onToggle: (e: VaultEntryItem, field: VaultRevealField) => void;
  onEdit: (e: VaultEntryItem) => void;
  onClear: () => void;
  canAdd: boolean;
}) {
  if (props.total === 0) {
    return <p className="hint">まだパスワードがありません。</p>;
  }
  if (props.entries.length === 0) {
    return (
      <p className="hint">
        一致するパスワードはありません。
        {props.filtered && (
          <button type="button" className="link-button" onClick={props.onClear}>
            条件を解除
          </button>
        )}
      </p>
    );
  }
  return (
    <ul className="vault-list" aria-label="パスワード">
      {props.entries.map((e) => {
        const section = props.sections.get(e.sectionId);
        const canEdit = vaultRoleRank(section?.myRole) >= vaultRoleRank('edit');
        const shown = props.revealed[e.id] ?? {};
        return (
          <li key={e.id} className="vault-item" data-testid="vault-entry">
            <div className="vault-item-head">
              <div className="vault-item-title">
                <p className="vault-item-name">
                  {e.name}
                  {props.showSection && section && <span className="pay-badge vault-item-section">{section.name}</span>}
                </p>
                {(e.purpose || e.url) && (
                  <p className="vault-item-sub">
                    {e.purpose && <span className="vault-item-purpose">{e.purpose}</span>}
                    {/^https?:\/\//i.test(e.url) ? (
                      <a className="vault-item-url" href={e.url} target="_blank" rel="noopener noreferrer">
                        {e.url}
                      </a>
                    ) : (
                      e.url && <span className="vault-item-url">{e.url}</span>
                    )}
                  </p>
                )}
              </div>
              <div className="vault-item-actions">
                {e.hasPassword && (
                  <button type="button" onClick={() => props.onCopyPassword(e)} aria-label={`「${e.name}」のパスワードをコピー`} data-testid="vault-copy">
                    パスワードをコピー
                  </button>
                )}
                {canEdit && (
                  <button type="button" className="secondary" onClick={() => props.onEdit(e)} aria-label={`「${e.name}」を編集`}>
                    編集
                  </button>
                )}
              </div>
            </div>
            <dl className="vault-item-fields">
              {(['username', 'email'] as const).map((field) =>
                e[field] ? (
                  <div key={field} className="vault-item-field">
                    <dt>{LIST_LABELS[field]}</dt>
                    <dd>
                      <code>{e[field]}</code>
                      <button type="button" className="secondary vault-mini" onClick={() => props.onCopyField(e, field)} aria-label={`「${e.name}」の${COPY_LABELS[field]}をコピー`}>
                        コピー
                      </button>
                    </dd>
                  </div>
                ) : null,
              )}
              {e.hasPassword && (
                <div className="vault-item-field">
                  <dt>パスワード</dt>
                  <dd>
                    {shown.password !== undefined ? (
                      <code className="vault-secret" data-testid="vault-shown-password">
                        {shown.password}
                      </code>
                    ) : (
                      <span className="vault-dots" aria-label="伏せてあります">
                        ••••••••
                      </span>
                    )}
                    <button
                      type="button"
                      className="secondary vault-mini"
                      onClick={() => props.onToggle(e, 'password')}
                      aria-label={`「${e.name}」のパスワードを${shown.password !== undefined ? '隠す' : '表示'}`}
                    >
                      {shown.password !== undefined ? '隠す' : '表示'}
                    </button>
                  </dd>
                </div>
              )}
              {e.hasNotes && (
                <div className={`vault-item-field vault-item-notes${shown.notes !== undefined ? ' is-shown' : ''}`}>
                  <dt>メモ</dt>
                  <dd>
                    {shown.notes !== undefined && <span className="vault-notes">{shown.notes}</span>}
                    <button type="button" className="secondary vault-mini" onClick={() => props.onToggle(e, 'notes')} aria-label={`「${e.name}」のメモを${shown.notes !== undefined ? '隠す' : '表示'}`}>
                      {shown.notes !== undefined ? '隠す' : '表示'}
                    </button>
                  </dd>
                </div>
              )}
            </dl>
            <p className="hint vault-item-updated">
              更新 {fmtListDate(e.updatedAt)}（{e.updatedByName}）
            </p>
          </li>
        );
      })}
    </ul>
  );
}

/** Who may see the group a password goes in, by name: the group decides it (there is no list per password). */
function SectionOpeners({ sectionId }: { sectionId: string }) {
  const load = useCallback((signal: AbortSignal) => api<VaultMembersResponse>('GET', `/api/vault/sections/${sectionId}/members`, undefined, signal), [sectionId]);
  const loader = useLoader(load);
  const openers = loader.data?.openers ?? null;
  return (
    <div className="vault-form-openers" data-testid="vault-form-openers">
      {openers === null ? (
        <LoadStatus loader={loader} what="このグループの閲覧できる人" compact />
      ) : openers.length === 0 ? (
        <p>このグループの閲覧できる人はまだいません。</p>
      ) : (
        <p>
          <strong>閲覧できる人（{openers.length} 人）</strong>
          {openers.map((o) => `${o.name}（${VAULT_ROLE_LABELS[o.role]}）`).join('、')}
        </p>
      )}
      <p className="hint">閲覧できる人はグループごとに設定します。</p>
    </div>
  );
}

function EntryForm({
  editing,
  sections,
  defaultSection,
  minutes,
  maskTick,
  onRevealNotes,
  onDone,
  onCancel,
  onFail,
  onReauthed,
  onReopened,
}: {
  editing: NonNullable<Editing>;
  sections: VaultSectionSummary[];
  defaultSection: string;
  /** How long a typed password is good for (said when it has run out while the form was being filled in). */
  minutes: number;
  /** Changes when the tab was hidden: the new password goes back to dots. */
  maskTick: number;
  onRevealNotes: (entry: VaultEntryItem) => Promise<string | null>;
  onDone: (text: string, sectionId: string) => void;
  onCancel: () => void;
  onFail: (err: unknown) => void;
  onReauthed: () => void;
  onReopened: (until: string) => void;
}) {
  const entry = editing.mode === 'edit' ? editing.entry : null;
  const [sectionId, setSectionId] = useState(entry?.sectionId ?? defaultSection);
  const [name, setName] = useState(entry?.name ?? '');
  const [purpose, setPurpose] = useState(entry?.purpose ?? '');
  const [url, setUrl] = useState(entry?.url ?? '');
  const [username, setUsername] = useState(entry?.username ?? '');
  const [email, setEmail] = useState(entry?.email ?? '');
  // On a change, the password and the note stay as they are unless the person chooses to replace them.
  const [changePassword, setChangePassword] = useState(entry === null);
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [seenMask, setSeenMask] = useState(maskTick);
  if (seenMask !== maskTick) {
    setSeenMask(maskTick);
    setShowPassword(false);
  }
  const emailWrong = email.trim() !== '' && !VAULT_EMAIL.test(email.trim());
  const [notes, setNotes] = useState<string | null>(entry === null ? '' : null);
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  // The typed password ran out while the form was filled in: it is asked for here, and the save goes on with the form
  // as it is (the lock screen would have dropped the form).
  const [reauth, setReauth] = useState(false);
  const [reauthPassword, setReauthPassword] = useState('');
  const [reauthError, setReauthError] = useState<string | null>(null);
  const reauthPasskey = !!useConfirm()?.passkey && passkeysSupported();
  // The same for this opening of the book (開くたびに2段階認証): the second factor is asked for under the form.
  const [reopening, setReopening] = useState(false);
  const token = useRef(newToken());
  // The form opens above the list: bring it into view (an 編集 pressed far down the list would leave it off screen).
  const formRef = useRef<HTMLFormElement>(null);
  useEffect(() => {
    const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    formRef.current?.scrollIntoView({ block: 'nearest', behavior: reduce ? 'auto' : 'smooth' });
  }, []);

  const save = async (withPasskey = false) => {
    setBusy(true);
    try {
      if (reauth) {
        try {
          await (withPasskey ? reauthWithPasskey() : reauthWithPassword(reauthPassword));
        } catch (err) {
          setReauthError(reauthFailureMessage(err));
          return;
        }
        setReauth(false);
        setReauthPassword('');
        setReauthError(null);
        onReauthed();
      }
      if (entry) {
        await vaultApi<VaultEntryResponse>('PUT', `/api/vault/entries/${entry.id}`, { sectionId, name, purpose, url, username, email, password: changePassword ? password : null, notes, expectedVersion: entry.version });
        onDone(`「${name.trim()}」を保存しました。紙の控えを再印刷してください。`, sectionId);
      } else {
        await vaultApi<VaultEntryResponse>('POST', '/api/vault/entries', { sectionId, name, purpose, url, username, email, password, notes: notes ?? '', clientToken: token.current });
        onDone(`「${name.trim()}」を登録しました。紙の控えを再印刷してください。`, sectionId);
      }
    } catch (err) {
      if (isReauth(err)) {
        setReauth(true);
        setReauthError(null);
      } else if (isUnopened(err)) setReopening(true);
      else onFail(err);
    } finally {
      setBusy(false);
    }
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void save();
  };
  const remove = async () => {
    if (!entry) return;
    setBusy(true);
    try {
      await vaultApi('DELETE', `/api/vault/entries/${entry.id}?expectedVersion=${entry.version}`);
      onDone(`「${entry.name}」を削除しました。紙の控えを再印刷してください。`, entry.sectionId);
    } catch (err) {
      onFail(err);
    } finally {
      setBusy(false);
    }
  };
  const editNotes = async () => {
    if (!entry) return;
    const value = await onRevealNotes(entry);
    if (value !== null) setNotes(value);
  };
  const oneGroup = sections.length === 1 && sections[0]!.id === sectionId;
  const saveLabel = entry ? '保存' : '登録';
  const tooLong =
    name.trim().length > VAULT_LIMITS.entryName ||
    url.trim().length > VAULT_LIMITS.url ||
    username.trim().length > VAULT_LIMITS.username ||
    email.trim().length > VAULT_LIMITS.email ||
    (changePassword && password.length > VAULT_LIMITS.password) ||
    (notes ?? '').length > VAULT_LIMITS.notes ||
    purpose.trim().length > VAULT_LIMITS.purpose;

  const form = (
    <form ref={formRef} className="account-form vault-form" onSubmit={submit} aria-label={entry ? `「${entry.name}」を編集` : 'パスワードを登録'} data-testid="vault-form">
      <h4>{entry ? `「${entry.name}」を編集` : 'パスワードを登録'}</h4>
      <label>
        サイト名
        <input value={name} onChange={(e) => setName(e.target.value)} required data-testid="vault-form-name" />
      </label>
      <OverLimit label="サイト名" value={name.trim()} max={VAULT_LIMITS.entryName} />
      <label>
        URL（任意）
        <input value={url} onChange={(e) => setUrl(e.target.value)} inputMode="url" placeholder="https://" />
      </label>
      <OverLimit label="URL" value={url.trim()} max={VAULT_LIMITS.url} />
      <label>
        ユーザー名（任意）
        <input value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="off" autoCapitalize="off" spellCheck={false} data-testid="vault-form-username" />
      </label>
      <OverLimit label="ユーザー名" value={username.trim()} max={VAULT_LIMITS.username} />
      <label>
        登録メールアドレス（任意）
        <input
          type="text"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          inputMode="email"
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          aria-invalid={emailWrong || undefined}
          aria-describedby={emailWrong ? 'vault-form-email-error' : undefined}
          data-testid="vault-form-email"
        />
        {emailWrong && (
          <span className="field-error" id="vault-form-email-error">
            メールアドレスの形式で入力してください。
          </span>
        )}
      </label>
      <OverLimit label="登録メールアドレス" value={email.trim()} max={VAULT_LIMITS.email} />
      {changePassword ? (
        <div className="vault-password-field">
          <label htmlFor="vault-form-password">パスワード{entry ? '（新しい値）' : ''}</label>
          <div className="vault-password-row">
            {/* A text field shown as dots (not type=password): the browser must not offer to save a committee account's
                password into a member's own browser and its sync. */}
            <input
              id="vault-form-password"
              type="text"
              className={showPassword ? undefined : 'vault-masked'}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete="off"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              data-1p-ignore="true"
              data-lpignore="true"
              data-testid="vault-form-password"
            />
            <button type="button" className="secondary" aria-pressed={showPassword} onClick={() => setShowPassword((v) => !v)}>
              {showPassword ? '隠す' : '見る'}
            </button>
            <button
              type="button"
              className="secondary"
              onClick={() => {
                setPassword(randomPassword());
                setShowPassword(true);
              }}
            >
              ランダムに生成
            </button>
          </div>
          <OverLimit label="パスワード" value={password} max={VAULT_LIMITS.password} />
        </div>
      ) : (
        <p className="vault-keep">
          パスワードは今のままです。{' '}
          <button type="button" className="link-button" onClick={() => setChangePassword(true)}>
            パスワードを変更
          </button>
        </p>
      )}
      {notes === null ? (
        <p className="vault-keep">
          {entry?.hasNotes ? 'メモは今のままです。' : 'メモはありません。'}{' '}
          <button type="button" className="link-button" onClick={() => (entry?.hasNotes ? void editNotes() : setNotes(''))}>
            {entry?.hasNotes ? 'メモを編集' : 'メモを追加'}
          </button>
        </p>
      ) : (
        <>
          <label>
            メモ（予備コード・連絡先など。任意）
            <textarea value={notes} onChange={(e) => setNotes(e.target.value)} rows={3} data-testid="vault-form-notes" />
          </label>
          <OverLimit label="メモ" value={notes} max={VAULT_LIMITS.notes} />
        </>
      )}
      <label>
        用途（任意）
        <input value={purpose} onChange={(e) => setPurpose(e.target.value)} placeholder="例：協賛企業への請求書の送付" data-testid="vault-form-purpose" />
      </label>
      <OverLimit label="用途" value={purpose.trim()} max={VAULT_LIMITS.purpose} />
      <div className="vault-form-group">
        {oneGroup ? (
          <p className="vault-form-group-one" data-testid="vault-form-section-one">
            入れるグループ <strong>{sections[0]!.name}</strong>
          </p>
        ) : (
          <label>
            入れるグループ
            <select value={sectionId} onChange={(e) => setSectionId(e.target.value)} required data-testid="vault-form-section">
              {sections.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </label>
        )}
        {sectionId && <SectionOpeners key={sectionId} sectionId={sectionId} />}
      </div>
      {reauth && (
        <div className="status warning vault-form-reauth" role="group" aria-label="本人確認" data-testid="vault-form-reauth">
          <p>
            {minutes} 分が過ぎました。{reauthPasskey ? 'パスキーを使うか、ログインのパスワードを入力すると' : 'ログインのパスワードを入力すると'}
            {saveLabel}します（入力内容は消えません）。
          </p>
          {reauthPasskey && (
            <button type="button" className="secondary" onClick={() => void save(true)} disabled={busy || tooLong} data-testid="vault-form-reauth-passkey">
              パスキーで確認して{saveLabel}
            </button>
          )}
          <label>
            ログインのパスワード
            {/* Dots without type=password, as above: this form also holds a committee account's user name. */}
            <input
              type="text"
              className="vault-masked"
              value={reauthPassword}
              onChange={(e) => setReauthPassword(e.target.value)}
              autoComplete="off"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              data-1p-ignore="true"
              data-lpignore="true"
              aria-invalid={reauthError ? true : undefined}
              aria-describedby={reauthError ? 'vault-form-reauth-error' : undefined}
              required
              autoFocus
              data-testid="vault-form-reauth-password"
            />
          </label>
          {reauthError && (
            <span className="field-error" id="vault-form-reauth-error">
              {reauthError}
            </span>
          )}
        </div>
      )}
      <div className="admin-actions">
        <button type="submit" disabled={busy || reopening || name.trim() === '' || sectionId === '' || emailWrong || tooLong || (reauth && reauthPassword === '')} data-testid="vault-form-save">
          {busy ? (entry ? '保存中…' : '登録中…') : saveLabel}
        </button>
        <button type="button" className="secondary" onClick={onCancel} disabled={busy}>
          キャンセル
        </button>
      </div>
      {entry && (
        <div className="vault-danger">
          {confirmDelete ? (
            <div role="group" aria-label="削除の確認">
              <ImpactNote affects={`このグループを開ける全員（「${entry.name}」の ID・パスワード・メモが見られなくなります）`} undo="元に戻せません。必要になったら、もう一度登録します。" />
              <div className="admin-actions">
                <button type="button" className="danger" onClick={() => void remove()} disabled={busy}>
                  削除
                </button>
                <button type="button" className="secondary" onClick={() => setConfirmDelete(false)}>
                  キャンセル
                </button>
              </div>
            </div>
          ) : (
            <button type="button" className="secondary major" onClick={() => setConfirmDelete(true)}>
              「{entry.name}」を削除
            </button>
          )}
          <p className="hint">最終更新 {fmtDate(entry.updatedAt)}（{entry.updatedByName}）</p>
        </div>
      )}
    </form>
  );
  return (
    <>
      {form}
      {reopening && (
        // Beside the form, not in it: the second factor has a form of its own.
        <div className="vault-form vault-form-factor">
          <VaultSecondFactor
            intro={`開いてから ${minutes} 分が過ぎました。本人確認をすると${saveLabel}します（入力内容は消えません）。`}
            onOpened={(until) => {
              setReopening(false);
              onReopened(until);
              void save();
            }}
            onPassword={() => {
              setReopening(false);
              setReauth(true);
              setReauthError(null);
            }}
          />
        </div>
      )}
    </>
  );
}
