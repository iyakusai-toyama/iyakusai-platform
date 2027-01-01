import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { ReceiptView, ThreadDetailResponse } from '../../shared/api';
import type { BatchDetail } from '../../shared/connect';
import type { MailApprovalDetail, MailPrivateSend, MailScheduledResponse, MailSendOptions, MailSendResponse } from '../../shared/mailbox';
import type { MailDraftContent, MailDraftReply, MailDraftView } from '../../shared/mailDrafts';
import { botReplyRequest, type BotReplyRequest, type DraftToSend } from '../../shared/mailHandoff';
import { api, ApiFailure, toFailure } from '../api';
import { batchNoteText, MailCompose, MOCK_SENT_NOTE, newDraft, replyDraft, resubmitBatchDraft, resubmitDraft, resubmitTitle, scheduledNoteText, sentNoteText, submittedNoteText, type ComposeDraft, type ComposeMode, type ComposeSnapshot } from './MailCompose';
import { MailIcon } from './MailIcons';
import { savedReplyNotice, signatureTexts, withoutSignature } from './mailDrafts';

// The compose window (2026-12-04, docs/ui-guidelines.md §12): new mail is written in a window at the bottom right, like
// Gmail, so the mail being answered or looked up stays readable beside it; it stays open while the person opens other
// mail or other tabs (it lives above every screen of the app). On a phone it fills the screen and folds into a bar.
// What is written is kept as a draft on the server (shared/mailDrafts.ts) a moment after each change, and when the
// window is closed; files are not kept in a draft (their names are). One window at a time: opening another mail keeps
// the one being written as a draft first. A returned request (差し戻し) opens here too, without a draft (the request
// itself keeps it). A server without drafts: the text stays in memory and closing it asks first.
// Replies are written here too (2026-12-07; before, under the thread, which scrolled the mail answered away): the
// draft keeps which message it answers, and the Bot's draft form gets that message (read again when a draft opens).
// The window belongs to the person who writes (2026-12-16): signing out, a session that ended, or another person
// signed in on the same tab closes it and its line at once, without saving (the sign-in screen is the app's own, so
// the window outlived a sign-out and came back to the next person, who saved it as their own draft).
// A mail in 個人情報送信モード (2026-12-31, docs/mail-private.md) is never saved: turning the mode on deletes the draft saved so
// far, the text stays in this window's memory, and closing it asks first. Turning the mode off saves it as before.

/** What the screens around the window give it, once they know the person. */
export interface ComposeDockHost {
  /** Who writes: when this changes (or the host goes, signed out), the window and its line close unsaved. */
  userId: string;
  /**
   * What this person can send: null on screens that do not read it (the window then keeps the last it was given, so
   * it stays open over every tab) and when they cannot send (no new window opens).
   */
  options: MailSendOptions | null;
  openThread: (threadId: string, note: string) => void;
  openApproval: (id: string) => void;
  /** 送信箱, where the record of a mail in 個人情報送信モード is. */
  openSent: () => void;
  /** A mail was sent or an approval asked for: the lists read again. */
  onChanged: () => void;
}

export interface ComposeDockControl {
  openNew: (o?: { mailboxId?: string | null; to?: string; botDraft?: DraftToSend }) => void;
  /** A reply to one message; askBot: from 「Bot に返信の草案を頼む」 (the draft form opens at 要件). */
  openReply: (o: { receipt: ReceiptView; mode: 'reply' | 'replyAll'; askBot?: boolean }) => void;
  openResubmit: (detail: MailApprovalDetail) => void;
  /** A returned 差し込み送信 (2026-12-31): the form opens with its rows. */
  openBatchResubmit: (detail: BatchDetail) => void;
  openDraft: (id: string) => void;
  /** A draft deleted from the drafts list: the window closes if it holds it. */
  forgetDraft: (id: string) => void;
  setHost: (host: ComposeDockHost | null) => void;
  /** A mail is being written (the window is open or folded). */
  active: boolean;
  /** The draft the window holds, if it was saved. */
  draftId: string | null;
  /** Changes whenever a draft was made, deleted or sent (the drafts list and its count read again). */
  draftsTick: number;
}

const DockContext = createContext<ComposeDockControl | null>(null);

export function useComposeDock(): ComposeDockControl {
  const control = useContext(DockContext);
  if (!control) throw new Error('useComposeDock outside ComposeDockRoot');
  return control;
}

interface Session {
  key: number;
  initial: ComposeDraft;
  token: string;
  botDraft: boolean;
  resubmit: (ReturnType<typeof resubmitDraft> & { id: string }) | null;
  replyDue: string;
  dueSentence: boolean | undefined;
  note: string | undefined;
  /** The time to send it at, as typed (2026-12-31). */
  sendAt?: string;
  /** The files attached when the draft was saved (not kept): said so they can be attached again. */
  savedFiles: { filename: string; size: number }[];
  /** The table a 差し込み送信 was written for when the draft was saved (its rows are not kept): said so it can be read again. */
  savedTable?: { source: string; rows: number };
  /** Kept as a draft even before it is changed (元に戻す after 破棄); otherwise an untouched window keeps nothing. */
  keepAsIs?: boolean;
  mode: ComposeMode;
  /** A reply: the message answered, and (when its text could be read) what the Bot's draft form is given. */
  reply: (Omit<MailDraftReply, 'markDone'> & { request: BotReplyRequest | null }) | null;
  /** Opened from 「Bot に返信の草案を頼む」: the draft form opens, and takes the keyboard. */
  askBot: boolean;
  /** A reply opened from its draft: whether its thread is set to 「完了」 when sent, as it was left. */
  markDone?: boolean;
  /** 個人情報送信モード from the start: a returned request of it, or 元に戻す after 破棄 (never from a draft). */
  privateSend?: MailPrivateSend | null;
}

/** private: 個人情報送信モード, nothing is saved; `left`: the draft saved before could not be deleted (why). */
type SaveState = { kind: 'idle' } | { kind: 'saving' } | { kind: 'saved'; at: string } | { kind: 'error'; text: string } | { kind: 'conflict'; version: number } | { kind: 'off' } | { kind: 'private'; left?: string };
type View = 'open' | 'min' | 'max';
interface Notice {
  text: string;
  action?: { label: string; run: () => void };
}

/** Saved a moment after the last change (and at once when the window is closed or another mail opens). */
const SAVE_AFTER_MS = 1500;
const NOTICE_MS = 12_000;
/** Said when a mail is kept as a draft, about what a draft does not keep. */
const notKept = (snap: ComposeSnapshot | null) => `${snap && snap.files.length > 0 ? '添付ファイルは下書きに残りません。' : ''}${snap?.table ? '読み込んだシートの行は下書きに残りません。' : ''}`;
const newToken = () => crypto.randomUUID().replace(/-/g, '');
const hhmm = (iso: string) => new Date(iso).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Tokyo' });
const fmtSize = (bytes: number) => (bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`);

/** The draft was a 差し込み送信, and neither its table was read again nor other recipients typed since. */
const missingTable = (snap: ComposeSnapshot, s: Session) => (snap.table || snap.draft.to !== s.initial.to ? null : (s.savedTable ?? null));
/** The table of the mail, or the one its draft was saved with. */
const tableOf = (snap: ComposeSnapshot, s: Session) => snap.table ?? missingTable(snap, s);

function contentOf(snap: ComposeSnapshot, s: Session, token: string): MailDraftContent {
  const table = tableOf(snap, s);
  return {
    mailboxId: snap.draft.mailboxId,
    to: snap.draft.to,
    cc: snap.draft.cc,
    bcc: snap.draft.bcc,
    replyTo: snap.draft.replyTo ?? '',
    subject: snap.draft.subject,
    body: snap.draft.body,
    replyDue: snap.replyDue,
    dueSentence: snap.dueSentence,
    note: snap.note,
    ...(snap.sendAt ? { sendAt: snap.sendAt } : {}),
    clientToken: token,
    // Until a file is attached again, the names saved before stay as the reminder.
    attachments: snap.files.length > 0 ? snap.files : s.savedFiles,
    ...(table ? { table } : {}),
    ...(s.reply ? { reply: { receiptId: s.reply.receiptId, threadId: s.reply.threadId, mode: s.reply.mode, markDone: snap.markDone } } : {}),
  };
}

/** What the window holds, to tell whether anything was written since it opened (startJson): the draft's content and the memo of 個人情報送信モード. */
function heldJson(snap: ComposeSnapshot, s: Session, token: string): string {
  return JSON.stringify([contentOf(snap, s, token), snap.privately ? snap.memo.trim() : '', ...(s.resubmit ? [snap.privately] : [])]);
}

/**
 * A saved draft's content as the form's start (a From no longer allowed falls back to the first, and says so). A reply
 * answers its message again; `answered` is that message when it could be read (the quote the Bot's draft keeps under
 * it, the group's own address to warn about, and the text the Bot's draft form is given).
 */
function fromContent(options: MailSendOptions, c: MailDraftContent, answered: ReceiptView | null = null): Omit<Session, 'key'> {
  const allowed = options.from.some((f) => f.mailboxId === c.mailboxId);
  const again = c.reply && answered ? replyDraft(options, answered, c.reply.mode) : null;
  const notice = [
    ...(allowed ? [] : ['下書きを書いたときの差出人からは、今は送信できません。差出人を選び直してください。']),
    // Who could not be read of the mail answered (2027-01-01).
    ...(again?.unread ? [savedReplyNotice(again, c.to) ?? ''] : []),
  ].join('');
  const initial: ComposeDraft = {
    mailboxId: allowed ? c.mailboxId : newDraft(options).mailboxId,
    to: c.to,
    cc: c.cc,
    bcc: c.bcc,
    replyTo: c.replyTo,
    subject: c.subject,
    body: c.body,
    replyToReceiptId: c.reply?.receiptId ?? null,
    ...(again?.quote ? { quote: again.quote } : {}),
    ...(again?.viaGroupAddress ? { viaGroupAddress: again.viaGroupAddress } : {}),
    ...(again?.unread ? { unread: again.unread } : {}),
    ...(notice ? { notice } : {}),
  };
  return {
    initial,
    token: c.clientToken,
    botDraft: true,
    resubmit: null,
    replyDue: c.replyDue,
    dueSentence: c.dueSentence,
    note: c.note,
    ...(c.sendAt ? { sendAt: c.sendAt } : {}),
    ...(c.table ? { savedTable: c.table } : {}),
    savedFiles: c.attachments,
    mode: c.reply?.mode ?? 'new',
    reply: c.reply ? { receiptId: c.reply.receiptId, threadId: c.reply.threadId, mode: c.reply.mode, request: answered ? botReplyRequest(answered) : null } : null,
    ...(c.reply?.markDone !== undefined ? { markDone: c.reply.markDone } : {}),
    askBot: false,
  };
}

/** The message a reply draft answers, read again from its thread; null when it cannot be read (the reply still goes). */
async function answeredMessage(reply: MailDraftReply | undefined): Promise<ReceiptView | null> {
  if (!reply) return null;
  try {
    const thread = await api<ThreadDetailResponse>('GET', `/api/threads/${encodeURIComponent(reply.threadId)}`);
    return thread.receipts.find((r) => r.receiptId === reply.receiptId) ?? null;
  } catch {
    return null;
  }
}

/**
 * After the window closes, the keyboard goes back to what opened it (「メールを送信」, 「返信」 under the message) when it
 * is still on the screen, else to 「メールを送信」 when that is.
 */
function focusComposeButton(opener: HTMLElement | null = null): void {
  window.requestAnimationFrame(() => {
    if (opener && opener.isConnected && opener.offsetParent !== null && !opener.closest('[data-testid="compose-dock"]')) {
      opener.focus();
      return;
    }
    const buttons = document.querySelectorAll<HTMLElement>('[data-testid="compose-new"], [data-testid="compose-new-list"]');
    Array.from(buttons)
      .find((b) => b.offsetParent !== null)
      ?.focus();
  });
}

/** What has the keyboard when a mail is opened (to give it back when the window closes). */
function activeElement(): HTMLElement | null {
  const el = document.activeElement;
  return el instanceof HTMLElement && el !== document.body ? el : null;
}

/** The first field to write in: To when it is empty, else the subject, else the body at its start (above a reply's quote). */
function focusFirstField(s: Session): void {
  window.requestAnimationFrame(() => {
    if (!s.initial.to.trim()) return document.getElementById('dock-to')?.focus();
    if (!s.initial.subject.trim()) return document.getElementById('dock-subject')?.focus();
    const body = document.getElementById('dock-body');
    if (!(body instanceof HTMLTextAreaElement)) return;
    body.focus({ preventScroll: true });
    body.setSelectionRange(0, 0);
    body.scrollTop = 0;
  });
}

/** Nothing written yet: only the signature the form starts with (or another of the person's, switched to, 2026-12-07). */
function isEmpty(snap: ComposeSnapshot | null, s: Session, options: MailSendOptions | null): boolean {
  if (!snap) return true;
  const d = snap.draft;
  const sigs = options ? signatureTexts(options, d.mailboxId) : [];
  const sameBody = d.body.trim() === s.initial.body.trim() || withoutSignature(d.body, sigs).trim() === withoutSignature(s.initial.body, sigs).trim();
  const noMemo = !snap.privately || !snap.memo.trim();
  return !d.to.trim() && !d.cc.trim() && !d.bcc.trim() && !(d.replyTo ?? '').trim() && !d.subject.trim() && sameBody && !snap.note.trim() && !snap.replyDue && !snap.sendAt && !snap.table && noMemo && snap.files.length === 0;
}

export function ComposeDockRoot({ children }: { children: ReactNode }) {
  const [host, setHostState] = useState<ComposeDockHost | null>(null);
  const hostRef = useRef<ComposeDockHost | null>(null);
  const [knownOptions, setKnownOptions] = useState<MailSendOptions | null>(null);
  // The same, for the callbacks (which signatures count as "nothing written").
  const optionsRef = useRef<MailSendOptions | null>(null);
  const [session, setSession] = useState<Session | null>(null);
  const sessionRef = useRef<Session | null>(null);
  const [view, setView] = useState<View>('open');
  const [save, setSave] = useState<SaveState>({ kind: 'idle' });
  const [subject, setSubject] = useState('');
  const [hasFiles, setHasFiles] = useState(false);
  // The draft was a 差し込み送信, and its table has not been read again.
  const [tableGone, setTableGone] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [draftsTick, setDraftsTick] = useState(0);
  const [draftId, setDraftId] = useState<string | null>(null);
  // The send token of the mail being written: a new one when its draft was sent or discarded elsewhere.
  const [token, setToken] = useState('');
  const tokenRef = useRef('');
  const [renewed, setRenewed] = useState(false);
  const keyRef = useRef(0);
  const snapshot = useRef<ComposeSnapshot | null>(null);
  // Whether the form was last heard to be in 個人情報送信モード (the change is what deletes the saved draft).
  const privateRef = useRef(false);
  // What the form held when it opened (its first report): a returned request left unchanged needs no question.
  const startJson = useRef<string | null>(null);
  const draftIdRef = useRef<string | null>(null);
  const version = useRef<number | null>(null);
  const savedJson = useRef<string | null>(null);
  const timer = useRef<number | null>(null);
  const inflight = useRef<Promise<boolean> | null>(null);
  // Null: not known yet (the first save says); false: the server has no drafts.
  const supported = useRef<boolean | null>(null);
  // What opened the window (「返信」 under a message, 「メールを送信」): the keyboard goes back there when it closes.
  const opener = useRef<HTMLElement | null>(null);
  const giveBackFocus = useCallback(() => focusComposeButton(opener.current), []);
  // Who the window and its line belong to (the host's person; null: signed out). A mail opened after a wait (a draft
  // read, a save) opens only for the person who asked.
  const ownerRef = useRef<string | null>(null);

  const stopTimer = () => {
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = null;
  };

  const notify = useCallback((n: Notice | null) => setNotice(n), []);
  useEffect(() => {
    if (!notice) return;
    const t = window.setTimeout(() => setNotice(null), NOTICE_MS);
    return () => window.clearTimeout(t);
  }, [notice]);

  const setDraft = (id: string | null, v: number | null) => {
    draftIdRef.current = id;
    version.current = v;
    setDraftId(id);
  };

  const begin = useCallback((s: Session, saved: { id: string; version: number; json: string } | null) => {
    stopTimer();
    sessionRef.current = s;
    snapshot.current = null;
    privateRef.current = false;
    startJson.current = null;
    tokenRef.current = s.token;
    setToken(s.token);
    setRenewed(false);
    savedJson.current = saved?.json ?? null;
    setDraft(saved?.id ?? null, saved?.version ?? null);
    setSave(saved ? { kind: 'idle' } : supported.current === false && !s.resubmit ? { kind: 'off' } : { kind: 'idle' });
    setSubject(s.initial.subject);
    setHasFiles(false);
    setTableGone(!!s.savedTable);
    setSession(s);
    setView('open');
    // The Bot's draft form takes the keyboard itself (at 要件) when it was asked for.
    if (!s.askBot) focusFirstField(s);
  }, []);

  const end = useCallback(() => {
    stopTimer();
    sessionRef.current = null;
    snapshot.current = null;
    savedJson.current = null;
    setDraft(null, null);
    setSession(null);
    setSave({ kind: 'idle' });
    setView('open');
  }, []);

  /**
   * The person changed (signed out, the session ended, another person signed in): the window closes at once, without
   * saving or asking, and its line goes (元に戻す holds the mail). After a sign-out nothing can be saved, and saved in
   * the next person's name it would be theirs; what was saved stays in the drafts of the person who wrote it.
   */
  const setHost = useCallback(
    (next: ComposeDockHost | null) => {
      const owner = next?.userId ?? null;
      if (owner !== ownerRef.current) {
        ownerRef.current = owner;
        if (sessionRef.current) end();
        setNotice(null);
        opener.current = null;
        optionsRef.current = null;
        setKnownOptions(null);
      }
      hostRef.current = next;
      setHostState(next);
      if (next?.options) {
        optionsRef.current = next.options;
        setKnownOptions(next.options);
      }
    },
    [end],
  );

  /** Saves what the window holds when it changed; true when it is kept (or there was nothing to keep). */
  const saveNow = useCallback(async (): Promise<boolean> => {
    stopTimer();
    while (inflight.current) await inflight.current;
    const s = sessionRef.current;
    const snap = snapshot.current;
    if (!s || !snap || s.resubmit || snap.privately) return false;
    if (supported.current === false) return false;
    let content = contentOf(snap, s, tokenRef.current);
    let json = JSON.stringify(content);
    if (json === savedJson.current) return true;
    if (!draftIdRef.current && (isEmpty(snap, s, optionsRef.current) || (heldJson(snap, s, tokenRef.current) === startJson.current && !s.keepAsIs))) return true;
    const run = (async () => {
      setSave({ kind: 'saving' });
      const firstSave = !draftIdRef.current;
      try {
        let saved: MailDraftView;
        if (draftIdRef.current) {
          try {
            saved = await api<MailDraftView>('PUT', `/api/mail/drafts/${draftIdRef.current}`, { expectedVersion: version.current, content });
          } catch (err) {
            if (!(err instanceof ApiFailure && err.status === 404)) throw err;
            // Sent or discarded elsewhere (another tab or device): kept again as a new draft with a new send token,
            // so sending it is a new mail (the old token only answers the first send).
            tokenRef.current = newToken();
            setToken(tokenRef.current);
            setRenewed(true);
            content = contentOf(snap, s, tokenRef.current);
            json = JSON.stringify(content);
            saved = await api<MailDraftView>('POST', '/api/mail/drafts', { content });
          }
        } else {
          saved = await api<MailDraftView>('POST', '/api/mail/drafts', { content });
        }
        supported.current = true;
        if (sessionRef.current !== s) return true;
        setDraft(saved.id, saved.version);
        savedJson.current = json;
        setSave({ kind: 'saved', at: saved.updatedAt });
        if (firstSave || saved.version === 1) setDraftsTick((n) => n + 1);
        return true;
      } catch (err) {
        const failure = toFailure(err);
        if (sessionRef.current !== s) return false;
        if (failure.status === 404 && !draftIdRef.current) {
          // An older server (or the demo): no drafts; the window keeps the text in memory.
          supported.current = false;
          setSave({ kind: 'off' });
        } else if (failure.status === 409) {
          const newer = (failure.body?.details as { version?: number } | undefined)?.version;
          setSave({ kind: 'conflict', version: typeof newer === 'number' ? newer : (version.current ?? 1) });
        } else {
          setSave({ kind: 'error', text: failure.message });
        }
        return false;
      }
    })();
    inflight.current = run;
    try {
      return await run;
    } finally {
      inflight.current = null;
    }
  }, []);

  /**
   * 個人情報送信モード: the draft saved so far is deleted. True when none is left. It counts as a save under way
   * (`inflight`), so a save after the mode was turned off again waits for it.
   */
  const dropDraft = useCallback(async (): Promise<boolean> => {
    stopTimer();
    while (inflight.current) await inflight.current;
    const s = sessionRef.current;
    if (!s || !snapshot.current?.privately) return true;
    setSave({ kind: 'private' });
    const id = draftIdRef.current;
    if (!id) return true;
    const run = (async () => {
      try {
        await api('DELETE', `/api/mail/drafts/${id}`);
      } catch (err) {
        const failure = toFailure(err);
        if (failure.status !== 404) {
          if (sessionRef.current === s) setSave({ kind: 'private', left: failure.message });
          return false;
        }
      }
      setDraftsTick((n) => n + 1);
      if (sessionRef.current === s) {
        setDraft(null, null);
        savedJson.current = null;
      }
      return true;
    })();
    inflight.current = run;
    try {
      return await run;
    } finally {
      inflight.current = null;
    }
  }, []);

  const onSnapshot = useCallback(
    (snap: ComposeSnapshot) => {
      snapshot.current = snap;
      if (startJson.current === null && sessionRef.current) startJson.current = heldJson(snap, sessionRef.current, tokenRef.current);
      setSubject(snap.draft.subject);
      setHasFiles(snap.files.length > 0);
      const s = sessionRef.current;
      setTableGone(!!s && missingTable(snap, s) !== null);
      if (!s || s.resubmit) return;
      if (snap.privately !== privateRef.current) {
        privateRef.current = snap.privately;
        if (snap.privately) void dropDraft();
        else setSave(supported.current === false ? { kind: 'off' } : { kind: 'idle' });
      }
      if (snap.privately || supported.current === false) return;
      if (JSON.stringify(contentOf(snap, s, tokenRef.current)) === savedJson.current) return;
      stopTimer();
      timer.current = window.setTimeout(() => void saveNow(), SAVE_AFTER_MS);
    },
    [dropDraft, saveNow],
  );

  /** Before a window in 個人情報送信モード goes: a draft that could not be deleted is tried once more. What to say when it is still there. */
  const leftDraft = useCallback(async (): Promise<string | null> => {
    if (!snapshot.current?.privately || (await dropDraft())) return null;
    return '保存済みの下書きを削除できませんでした。「下書き」から破棄してください。';
  }, [dropDraft]);

  /**
   * Before another mail opens: the one being written is kept as a draft, or (when it cannot be kept) left only when
   * the person says so. False: it stays (the window shows it).
   */
  const makeRoom = useCallback(async (): Promise<boolean> => {
    const s = sessionRef.current;
    if (!s) return true;
    const owner = ownerRef.current;
    const unchanged = !!snapshot.current && heldJson(snapshot.current, s, tokenRef.current) === startJson.current;
    if ((!draftIdRef.current && (isEmpty(snapshot.current, s, optionsRef.current) || (unchanged && !s.keepAsIs))) || (s.resubmit && unchanged)) {
      end();
      return true;
    }
    const kept = !s.resubmit && (await saveNow());
    // Another person meanwhile: the window was closed for them, and nothing opens.
    if (ownerRef.current !== owner) return false;
    if (kept) {
      const lost = notKept(snapshot.current);
      end();
      notify({ text: `書いていたメールを下書きに保存しました。${lost}` });
      return true;
    }
    if (!window.confirm('書いているメールを閉じて、別のメールを開きますか？\n書いている内容は保存されていないため、消えます。')) {
      setView('open');
      return false;
    }
    const left = await leftDraft();
    if (ownerRef.current !== owner) return false;
    end();
    if (left) notify({ text: left });
    return true;
  }, [end, leftDraft, notify, saveNow]);

  const openNew = useCallback<ComposeDockControl['openNew']>(
    (o = {}) => {
      void (async () => {
        const options = hostRef.current?.options;
        if (!options) return;
        const from = activeElement();
        if (!(await makeRoom())) return;
        opener.current = from;
        keyRef.current += 1;
        const initial = newDraft(options, o.mailboxId ?? undefined, o.botDraft ?? undefined, o.botDraft ? '' : (o.to ?? ''));
        begin({ key: keyRef.current, initial, token: newToken(), botDraft: true, resubmit: null, replyDue: '', dueSentence: undefined, note: undefined, savedFiles: [], mode: 'new', reply: null, askBot: false }, null);
      })();
    },
    [begin, makeRoom],
  );

  const openReply = useCallback<ComposeDockControl['openReply']>(
    ({ receipt, mode, askBot = false }) => {
      void (async () => {
        const options = hostRef.current?.options;
        if (!options) return;
        const now = sessionRef.current;
        if (now?.reply && now.reply.receiptId === receipt.receiptId && now.reply.mode === mode) {
          // The same reply is being written: it comes back as it is (a second press never makes a second draft).
          setView((v) => (v === 'min' ? 'open' : v));
          window.requestAnimationFrame(() => {
            const target = askBot ? (document.getElementById('dock-bot-purpose') ?? document.querySelector<HTMLElement>('[data-testid="compose-dock"] [data-testid="compose-bot-open"]')) : document.getElementById('dock-body');
            target?.focus();
          });
          return;
        }
        const from = activeElement();
        if (!(await makeRoom())) return;
        opener.current = from;
        keyRef.current += 1;
        begin(
          {
            key: keyRef.current,
            initial: replyDraft(options, receipt, mode),
            token: newToken(),
            botDraft: true,
            resubmit: null,
            replyDue: '',
            dueSentence: undefined,
            note: undefined,
            savedFiles: [],
            mode,
            reply: { receiptId: receipt.receiptId, threadId: receipt.threadId, mode, request: botReplyRequest(receipt) },
            askBot,
          },
          null,
        );
      })();
    },
    [begin, makeRoom],
  );

  const openBack = useCallback(
    (r: ReturnType<typeof resubmitDraft>) => {
      void (async () => {
        if (!hostRef.current?.options) return;
        const from = activeElement();
        if (!(await makeRoom())) return;
        opener.current = from;
        keyRef.current += 1;
        begin(
          { key: keyRef.current, initial: r.initial, token: newToken(), botDraft: false, resubmit: { ...r, id: r.resubmit.id }, replyDue: r.replyDue, dueSentence: undefined, note: undefined, sendAt: r.sendAt, savedFiles: [], mode: r.mode, reply: null, askBot: false, privateSend: r.privateSend },
          null,
        );
      })();
    },
    [begin, makeRoom],
  );

  const openResubmit = useCallback<ComposeDockControl['openResubmit']>((detail) => openBack(resubmitDraft(detail)), [openBack]);
  const openBatchResubmit = useCallback<ComposeDockControl['openBatchResubmit']>((detail) => openBack(resubmitBatchDraft(detail)), [openBack]);

  const openDraft = useCallback<ComposeDockControl['openDraft']>(
    (id) => {
      void (async () => {
        const options = hostRef.current?.options;
        if (!options) return;
        if (draftIdRef.current === id && sessionRef.current) {
          setView((v) => (v === 'min' ? 'open' : v));
          return;
        }
        const from = activeElement();
        const owner = ownerRef.current;
        let d: MailDraftView;
        try {
          d = await api<MailDraftView>('GET', `/api/mail/drafts/${id}`);
        } catch (err) {
          if (ownerRef.current === owner) notify({ text: `下書きを開けませんでした。${toFailure(err).message}` });
          return;
        }
        const answered = await answeredMessage(d.content.reply);
        if (ownerRef.current !== owner || !(await makeRoom())) return;
        opener.current = from;
        keyRef.current += 1;
        begin({ key: keyRef.current, ...fromContent(options, d.content, answered) }, { id: d.id, version: d.version, json: JSON.stringify(d.content) });
        supported.current = true;
      })();
    },
    [begin, makeRoom, notify],
  );

  const forgetDraft = useCallback(
    (id: string) => {
      if (draftIdRef.current === id) end();
    },
    [end],
  );

  /** The window's × : kept as a draft and closed (asks first when it cannot be kept). */
  const close = useCallback(async () => {
    const s = sessionRef.current;
    if (!s) return;
    if (s.resubmit) {
      end();
      giveBackFocus();
      return;
    }
    // Nothing written, or opened (to a contact, from a Bot draft) and left as it was: nothing is kept.
    const unchanged = !!snapshot.current && heldJson(snapshot.current, s, tokenRef.current) === startJson.current;
    if (!draftIdRef.current && (isEmpty(snapshot.current, s, optionsRef.current) || (unchanged && !s.keepAsIs))) {
      end();
      giveBackFocus();
      return;
    }
    const owner = ownerRef.current;
    if (snapshot.current?.privately) {
      if (!window.confirm('個人情報送信モードのメールは、下書きに保存されません。閉じると、書いた内容は消えます。閉じますか？')) return;
      const left = await leftDraft();
      if (ownerRef.current !== owner) return;
      end();
      giveBackFocus();
      if (left) notify({ text: left });
      return;
    }
    const kept = await saveNow();
    if (ownerRef.current !== owner) return;
    if (kept) {
      const lost = notKept(snapshot.current);
      end();
      giveBackFocus();
      notify({ text: `下書きに保存しました。${lost}` });
      return;
    }
    if (!window.confirm('下書きを保存できませんでした。閉じると、書いた内容は消えます。閉じますか？')) return;
    end();
    giveBackFocus();
  }, [end, giveBackFocus, leftDraft, notify, saveNow]);

  /**
   * 元に戻す after 破棄: the mail opens again with what it held (kept as a new draft, unless it was in 個人情報送信モード;
   * files are attached again).
   */
  const reopen = useCallback(
    (content: MailDraftContent, privateSend: MailPrivateSend | null) => {
      void (async () => {
        const options = hostRef.current?.options;
        if (!options) return;
        const owner = ownerRef.current;
        const answered = await answeredMessage(content.reply);
        if (ownerRef.current !== owner || !(await makeRoom())) return;
        keyRef.current += 1;
        begin({ key: keyRef.current, ...fromContent(options, content, answered), keepAsIs: true, privateSend }, null);
      })();
    },
    [begin, makeRoom],
  );

  /** 破棄: the mail and its draft go at once; the line that says so offers 元に戻す (no question first). */
  const discard = useCallback(async () => {
    const s = sessionRef.current;
    if (!s) return;
    if (s.resubmit) {
      end();
      return;
    }
    stopTimer();
    const owner = ownerRef.current;
    while (inflight.current) await inflight.current;
    if (ownerRef.current !== owner) return;
    const id = draftIdRef.current;
    const snap = snapshot.current;
    const written = !!id || !isEmpty(snap, s, optionsRef.current);
    const content = snap ? contentOf(snap, s, tokenRef.current) : null;
    if (id) {
      try {
        await api('DELETE', `/api/mail/drafts/${id}`);
      } catch (err) {
        const failure = toFailure(err);
        if (failure.status !== 404) {
          setSave({ kind: 'error', text: `下書きを破棄できませんでした。${failure.message}` });
          return;
        }
      }
      setDraftsTick((n) => n + 1);
    }
    // Signed out (or another person) while the draft was deleted: no line, for 元に戻す would open this mail again.
    if (ownerRef.current !== owner) return;
    end();
    giveBackFocus();
    const privateSend = snap?.privately ? { memo: snap.memo } : null;
    if (written && content) notify({ text: 'メールを破棄しました。', action: { label: '元に戻す', run: () => reopen(content, privateSend) } });
  }, [end, giveBackFocus, notify, reopen]);

  /** After a send or an approval request: its draft goes, the window closes, and a line says what happened. */
  const finish = useCallback(
    async (text: string, action: Notice['action'] | undefined) => {
      stopTimer();
      const owner = ownerRef.current;
      while (inflight.current) await inflight.current;
      const id = draftIdRef.current;
      end();
      giveBackFocus();
      let left = false;
      if (id) {
        try {
          await api('DELETE', `/api/mail/drafts/${id}`);
        } catch (err) {
          left = toFailure(err).status !== 404;
        }
        setDraftsTick((n) => n + 1);
      }
      if (ownerRef.current !== owner) return;
      hostRef.current?.onChanged();
      notify({ text: left ? `${text} 下書きは破棄できませんでした。「下書き」から破棄してください。` : text, ...(action ? { action } : {}) });
    },
    [end, giveBackFocus, notify],
  );

  const onSent = useCallback(
    (result: MailSendResponse) => {
      // The demo's sending (2026-12-16): nothing went out, and its mail does not open (it is not one of the inbox's threads).
      if (optionsRef.current?.mock) {
        void finish(MOCK_SENT_NOTE, undefined);
        return;
      }
      const text = sentNoteText(result);
      if (result.privateSend) {
        // Nothing of the mail is kept to open: its record is in 送信箱 (and, for a reply, in the thread it answers).
        void finish(text, { label: '送信箱を開く', run: () => hostRef.current?.openSent() });
        return;
      }
      void finish(text, result.threadId ? { label: '送信したメールを開く', run: () => hostRef.current?.openThread(result.threadId!, text) } : undefined);
    },
    [finish],
  );

  const onScheduled = useCallback(
    (result: MailScheduledResponse) => void finish(scheduledNoteText(result.sendAt, optionsRef.current?.mock === true), { label: '予約を開く', run: () => hostRef.current?.openApproval(result.requestId) }),
    [finish],
  );

  const onSubmitted = useCallback(
    (detail: MailApprovalDetail) => {
      const resubmitted = !!sessionRef.current?.resubmit;
      void finish(submittedNoteText(detail, optionsRef.current?.mock === true), { label: detail.direct ? '予約を開く' : '依頼を開く', run: () => hostRef.current?.openApproval(detail.id) });
      if (resubmitted) hostRef.current?.openApproval(detail.id);
    },
    [finish],
  );

  const onBatch = useCallback(
    (detail: BatchDetail) => {
      const resubmitted = !!sessionRef.current?.resubmit;
      const open = () => hostRef.current?.openApproval(detail.id);
      void finish(batchNoteText(detail, optionsRef.current?.mock === true), { label: detail.state === 'pending' ? '依頼を開く' : '進み具合を見る', run: open });
      if (resubmitted) open();
    },
    [finish],
  );

  /**
   * The mail asked for with this token went out (or waits for its approval) and took its draft with it; what is in the
   * window was changed since. It becomes a draft of its own, and is sent as another one.
   */
  const onAlreadyMade = useCallback(
    (used: string) => {
      if (tokenRef.current !== used) return;
      tokenRef.current = newToken();
      setToken(tokenRef.current);
      setDraft(null, null);
      savedJson.current = null;
      void saveNow();
    },
    [saveNow],
  );
  const onOpenBatch = useCallback((id: string) => {
    setView('min');
    hostRef.current?.openApproval(id);
  }, []);

  // Leaving the page with something not yet kept asks first (the browser's own question).
  useEffect(() => {
    if (!session) return;
    const onLeave = (event: BeforeUnloadEvent) => {
      const s = sessionRef.current;
      const snap = snapshot.current;
      if (!s || isEmpty(snap, s, optionsRef.current)) return;
      // Opened (a reply, to a contact) and left as it was: nothing would be lost.
      if (!draftIdRef.current && !s.keepAsIs && snap && heldJson(snap, s, tokenRef.current) === startJson.current) return;
      const kept = !s.resubmit && !snap?.privately && supported.current !== false && !inflight.current && timer.current === null && snap && JSON.stringify(contentOf(snap, s, tokenRef.current)) === savedJson.current;
      if (kept) return;
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', onLeave);
    return () => window.removeEventListener('beforeunload', onLeave);
  }, [session]);

  const control = useMemo<ComposeDockControl>(
    () => ({ openNew, openReply, openResubmit, openBatchResubmit, openDraft, forgetDraft, setHost, active: !!session, draftId, draftsTick }),
    [openNew, openReply, openResubmit, openBatchResubmit, openDraft, forgetDraft, setHost, session, draftId, draftsTick],
  );

  // Signed out: nothing is shown. Signed in, the window keeps the send options it last had (other tabs do not read them).
  const options = host ? knownOptions : null;
  const title = subject.trim() || (session?.resubmit ? resubmitTitle(session.resubmit.resubmit) : session?.mode === 'replyAll' ? '全員に返信' : session?.mode === 'reply' ? '返信' : '新しいメール');
  const stateText =
    save.kind === 'saving'
      ? '保存中…'
      : save.kind === 'saved'
        ? `下書き保存 ${hhmm(save.at)}`
        : save.kind === 'error'
          ? '保存できませんでした'
          : save.kind === 'conflict'
            ? '別の画面で更新されました'
            : save.kind === 'off' || save.kind === 'private'
              ? '下書きは保存されません'
              : '';
  const toggleMin = () => setView((v) => (v === 'min' ? 'open' : 'min'));
  const closeLabel = session?.resubmit || save.kind === 'off' || save.kind === 'private' ? '閉じる' : '閉じる（下書きに保存）';

  return (
    <DockContext.Provider value={control}>
      {children}
      {session && options && (
        <section className={`compose-dock is-${view}`} role="dialog" aria-modal="false" aria-labelledby="compose-dock-title" data-testid="compose-dock">
          <div className="compose-dock-bar">
            <button type="button" className="compose-dock-title" onClick={toggleMin} aria-expanded={view !== 'min'} aria-controls="compose-dock-body" data-testid="compose-dock-toggle">
              <span id="compose-dock-title" className="compose-dock-name">
                {title}
              </span>
              <span className="compose-dock-state" data-testid="compose-dock-state">
                {stateText}
              </span>
            </button>
            <button type="button" className="compose-dock-icon" onClick={toggleMin} aria-label={view === 'min' ? '元の大きさに戻す' : '最小化'} title={view === 'min' ? '元の大きさに戻す' : '最小化'} data-testid="compose-dock-min">
              <MailIcon name={view === 'min' ? 'restore' : 'minimize'} />
            </button>
            <button type="button" className="compose-dock-icon only-wide" onClick={() => setView((v) => (v === 'max' ? 'open' : 'max'))} aria-label={view === 'max' ? '小さくする' : '大きくする'} title={view === 'max' ? '小さくする' : '大きくする'} data-testid="compose-dock-max">
              <MailIcon name={view === 'max' ? 'shrink' : 'expand'} />
            </button>
            <button type="button" className="compose-dock-icon" onClick={() => void close()} aria-label={closeLabel} title={closeLabel} data-testid="compose-dock-close">
              <MailIcon name="close" />
            </button>
          </div>
          {/* Folded, the form stays (hidden) so its files, checks and send token are kept. */}
          <div className="compose-dock-body" id="compose-dock-body" hidden={view === 'min'}>
            <p className="sr-only" role="status">
              {save.kind === 'saved' ? '下書きに保存しました。' : ''}
            </p>
            {save.kind === 'conflict' && (
              <p className="status warning dock-save-problem" role="alert" data-testid="compose-dock-conflict">
                <span>この下書きは、別の画面か端末で先に保存されました。</span>
                <button
                  type="button"
                  className="quiet"
                  onClick={() => {
                    version.current = save.version;
                    savedJson.current = null;
                    void saveNow();
                  }}
                >
                  この画面の内容で上書きする
                </button>
              </p>
            )}
            {save.kind === 'error' && (
              <p className="status error dock-save-problem" role="alert" data-testid="compose-dock-error">
                <span>下書きを保存できませんでした。{save.text}</span>
                <button type="button" className="quiet" onClick={() => void saveNow()}>
                  もう一度保存する
                </button>
              </p>
            )}
            {renewed && (
              <p className="status info" role="status" data-testid="compose-dock-renewed">
                この下書きは、別の画面か端末で送信されたか破棄されたため、新しい下書きとして残しました。送信すると新しいメールとして送信されます。
              </p>
            )}
            {save.kind === 'off' && (
              <p className="status warning" role="status" data-testid="compose-dock-off">
                下書きは保存できません。閉じると、書いた内容は消えます。
              </p>
            )}
            {save.kind === 'private' && save.left && (
              <p className="status error dock-save-problem" role="alert" data-testid="compose-dock-private-left">
                <span>先に保存した下書きを削除できませんでした。{save.left}</span>
                <button type="button" className="quiet" onClick={() => void dropDraft()}>
                  もう一度削除する
                </button>
              </p>
            )}
            {session.savedFiles.length > 0 && !hasFiles && (
              <p className="status info" role="status" data-testid="compose-dock-files" data-live-private={session.privateSend ? '個人情報送信モードのメールの中身' : undefined}>
                {session.privateSend ? '添付ファイルは元に戻せません。添付していたファイル' : '添付ファイルは下書きに残りません。保存したときに添付していたファイル'}（{session.savedFiles.map((f) => `${f.filename}・${fmtSize(f.size)}`).join('、')}）を添付し直してください。
              </p>
            )}
            {tableGone && (
              <p className={`status ${session.initial.to.trim() ? 'warning' : 'info'}`} role="status" data-testid="compose-dock-table">
                「{session.savedTable!.source}」の {session.savedTable!.rows.toLocaleString('ja-JP')} 行への差し込み送信でした。行は下書きに残らないため、［シートから選ぶ］でもう一度読み込んでください。
                {session.initial.to.trim() && '読み込まずに送信すると、いま宛先に入っているアドレスへの 1 通になります。'}
              </p>
            )}
            <MailCompose
              key={session.key}
              idPrefix="dock"
              inWindow
              options={options}
              initial={session.initial}
              mode={session.resubmit ? session.resubmit.mode : session.mode}
              clientToken={token || session.token}
              initialReplyDue={session.replyDue}
              {...(session.dueSentence !== undefined ? { initialDueSentence: session.dueSentence } : {})}
              {...(session.note !== undefined ? { initialNote: session.note } : {})}
              {...(session.sendAt ? { initialSendAt: session.sendAt } : {})}
              {...(session.privateSend ? { initialPrivate: session.privateSend } : {})}
              {...(session.resubmit ? { resubmit: session.resubmit.resubmit, initialMarkDone: session.resubmit.markDone } : session.markDone !== undefined ? { initialMarkDone: session.markDone } : {})}
              {...(session.botDraft ? { botDraft: { reply: session.reply?.request ?? null, startOpen: session.askBot } } : {})}
              onSnapshot={onSnapshot}
              onSent={onSent}
              onScheduled={onScheduled}
              onSubmitted={onSubmitted}
              onBatch={onBatch}
              onAlreadyMade={onAlreadyMade}
              onOpenBatch={onOpenBatch}
              onCancel={() => void discard()}
              cancelLabel={session.resubmit ? 'キャンセル' : '破棄'}
            />
          </div>
        </section>
      )}
      {notice && (
        <div className="dock-notice" role="status" data-testid="dock-notice">
          <span>{notice.text}</span>
          {notice.action && (
            <button
              type="button"
              className="dock-notice-action"
              onClick={() => {
                notice.action?.run();
                setNotice(null);
              }}
            >
              {notice.action.label}
            </button>
          )}
          <button type="button" className="dock-notice-close" aria-label="この知らせを閉じる" onClick={() => setNotice(null)}>
            <MailIcon name="close" size={18} />
          </button>
        </div>
      )}
    </DockContext.Provider>
  );
}
