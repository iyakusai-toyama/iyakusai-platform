import { useEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { mergedColumns, mergeText, type AlreadyMadeDetails, type BatchDetail, type MailBatchRequest } from '../../shared/connect';
import { rowsFindings } from '../../shared/mergeChecks';
import { MAIL_LIMITS } from '../../shared/mailDraft';
import type { BotReplyRequest } from '../../shared/mailHandoff';
import {
  MAIL_APPROVAL_NOTE_MAX,
  MAIL_ATTACHMENTS_MAX,
  MAIL_BODY_MAX,
  MAIL_SUBJECT_MAX,
  MANY_RECIPIENTS,
  parseRecipient,
  SEND_UNKNOWN,
  splitRecipients,
  toMissing,
  tooManyRecipients,
  toOrSender,
  type MailApprovalDetail,
  type MailApprovalSubmitRequest,
  type MailPrivateSend,
  type MailSendOptions,
  type MailScheduledResponse,
  type MailSendRequest,
  type MailSendResponse,
} from '../../shared/mailbox';
import { isDueDate, japaneseDay, jstDay, replyDueSentence } from '../../shared/mailDue';
import { sendAtFromLocal, sendAtLabel, sendAtToLocal } from '../../shared/mailSchedule';
import { screenMail, screenPrivateMail, type ScreenFinding } from '../../shared/mailScreen';
import { recipientText } from '../../shared/contacts';
import { appendRecipients, removeRecipients } from '../../shared/recipientLabels';
import { apiForm, toFailure } from '../api';
import { useLoader } from '../useLoader';
import { loadAssistantMeta } from './BotReview';
import { MailDraftAsk } from './MailDraftAsk';
import { MailReview } from './MailReview';
import { currentSignature, signature, signatureChoices, signatureTexts, switchSignature, withBotDraft, withDueSentence, type ComposeDraft, type ComposeMode } from './mailDrafts.js';
import { MailLabelPicker } from './MailLabelPicker';
import { n } from './connect/count';
import { insertAt } from './connect/insertAt';
import { intoView } from './connect/intoView';
import { MailSheetPicker, mailRowState } from './connect/MailSheetPicker';
import { MergeChecks, MergeColumns, MergePreview, showMessage } from './connect/MergeParts';
import { leftRows, mergeRows, sentOf, type MergeRow } from './connect/mergeRows';
import { useSheetPick, useSheetTable, type PickedTable } from './connect/SheetPicker';
import { PrivateModeField } from './MailPrivate';
import { RecipientInput } from './RecipientInput';
import { UnreadAddresses } from './UnreadAddresses';
import { isHalfFilled, rememberSendTime, sendTimeProblem, SendTimeInput } from './SendTime';

// Writing and sending mail from a committee address (2026-10-26): a reply, a reply to all, or new mail.
// Write → check what will be sent (with a confirmation tick when the check found something) → send once. The browser makes one token per
// message, so pressing again after a lost answer never sends it twice. Mail also goes as BCC to the archive.
// A reply-to address other than From can be given. The first text of the form is made in mailDrafts.ts.
// Approval before sending (2026-11-11): from a mailbox where this person's mail needs an approval, the same form
// asks a reviewer instead of sending ("承認を依頼する"); a returned mail opens here again with its files (`resubmit`).
// A time to send it at (2026-12-31): the mail is kept until then; for mail that needs an approval it is a wish, which the
// reviewer sees and may change. A scheduled mail that was cancelled opens here again as a returned one does.
// 差し込み送信 (2026-12-31, connect/): with the rows of a table in place of the 宛先, one mail goes to each row with the
// row's cells in the subject and the text. The same form writes it, every mail can be looked at before it is sent, and
// the server sends them one after another.
// The Bot's mail draft is asked for here (2026-12-03; before, on the Bot tab): MailDraftAsk, above the form.
// 個人情報送信モード (2026-12-31, docs/mail-private.md): a switch at the top of the form. While it is on, everything that would
// keep the text or the files somewhere (the Bot, a time to send at, a reply deadline, the saved draft) is not offered.

function fmtSize(bytes: number): string {
  return bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

interface Checked {
  to: string[];
  cc: string[];
  bcc: string[];
  /** Null when none is needed (empty, or From itself). */
  replyTo: string | null;
  /** The body as it will be sent: with the reply deadline sentence when it is asked for. */
  body: string;
  /** The reply deadline (YYYY-MM-DD), or null: the sent message then waits for the reply (2026-11-03). */
  replyDue: string | null;
  /** When to send it (an ISO instant), or null: at once (2026-12-31). */
  sendAt: string | null;
}

const TITLES: Record<ComposeMode, string> = { new: '新しいメール', reply: '返信', replyAll: '全員に返信' };

/** A returned request opened in the form again: what it was, and the files kept with it. */
export interface ComposeResubmit {
  id: string;
  version: number;
  note: string;
  returnComment: string | null;
  attachments: { idx: number; filename: string; size: number }[];
  /** Scheduled mail that needs no approval: it is scheduled again or sent, not asked for (2026-12-31). */
  direct: boolean;
  /** A returned 差し込み送信: its rows, as they were asked for. */
  table?: PickedTable;
}

/** What the form is called for a mail that is back with its author: returned, or its scheduled send was cancelled or failed. */
export const resubmitTitle = (resubmit: Pick<ComposeResubmit, 'returnComment'>) => (resubmit.returnComment !== null ? '差し戻されたメールを修正' : '未送信のメールを修正');

/** The form of a mail that is back with its author, to change and ask or send again. */
export function resubmitDraft(detail: MailApprovalDetail): { initial: ComposeDraft; resubmit: ComposeResubmit; mode: ComposeMode; replyDue: string; markDone: boolean; sendAt: string; privateSend: MailPrivateSend | null } {
  const m = detail.message;
  // Mail to BCC alone went with its From address in To (toOrSender): empty again here, so another From brings its own.
  const to = !m.privateSend && m.bcc.length > 0 && m.to.length === 1 && m.to[0] === detail.mailbox.address ? [] : m.to;
  return {
    initial: { mailboxId: detail.mailbox.id, to: to.join(', '), cc: m.cc.join(', '), bcc: m.bcc.join(', '), subject: m.subject, body: m.body, replyToReceiptId: m.replyToReceiptId, replyTo: m.replyTo ?? '' },
    resubmit: { id: detail.id, version: detail.version, note: detail.note, returnComment: detail.returnComment, attachments: detail.attachments, direct: detail.direct === true },
    mode: m.replyToReceiptId ? 'reply' : 'new',
    replyDue: m.replyDue ?? '',
    markDone: m.markThreadDone,
    sendAt: m.sendAt ? sendAtToLocal(m.sendAt) : '',
    privateSend: m.privateSend ?? null,
  };
}

/** The form of a 差し込み送信 that is back with its author. Its columns are those its texts used; reading the sheet again brings the others. */
export function resubmitBatchDraft(detail: BatchDetail): ReturnType<typeof resubmitDraft> {
  const people = (detail.form?.rows ?? []).map((r) => ({ line: r.line, title: r.title, cells: r.cells, addresses: r.to.flatMap((v) => parseRecipient(v) ?? []).map((a) => ({ name: a.name ?? '', address: a.address })) }));
  return {
    initial: { mailboxId: detail.from.id, to: '', cc: detail.cc.join(', '), bcc: detail.bcc.join(', '), subject: detail.subject, body: detail.body, replyToReceiptId: null, replyTo: detail.replyTo ?? '' },
    resubmit: { id: detail.id, version: detail.version, note: detail.note, returnComment: detail.returnComment, attachments: detail.attachments, direct: false, table: { source: detail.source, columns: detail.columns, people, skipped: detail.skipped } },
    mode: 'new',
    replyDue: detail.replyDue ?? '',
    markDone: false,
    sendAt: '',
    privateSend: null,
  };
}

/** The line shown after an approval was asked for. */
export const SUBMITTED_NOTE = '承認を依頼しました。校閲者が承認すると送信されます。';

/** The lines of the demo's sending (2026-12-16, MailSendOptions.mock): nothing goes out. */
export const MOCK_SENT_NOTE = '模擬送信しました（相手には届いていません）。送信箱に記録しました。';
export const MOCK_SUBMITTED_NOTE = '承認を依頼しました。校閲者が承認すると模擬送信されます（相手には届きません）。';

/** The line shown after a send was scheduled (2026-12-31). */
export const scheduledNoteText = (sendAt: string, mock = false) => `送信を予約しました。${sendAtLabel(sendAt)} に${mock ? '模擬送信します（相手には届きません）' : '送信します'}。`;

/** The line shown after a 差し込み送信 was made: it goes out by itself from now on, or waits for its approval. */
export const batchNoteText = (detail: BatchDetail, mock = false) =>
  detail.state === 'pending'
    ? `承認を依頼しました。校閲者が承認すると、${n(detail.count)} 通を 1 通ずつ${mock ? '模擬送信します（相手には届きません）' : '送信します'}。`
    : `${n(detail.count)} 通の${mock ? '模擬送信' : '送信'}を始めました。画面を閉じても続きます。`;

/** The line shown after a request was made or a returned mail went out again: what it is now. */
export function submittedNoteText(detail: MailApprovalDetail, mock = false): string {
  if (detail.state === 'scheduled' && detail.sendAt) return scheduledNoteText(detail.sendAt, mock);
  if (detail.state === 'sent') return mock ? MOCK_SENT_NOTE : detail.privateSend ? PRIVATE_SENT_NOTE : '送信しました。';
  if (detail.sendAt) return `承認を依頼しました。校閲者が承認すると、${sendAtLabel(detail.sendAt)} に${mock ? '模擬送信されます（相手には届きません）' : '送信されます'}。`;
  return mock ? MOCK_SUBMITTED_NOTE : SUBMITTED_NOTE;
}

/** The line shown after a send in 個人情報送信モード (2026-12-31): what is left of it, and where. */
export const PRIVATE_SENT_NOTE = '個人情報送信モードで送信しました。本文と添付は残していません。記録は送信箱で見られます。';

/** The line shown after a send: that it went, and whether its reply deadline was kept (the thread and the app use it). */
export function sentNoteText(result: MailSendResponse): string {
  const sent = result.privateSend ? PRIVATE_SENT_NOTE : '送信しました。';
  const base = result.threadDone ? `${sent}スレッドを「完了」にしました。` : sent;
  const waitNote = result.replyWait === 'set' ? ' 返事待ちとして記録しました。' : result.replyWait === 'failed' ? ' ただし回答期限は保存できませんでした。下の「期限」から入力し直してください。' : '';
  const manyNote = result.recentSends ? ` この 1 時間に ${result.recentSends} 通送信しています。心当たりがないときは、システム課に知らせてください。` : '';
  return base + waitNote + manyNote;
}

export { newDraft, replyDraft, signature, withDueSentence, type ComposeDraft, type ComposeMode } from './mailDrafts.js';

/** What the form holds now, for the compose window's draft (2026-12-04): files by name and size only. */
export interface ComposeSnapshot {
  draft: ComposeDraft;
  replyDue: string;
  dueSentence: boolean;
  note: string;
  files: { filename: string; size: number }[];
  /** A reply: whether its thread is set to 「完了」 when it is sent (kept with a reply's draft, 2026-12-07). */
  markDone: boolean;
  /** The time to send it at, as typed (Japan time); empty: at once (2026-12-31). */
  sendAt: string;
  /** 差し込み送信: where its rows are from and how many (the rows are not kept); null: an ordinary mail. */
  table: { source: string; rows: number } | null;
  /** 個人情報送信モード is on (2026-12-31): the window saves no draft of it. */
  privately: boolean;
  /** Its memo, kept in the form also while the mode is off. */
  memo: string;
}

export function MailCompose({
  options,
  initial,
  mode,
  onSent,
  onScheduled,
  onSubmitted,
  onBatch,
  onAlreadyMade,
  onOpenBatch,
  onCancel,
  resubmit,
  initialReplyDue = '',
  initialMarkDone,
  botDraft,
  idPrefix = 'compose',
  clientToken,
  initialDueSentence,
  initialNote,
  initialSendAt = '',
  initialPrivate = null,
  onSnapshot,
  inWindow = false,
  cancelLabel = 'キャンセル',
}: {
  options: MailSendOptions;
  initial: ComposeDraft;
  mode: ComposeMode;
  onSent: (result: MailSendResponse) => void;
  /** The mail is kept and sent at its time (2026-12-31). */
  onScheduled?: (result: MailScheduledResponse) => void;
  /** An approval was asked for (the From mailbox needs one for this person). */
  onSubmitted?: (detail: MailApprovalDetail) => void;
  /** A 差し込み送信 was made: it goes out from now on, or waits for its approval. Absent: not offered here. */
  onBatch?: (detail: BatchDetail) => void;
  /** The 差し込み送信 asked for with this token was already there, and what is in the form now is not it: it needs a new token. */
  onAlreadyMade?: (token: string) => void;
  onOpenBatch?: (id: string) => void;
  onCancel: () => void;
  /** A returned request, changed and asked again. */
  resubmit?: ComposeResubmit;
  initialReplyDue?: string;
  initialMarkDone?: boolean;
  /** Offers the Bot's draft (not for a returned request): for a reply, the message answered; startOpen when asked for from the thread. */
  botDraft?: { reply: BotReplyRequest | null; startOpen?: boolean };
  /** The start of the form's ids ("dock" in the compose window, where new mail and replies are written since 2026-12-07). */
  idPrefix?: string;
  /** The send token kept with a draft, so a mail sent again from its draft is never sent twice. */
  clientToken?: string;
  initialDueSentence?: boolean;
  initialNote?: string;
  initialSendAt?: string;
  /** 個人情報送信モード from the start (a returned request of it, or one opened again after 破棄). */
  initialPrivate?: MailPrivateSend | null;
  /** Called with what the form holds whenever it changes (the compose window saves it as a draft). */
  onSnapshot?: (snapshot: ComposeSnapshot) => void;
  /** In the compose window: the window's bar has the title and the close button. */
  inWindow?: boolean;
  cancelLabel?: string;
}) {
  const p = idPrefix;
  const [draft, setDraft] = useState<ComposeDraft>(initial);
  // The Bot's state, read once for its two panels (the draft above the form, the proofreading below).
  const metaLoader = useLoader(loadAssistantMeta);
  const meta = metaLoader.data;
  // The subject and the body before a Bot draft was put in, until either is changed by hand.
  const [beforeBot, setBeforeBot] = useState<{ subject: string; body: string } | null>(null);
  const bodyInput = useRef<HTMLTextAreaElement>(null);
  const usedLine = useRef<HTMLParagraphElement>(null);
  const [files, setFiles] = useState<File[]>([]);
  // The files kept from a returned request (by idx), and the words to the reviewer.
  const [kept, setKept] = useState<ComposeResubmit['attachments']>(resubmit?.attachments ?? []);
  const [note, setNote] = useState(resubmit?.note ?? initialNote ?? '');
  const [markDone, setMarkDone] = useState(initialMarkDone ?? mode !== 'new');
  const [preview, setPreview] = useState<Checked | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<Partial<Record<'mailboxId' | 'to' | 'cc' | 'bcc' | 'replyTo' | 'subject' | 'body' | 'attachments' | 'replyDue' | 'note' | 'sendAt', string>>>({});
  // Reply deadline (2026-11-03): where the sender may edit or send (dueMailboxIds); the sentence is on by default.
  const [replyDue, setReplyDue] = useState(initialReplyDue);
  // A returned mail already has its deadline sentence in the text.
  const [dueSentence, setDueSentence] = useState(initialDueSentence ?? !resubmit);
  // The time to send it at (2026-12-31), as the field holds it; empty: at once.
  const [sendAt, setSendAt] = useState(initialSendAt);
  const sendAtField = useRef<HTMLInputElement>(null);
  // 個人情報送信モード (2026-12-31): offered when this server can send without a copy.
  const [privately, setPrivately] = useState(initialPrivate !== null);
  const [memo, setMemo] = useState(initialPrivate?.memo ?? '');
  const canPrivate = !!options.privateSend || initialPrivate !== null;
  const [message, setMessage] = useState<{ kind: 'error' | 'warning'; text: string; batchId?: string } | null>(null);
  const [locked, setLocked] = useState(false);
  // 差し込み送信 (2026-12-31): the rows in place of the 宛先, what the person decided for single rows, and the one shown.
  const [table, setTable] = useState<PickedTable | null>(resubmit?.table ?? null);
  const [rowChoice, setRowChoice] = useState<ReadonlyMap<string, boolean>>(new Map());
  const [rowAt, setRowAt] = useState(0);
  const sheetPick = useSheetPick(options.connect?.sheetAccount ?? null);
  const sheet = useSheetTable(sheetPick, mailRowState);
  // While it is a 差し込み送信, the rows ticked under 「シートから選ぶ」 are its rows at once.
  const [taken, setTaken] = useState<PickedTable | null>(null);
  if (table && sheet.table && sheet.table !== taken) {
    setTaken(sheet.table);
    setTable(sheet.table);
    setRowAt(0);
    if (sheet.table.columns !== table.columns) setRowChoice(new Map());
    setPreview(null);
    setConfirmed(false);
  }
  const shownMessage = useRef<HTMLElement>(null);
  const subjectInput = useRef<HTMLInputElement>(null);
  /** Where a pressed column goes: the field the cursor was in last. */
  const lastField = useRef<'subject' | 'body'>('body');
  const usedFields = useRef(new Set<'subject' | 'body'>());
  const tableLine = useRef<HTMLDivElement>(null);
  // CC, BCC and the reply-to address are folded until asked for, and open from the start when any of them has
  // something (a reply to all brings CC), so the form does not show eight fields at once.
  const [more, setMore] = useState(() => !!(initial.cc.trim() || initial.bcc.trim() || (initial.replyTo ?? '').trim()));
  const ccInput = useRef<HTMLTextAreaElement>(null);
  // One token per message: a second press after a lost answer gets the first result.
  const token = useRef(clientToken ?? crypto.randomUUID().replace(/-/g, ''));
  // The compose window gives a new token when its draft was sent or discarded elsewhere (2026-12-04).
  useEffect(() => {
    if (clientToken) token.current = clientToken;
  }, [clientToken]);
  // A 差し込み送信 whose answer was lost: asked again with its token, also when the draft has another one by now.
  const unanswered = useRef<string | null>(null);
  const sending = useRef(false);
  const fileInput = useRef<HTMLInputElement>(null);
  // The compose window keeps what is written as a draft: it hears of every change (its callback is stable).
  useEffect(() => {
    onSnapshot?.({ draft, replyDue, dueSentence, note, files: files.map((f) => ({ filename: f.name, size: f.size })), markDone, sendAt, table: table && { source: table.source, rows: table.people.length }, privately, memo });
  }, [draft, replyDue, dueSentence, note, files, markDone, sendAt, table, privately, memo, onSnapshot]);

  const from = options.from.find((f) => f.mailboxId === draft.mailboxId) ?? null;
  // From this mailbox the mail is not sent now: a reviewer approves it first.
  const needsApproval = options.approvalMailboxIds?.includes(draft.mailboxId) ?? false;
  // The demo's sending (2026-12-16): nothing goes out, and every line about sending says 模擬送信.
  const mock = options.mock === true;
  const verb = mock ? '模擬送信' : '送信';
  const sendLabel = preview?.sendAt ? `${sendAtLabel(preview.sendAt)} に${verb}を予約` : `${verb}する`;
  const fileCount = kept.length + files.length;
  const size = kept.reduce((n, f) => n + f.size, 0) + files.reduce((n, f) => n + f.size, 0);
  const parsed = (values: string[]) => values.flatMap((v) => parseRecipient(v) ?? []);
  const dueHere = !privately && (options.dueMailboxIds?.includes(draft.mailboxId) ?? false);
  // The archive's copy (BCC) of every mail but one in 個人情報送信モード.
  const recordBcc = privately ? null : options.bcc;
  const today = jstDay(new Date());
  // Checks before sending (fixed rules): shown with what will be sent.
  // A reply to mail a group passed on that goes back to the group itself (2026-11-27).
  const backToGroup = !!preview && !!initial.viaGroupAddress && parsed(preview.to).some((a) => a.address.toLowerCase() === initial.viaGroupAddress);
  const findings: ScreenFinding[] = preview && !table
    ? [
        ...(backToGroup ? [{ level: 'warning' as const, text: `宛先の ${initial.viaGroupAddress} は委員会のグループのため、相手には届きません。相手のアドレスを宛先に入力してください。` }] : []),
        ...screenMail({
          subject: draft.subject,
          body: preview.body,
          to: parsed(preview.to),
          cc: parsed(preview.cc),
          replyTo: preview.replyTo ? parseRecipient(preview.replyTo) : null,
          fromAddress: from?.address ?? '',
          fromName: options.fromName,
          attachments: fileCount,
          signatures: signatureTexts(options, draft.mailboxId),
        }),
        ...(privately ? screenPrivateMail([...parsed(preview.to), ...parsed(preview.cc), ...parsed(preview.bcc)], options.privateSend?.committeeDomains ?? []) : []),
      ]
    : [];
  // 差し込み送信: every row's mail as it will be sent, and the same checks on each of them (once, not at every tick).
  const mergeRowList = useMemo<MergeRow[]>(() => (table?.people ?? []).map((r) => ({ key: String(r.line), line: r.line, title: r.title, to: r.addresses.map((a) => recipientText(a.name, a.address)).join('、'), cells: r.cells })), [table]);
  const addressesOfRow = useMemo(() => new Map((table?.people ?? []).map((r) => [String(r.line), r.addresses])), [table]);
  const merged = useMemo(() => {
    if (!table || !preview) return [];
    const others = preview.cc.length + preview.bcc.length;
    return mergeRows(mergeRowList, table.columns, { subject: draft.subject, body: preview.body }, rowChoice, (row, subject, body) => {
      if (!subject.trim()) return '件名が空になります';
      if (subject.length > MAIL_SUBJECT_MAX) return `件名が ${n(MAIL_SUBJECT_MAX)} 文字を超えます`;
      if (body.length > MAIL_BODY_MAX) return `本文が ${n(MAIL_BODY_MAX)} 文字を超えます`;
      return (addressesOfRow.get(row.key)?.length ?? 0) + others > options.maxRecipients ? `宛先・CC・BCC が合わせて ${options.maxRecipients} 件を超えます` : null;
    });
  }, [table, preview, mergeRowList, addressesOfRow, draft.subject, rowChoice, options.maxRecipients]);
  const mergedCount = sentOf(merged);
  const rowChecks = useMemo(() => {
    const out = new Map<string, ScreenFinding[]>();
    if (!table || !preview) return out;
    const fromAddress = options.from.find((f) => f.mailboxId === draft.mailboxId)?.address ?? '';
    const cc = preview.cc.flatMap((v) => parseRecipient(v) ?? []);
    const replyTo = preview.replyTo ? parseRecipient(preview.replyTo) : null;
    const signatures = signatureTexts(options, draft.mailboxId);
    for (const r of mergeRowList) {
      const subject = mergeText(draft.subject, table.columns, r.cells, true).text;
      const body = mergeText(preview.body, table.columns, r.cells).text;
      out.set(r.key, screenMail({ subject, body, to: addressesOfRow.get(r.key) ?? [], cc, replyTo, fromAddress, fromName: options.fromName, attachments: fileCount, signatures }));
    }
    return out;
  }, [table, preview, mergeRowList, addressesOfRow, draft.subject, draft.mailboxId, options, fileCount]);
  const mergedFindings = rowsFindings(merged.filter((r) => r.send), (r) => rowChecks.get(r.key) ?? []);
  const warnings = (table ? mergedFindings : findings).filter((f) => f.level === 'warning').length;
  const showRow = (key: string) => {
    setRowAt(merged.findIndex((r) => r.key === key));
    showMessage(shownMessage);
  };
  // Typed before it became a 差し込み送信, which has no time of its own.
  const timeNotUsed = table && sendAt ? `入力した日時（${sendAtLabel(sendAtFromLocal(sendAt) ?? sendAt)}）は使われません。` : '';
  const recipientCount = preview ? preview.to.length + preview.cc.length + preview.bcc.length : 0;
  const willGo = !preview
    ? ''
    : table
      ? needsApproval
        ? `この内容の ${n(mergedCount)} 通で、承認を依頼します（校閲者が承認すると、1 通ずつ${verb}されます）`
        : `この内容の ${n(mergedCount)} 通を、1 通ずつ${mock ? '模擬送信します（外部には送られません）' : '委員会のアドレスから送信します'}`
      : needsApproval
        ? `この宛先と内容で、承認を依頼します（校閲者が承認すると${preview.sendAt ? `、${sendAtLabel(preview.sendAt)} に` : privately ? '、個人情報送信モードで' : ''}${verb}されます）`
        : `この宛先と内容で、${preview.sendAt ? `${sendAtLabel(preview.sendAt)} に` : privately ? '個人情報送信モードで' : ''}${mock ? '模擬送信します（外部には送られません）' : '委員会のアドレスから送信します'}`;
  // The person's own signatures (2026-12-07): the picker above 本文 shows when there is more than the standard one.
  const choices = signatureChoices(options, draft.mailboxId);
  const inBody = choices.length > 1 ? currentSignature(options, draft.mailboxId, draft.body) : null;
  const toNames = table ? [] : parsed(splitRecipients(draft.to)).map((a) => a.name ?? '（名前なし）');

  function edit<K extends keyof ComposeDraft>(key: K, value: ComposeDraft[K]) {
    setDraft((d) => ({ ...d, [key]: value }));
    if (key === 'subject' || key === 'body') setBeforeBot(null);
    // What was checked is no longer what would be sent.
    setPreview(null);
    setConfirmed(false);
  }

  /** A recipient field changed from what it holds now (「ラベルで選ぶ」 adds and takes back, 2026-12-06). */
  function editWith(key: 'to' | 'cc' | 'bcc', change: (text: string) => string) {
    setDraft((d) => ({ ...d, [key]: change(d[key]) }));
    setPreview(null);
    setConfirmed(false);
  }

  /** From now on one mail goes to each of these rows (差し込み送信), or to these rows instead of the ones before. */
  function mergeTo(next: PickedTable) {
    setTable(next);
    setTaken(next);
    setRowChoice(new Map());
    setRowAt(0);
    setPreview(null);
    setConfirmed(false);
    setErrors((e) => ({ ...e, to: undefined, sendAt: undefined }));
    // The sheet folds: what the mail goes to now is said where the 宛先 was, and 件名 comes right under it.
    sheetPick.setOpen(false);
    requestAnimationFrame(() => tableLine.current?.focus());
  }

  function changeRows() {
    sheetPick.setOpen(true);
    requestAnimationFrame(() => document.getElementById('compose-sheet-open')?.focus());
  }

  /** Back to the rows the returned request had. */
  function rowsAsReturned() {
    sheetPick.clear();
    setTable(resubmit?.table ?? null);
    setRowChoice(new Map());
    setPreview(null);
    setConfirmed(false);
    requestAnimationFrame(() => tableLine.current?.focus());
  }

  function stopMerging() {
    setTable(null);
    setRowChoice(new Map());
    setPreview(null);
    setConfirmed(false);
    requestAnimationFrame(() => document.getElementById(`${p}-to`)?.focus());
  }

  /** {列名} into the subject or the text, where the cursor was. */
  function insertColumn(name: string) {
    const key = lastField.current;
    const el = key === 'subject' ? subjectInput.current : bodyInput.current;
    if (!el) return;
    const { text, caret } = insertAt(el, `{${name}}`, usedFields.current.has(key));
    usedFields.current.add(key);
    // Written to the field at once: a letter typed right after this goes behind the column, not to the end of the text.
    flushSync(() => edit(key, text));
    el.focus();
    el.setSelectionRange(caret, caret);
  }

  /** A Bot draft into 本文 (with the signature in the form, and the quote of a reply) and, for new mail, 件名. */
  function putBotDraft(bot: { subject: string; body: string }) {
    setBeforeBot((b) => b ?? { subject: draft.subject, body: draft.body });
    setDraft((d) => {
      // The one in the body now, in its current shape (a draft saved before 2026-12-18 holds the standard one's earlier shape).
      const current = currentSignature(options, d.mailboxId, d.body);
      const sig = (current && signatureChoices(options, d.mailboxId).find((c) => c.id === current.id)?.text) ?? signature(options, d.mailboxId);
      return { ...d, ...withBotDraft(options, { mailboxId: d.mailboxId, subject: d.replyToReceiptId ? d.subject : initial.subject, quote: d.quote, replyToReceiptId: d.replyToReceiptId }, bot, sig) };
    });
    setPreview(null);
    setConfirmed(false);
    // Down to what was put in (the line above 件名 says so and offers the way back), the caret at the body's start.
    requestAnimationFrame(() => {
      usedLine.current?.scrollIntoView({ block: 'start' });
      bodyInput.current?.focus({ preventScroll: true });
      bodyInput.current?.setSelectionRange(0, 0);
    });
  }

  function undoBotDraft() {
    if (!beforeBot) return;
    setDraft((d) => ({ ...d, ...beforeBot }));
    setBeforeBot(null);
    setPreview(null);
    setConfirmed(false);
  }

  /** Another From: the signature follows it while it is still the one this form put in. */
  function changeFrom(mailboxId: string) {
    const before = signature(options, draft.mailboxId);
    const body = draft.body.includes(before) ? draft.body.replace(before, signature(options, mailboxId)) : draft.body;
    setDraft((d) => ({ ...d, mailboxId, body }));
    setBeforeBot(null);
    setPreview(null);
    setConfirmed(false);
  }

  /**
   * Another of the person's signatures (2026-12-07): in place of the one in the body; when that one was changed or
   * removed, the new one goes above the quoted mail (or after the text).
   */
  function changeSignature(id: string) {
    const next = signatureChoices(options, draft.mailboxId).find((c) => c.id === id);
    if (!next) return;
    setDraft((d) => ({ ...d, body: switchSignature(d.body, currentSignature(options, d.mailboxId, d.body), next.text, d.quote) }));
    setBeforeBot(null);
    setPreview(null);
    setConfirmed(false);
  }

  /** The deadline or whether its sentence is added: what was checked is no longer what would be sent. */
  function changeDue(value: string | null, sentence: boolean) {
    if (value !== null) setReplyDue(value);
    setDueSentence(sentence);
    setPreview(null);
    setConfirmed(false);
  }

  /** 個人情報送信モード on or off: what it cannot have is not offered while it is on, and comes back when it is off again. */
  function changePrivate(on: boolean) {
    setPrivately(on);
    setErrors((e) => ({ ...e, replyDue: undefined, sendAt: undefined }));
    setPreview(null);
    setConfirmed(false);
  }

  function addFiles(list: FileList | null) {
    if (!list) return;
    // Copied first: clearing the input below empties the live FileList.
    const picked = Array.from(list);
    setFiles((f) => [...f, ...picked]);
    setPreview(null);
    setConfirmed(false);
    if (fileInput.current) fileInput.current.value = '';
  }

  function check(): Checked | null {
    const next: typeof errors = {};
    if (!from) next.mailboxId = '差出人を選んでください。';
    const read = (field: 'to' | 'cc' | 'bcc', label: string) => {
      const values = splitRecipients(draft[field]);
      const bad = values.filter((v) => !parseRecipient(v));
      if (bad.length > 0) next[field] = `${label}の「${bad[0]!.slice(0, 60)}」はメールアドレスとして読めません。「名前 <アドレス>」かアドレスだけで書き、複数はカンマか改行で区切ります。`;
      return values;
    };
    const typedTo = read('to', '宛先');
    const cc = read('cc', 'CC');
    const bcc = read('bcc', 'BCC');
    // 差し込み送信: the rows are whom it goes to; what was typed in 宛先 before is not used. Else BCC alone goes with
    // the From address in To (the check before sending says so).
    const to = table ? [] : toOrSender(typedTo, bcc, from?.address ?? '', privately);
    if (table) {
      delete next.to;
      if (table.people.length === 0) next.to = '送信する行を 1 行以上選択してください。';
    } else if (to.length === 0 && !next.to) next.to = toMissing(privately);
    const replyText = (draft.replyTo ?? '').trim();
    let replyTo: string | null = null;
    if (replyText) {
      const typed = splitRecipients(replyText);
      const one = typed.length === 1 ? parseRecipient(typed[0]!) : null;
      if (typed.length > 1) next.replyTo = '返信先は 1 件だけ指定できます。';
      else if (!one) next.replyTo = `返信先の「${replyText.slice(0, 60)}」はメールアドレスとして読めません。「名前 <アドレス>」かアドレスだけで書きます。`;
      // From itself needs no Reply-To.
      else if (one.address.toLowerCase() !== (from?.address ?? '').toLowerCase()) replyTo = typed[0]!;
    }
    // The same address twice is one recipient, as the server sends it. (Of a 差し込み送信 each row is counted on its own.)
    const count = new Set(parsed([...to, ...cc, ...bcc]).map((a) => a.address.toLowerCase())).size;
    if (!table && count > options.maxRecipients) next.to = tooManyRecipients(count, options.maxRecipients);
    if (!draft.subject.trim()) next.subject = '件名を入力してください。';
    else if (draft.subject.length > MAIL_SUBJECT_MAX) next.subject = `件名は ${MAIL_SUBJECT_MAX} 文字以内にしてください（いま ${draft.subject.length} 文字）。`;
    if (fileCount > MAIL_ATTACHMENTS_MAX) next.attachments = `添付ファイルは ${MAIL_ATTACHMENTS_MAX} 個までです。`;
    else if (size > options.maxAttachmentBytes) next.attachments = `添付ファイルは合わせて ${fmtSize(options.maxAttachmentBytes)} までです（いま ${fmtSize(size)}）。`;
    const due = dueHere && replyDue ? replyDue : null;
    if (due && !isDueDate(due)) next.replyDue = '回答期限は、実在する日付で入力してください。';
    else if (due && due < today) next.replyDue = '回答期限は今日以降の日付にしてください。';
    const body = due && dueSentence && isDueDate(due) ? withDueSentence(options, draft.mailboxId, draft.body, replyDueSentence(due, today)) : draft.body;
    if (body.length > MAIL_BODY_MAX) next.body = `本文は ${MAIL_BODY_MAX.toLocaleString('ja-JP')} 文字以内にしてください（いま ${body.length.toLocaleString('ja-JP')} 文字）。`;
    if (table) {
      const unknown = (text: string) => mergeText(text, table.columns, []).unknown;
      const say = (names: string[]) => `${names.join('、')} という列は、読み込んだ表にありません。列の名前を修正してください。この文字のまま送信したいときは、全角の｛ ｝で書いてください。`;
      const inSubject = unknown(draft.subject);
      const inBody = unknown(body);
      if (inSubject.length > 0 && !next.subject) next.subject = say(inSubject);
      if (inBody.length > 0 && !next.body) next.body = say(inBody);
    }
    if (needsApproval && note.trim().length > MAIL_APPROVAL_NOTE_MAX) next.note = `校閲者への申し送りは ${MAIL_APPROVAL_NOTE_MAX.toLocaleString('ja-JP')} 文字以内にしてください（いま ${note.trim().length.toLocaleString('ja-JP')} 文字）。`;
    // 個人情報送信モード and a 差し込み送信 start at once: the field is not shown, and a time typed before counts again only when they are off.
    const time = privately || table ? '' : sendAt;
    const timeProblem = !privately && !table && isHalfFilled(sendAtField.current) ? '送信する日時は、日付と時刻の両方を入力してください。' : time ? sendTimeProblem(time) : null;
    if (timeProblem) next.sendAt = `${timeProblem}${needsApproval ? '決めないときは、日時を消してください。' : 'すぐ送信するときは、日時を消してください。'}`;
    setErrors(next);
    return Object.keys(next).length === 0 ? { to, cc, bcc, replyTo, body, replyDue: due, sendAt: time ? sendAtFromLocal(time) : null } : null;
  }

  /** The whole 差し込み送信 as one request: only the columns the texts use go with it. */
  async function sendBatch(rows: PickedTable, checked: Checked, mailboxId: string) {
    const used = mergedColumns([draft.subject, checked.body], rows.columns);
    const clientToken = unanswered.current ?? token.current;
    const request: MailBatchRequest = {
      clientToken,
      mailboxId,
      source: rows.source,
      columns: used.map((i) => rows.columns[i]!),
      rows: merged.filter((r) => r.send).map((r) => ({ line: r.line, title: r.title, to: (addressesOfRow.get(r.key) ?? []).map((a) => recipientText(a.name, a.address)), cells: used.map((i) => r.cells[i] ?? '') })),
      skipped: [...rows.skipped, ...leftRows(merged)].sort((a, b) => a.line - b.line),
      subject: draft.subject,
      body: checked.body,
      cc: checked.cc,
      bcc: checked.bcc,
      replyTo: checked.replyTo,
      replyDue: checked.replyDue,
      note: needsApproval ? note.trim() : '',
      ...(resubmit?.table ? { expectedVersion: resubmit.version, keepAttachments: kept.map((a) => a.idx) } : {}),
    };
    const form = new FormData();
    form.append('message', JSON.stringify(request));
    for (const f of files) form.append('attachments', f, f.name);
    try {
      const made = await apiForm<BatchDetail>(resubmit?.table ? `/api/connect/batches/${resubmit.id}/mail` : '/api/connect/batches/mail', form, resubmit?.table ? 'PUT' : 'POST');
      unanswered.current = null;
      onBatch?.(made);
    } catch (err) {
      const failure = toFailure(err);
      const { field, batchId } = (failure.body?.details ?? {}) as { field?: string } & Partial<AlreadyMadeDetails>;
      if (field || batchId) setPreview(null);
      const unsure = failure.status === 0 || failure.status >= 500;
      if (unsure) unanswered.current = clientToken;
      if (batchId) {
        unanswered.current = null;
        if (!resubmit) onAlreadyMade?.(clientToken);
        const next = resubmit ? '変更した内容にするには、校閲者に差し戻してもらってください。' : `もう一度${needsApproval ? '依頼' : '送信'}すると、新しい差し込み送信として、同じ相手にも届きます。`;
        setMessage({ kind: 'warning', batchId, text: `${failure.message}${next}` });
        return;
      }
      setMessage({ kind: 'error', text: unsure ? `${failure.message} ${needsApproval ? '依頼できたかどうかは、もう一度「承認を依頼する」を押すと確認できます（二重には出ません）。' : '始まったかどうかは、もう一度押すと確認できます（二重には送信されません）。'}` : failure.message });
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  async function send() {
    if (!preview || (warnings > 0 && !confirmed) || !from || sending.current || locked) return;
    sending.current = true;
    setBusy(true);
    setMessage(null);
    const body: MailSendRequest = {
      clientToken: token.current,
      mailboxId: from.mailboxId,
      to: preview.to,
      cc: preview.cc,
      bcc: preview.bcc,
      subject: draft.subject,
      body: preview.body,
      replyToReceiptId: draft.replyToReceiptId,
      markThreadDone: !!draft.replyToReceiptId && markDone,
      replyTo: preview.replyTo,
      replyDue: preview.replyDue,
      ...(preview.sendAt ? { sendAt: preview.sendAt } : {}),
      ...(privately ? { privateSend: { memo: memo.trim() } } : {}),
    };
    if (table) {
      await sendBatch(table, preview, from.mailboxId);
      return;
    }
    const form = new FormData();
    const asked: MailApprovalSubmitRequest = { ...body, note: note.trim(), ...(resubmit ? { expectedVersion: resubmit.version, keepAttachments: kept.map((a) => a.idx), direct: !needsApproval } : {}) };
    form.append('message', JSON.stringify(needsApproval || resubmit ? asked : body));
    for (const f of files) form.append('attachments', f, f.name);
    try {
      if (preview.sendAt) rememberSendTime(sendAt);
      if (needsApproval || resubmit) {
        const detail = await apiForm<MailApprovalDetail>(resubmit ? `/api/mail/approvals/${resubmit.id}` : '/api/mail/approvals', form, resubmit ? 'PUT' : 'POST');
        onSubmitted?.(detail);
        return;
      }
      const result = await apiForm<MailSendResponse | MailScheduledResponse>('/api/mail/send', form);
      if (result.status === 'scheduled') onScheduled?.(result);
      else onSent(result);
    } catch (err) {
      const failure = toFailure(err);
      const badField = (failure.body?.details as { field?: string } | undefined)?.field;
      if (failure.body?.error === SEND_UNKNOWN) {
        setLocked(true);
        setMessage({ kind: 'warning', text: failure.message });
      } else {
        if (badField) setPreview(null);
        // No answer, or a server error other than a refusal the server explained: it may have been sent.
        const unsure = failure.status === 0 || (failure.status >= 500 && !['send_failed', 'send_unavailable'].includes(failure.body?.error ?? ''));
        const again = needsApproval ? '依頼できたかどうかは、もう一度「承認を依頼する」を押すと確認できます（二重には出ません）。' : `届いたかどうかは、もう一度「${sendLabel}」を押すと確認できます（二重には送信されません）。`;
        setMessage({ kind: 'error', text: unsure ? `${failure.message} ${again}` : failure.message });
      }
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  const field = (name: keyof typeof errors) => (errors[name] ? { 'aria-invalid': true as const, 'aria-describedby': `${p}-${name}-error` } : {});
  const errorOf = (name: keyof typeof errors) =>
    errors[name] ? (
      <p className="field-error" id={`${p}-${name}-error`}>
        {errors[name]}
      </p>
    ) : null;

  return (
    <section className={`mail-compose ${inWindow ? 'in-window' : ''}`} aria-labelledby={inWindow ? undefined : `${p}-title`} aria-label={inWindow ? (resubmit ? resubmitTitle(resubmit) : TITLES[mode]) : undefined} data-testid="mail-compose" data-live-private={privately ? '個人情報送信モードのメールの中身' : undefined}>
      <div className="compose-head">
        <div>
          {!inWindow && <h3 id={`${p}-title`}>{resubmit ? resubmitTitle(resubmit) : TITLES[mode]}</h3>}
          <p className="hint compose-sub">
            {mock
              ? needsApproval
                ? 'この差出人のメールは、校閲者が承認すると模擬送信されます。'
                : '委員会のアドレスから模擬送信します。'
              : needsApproval
                ? 'この差出人のメールは、校閲者が承認すると委員会のアドレスから送信されます。'
                : privately
                  ? '委員会のアドレスから送信します。送信したあと、送信箱に記録だけが残ります。'
                  : '委員会のアドレスから送信します。送信したメールは、差出人の受信箱に「完了」で残ります。'}
          </p>
        </div>
        {!inWindow && (
          <button type="button" className="quiet" onClick={onCancel} disabled={busy}>
            閉じる
          </button>
        )}
      </div>
      {mock && (
        <p className="status info compose-mock" role="note" data-testid="compose-mock">
          模擬モードです。メールは外部に送られず、送信箱に記録だけ残ります。
        </p>
      )}
      {resubmit?.returnComment && (
        <p className="status warning approval-return" role="status" data-testid="compose-return-comment">
          <strong>差し戻しの理由</strong>
          <span className="approval-comment">{resubmit.returnComment}</span>
        </p>
      )}
      {botDraft && !resubmit && (
        // Above the form and kept while what will be sent is checked, so a draft being made is not lost.
        <div hidden={!!preview || privately}>
          <MailDraftAsk
            meta={meta}
            metaLoading={metaLoader.loading}
            reply={botDraft.reply}
            replying={!!draft.replyToReceiptId}
            toNames={toNames}
            sender={[options.signature?.title, options.senderName].filter(Boolean).join(' ').slice(0, MAIL_LIMITS.senderMax)}
            startOpen={!!botDraft.startOpen}
            onUse={putBotDraft}
            idPrefix={`${p}-bot`}
          />
        </div>
      )}
      {!preview ? (
        <form
          className="compose-form"
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            const checked = check();
            if (checked) {
              setPreview(checked);
              setConfirmed(false);
            }
          }}
        >
          {canPrivate && (
            <PrivateModeField
              id={`${p}-private`}
              on={privately}
              memo={memo}
              onToggle={changePrivate}
              onMemo={setMemo}
              needsApproval={needsApproval}
              // Its texts are kept with the record of a 差し込み送信, and each mail in the mailbox.
              unavailable={table ? '差し込み送信では使えません。差し込み送信は、本文を記録に残すためです。' : undefined}
              disabled={busy}
            />
          )}
          <label htmlFor={`${p}-from`}>差出人</label>
          <select id={`${p}-from`} value={from ? draft.mailboxId : ''} onChange={(e) => changeFrom(e.target.value)} disabled={busy} {...field('mailboxId')} data-testid="compose-from">
            {!from && (
              <option value="" disabled>
                （差出人を選んでください）
              </option>
            )}
            {options.from.map((f) => (
              <option key={f.mailboxId} value={f.mailboxId}>
                {f.name}（{f.address}）{options.approvalMailboxIds?.includes(f.mailboxId) ? '・承認が必要' : ''}
              </option>
            ))}
          </select>
          {errorOf('mailboxId')}
          {initial.notice && (
            <p className="status warning" role="status" data-testid="compose-notice">
              {initial.notice}
            </p>
          )}
          {initial.unread && (
            <UnreadAddresses
              entries={initial.unread}
              draft={draft}
              onPick={(key, address) => {
                editWith(key, (text) => appendRecipients(text, [{ name: '', address }]));
                if (key !== 'to') setMore(true);
              }}
              disabled={busy}
            />
          )}
          {table ? (
            <>
              <span className="compose-label">宛先</span>
              <div className="merge-to" ref={tableLine} tabIndex={-1} data-testid="merge-table">
                {table.people.length > 0 ? (
                  <p>
                    <strong>
                      「{table.source}」の {n(table.people.length)} 行に、1 通ずつ{verb}します
                    </strong>
                    （差し込み送信）
                  </p>
                ) : (
                  <p>「{table.source}」の行を選択していません（差し込み送信）</p>
                )}
                {draft.to.trim() !== '' && <p className="field-hint">入力してあった宛先には{verb}しません。差し込み送信を解除すると元に戻ります。</p>}
                <div className="merge-to-actions">
                  {sheetPick.loaded && (
                    <button type="button" className="quiet" onClick={changeRows} disabled={busy} data-testid="merge-rows-change">
                      行を変更
                    </button>
                  )}
                  {!resubmit && (
                    <button type="button" className="quiet" onClick={stopMerging} disabled={busy} data-testid="merge-stop">
                      差し込み送信を解除
                    </button>
                  )}
                  {resubmit?.table && table !== resubmit.table && (
                    <button type="button" className="quiet" onClick={rowsAsReturned} disabled={busy} data-testid="merge-rows-returned">
                      差し戻されたときの行に戻す
                    </button>
                  )}
                </div>
                {resubmit?.table === table && table.skipped.length > 0 && (
                  <details className="line-to-list" data-testid="merge-left-before">
                    <summary>前回、送信しないことにした行（{n(table.skipped.length)} 行）</summary>
                    <p className="field-hint">送信するときは、［シートから選ぶ］で表を読み込み直してください。</p>
                    <ul className="broadcast-list">
                      {table.skipped.map((s, i) => (
                        <li key={i}>
                          {n(s.line)} 行目「{s.title}」<span className="hint">：{s.reason}</span>
                        </li>
                      ))}
                    </ul>
                  </details>
                )}
                {errorOf('to')}
              </div>
            </>
          ) : (
            <>
              <label htmlFor={`${p}-to`}>宛先</label>
              <RecipientInput id={`${p}-to`} rows={1} value={draft.to} onValueChange={(v) => edit('to', v)} {...field('to')} data-testid="compose-to" />
              {errorOf('to')}
            </>
          )}
          {more ? (
            <>
              <label htmlFor={`${p}-cc`}>CC</label>
              <RecipientInput ref={ccInput} id={`${p}-cc`} rows={1} value={draft.cc} onValueChange={(v) => edit('cc', v)} {...field('cc')} data-testid="compose-cc" />
              {errorOf('cc')}
              {table && (draft.cc.trim() !== '' || draft.bcc.trim() !== '') && (
                <p className="field-hint caution" data-testid="merge-cc-hint">
                  CC と BCC のアドレスには、1 通ごとに届きます（合わせて {n(table.people.length)} 通）。
                </p>
              )}
              <label htmlFor={`${p}-bcc`}>BCC</label>
              <RecipientInput id={`${p}-bcc`} rows={1} value={draft.bcc} onValueChange={(v) => edit('bcc', v)} aria-describedby={`${p}-bcc-hint`} {...field('bcc')} data-testid="compose-bcc" />
              {errorOf('bcc')}
              {recordBcc && (
                <p className="field-hint" id={`${p}-bcc-hint`}>
                  {mock ? `実際の運用では、委員会の記録用に ${recordBcc} にも BCC で届きます（デモでは送られません）。` : `委員会の記録用に ${recordBcc} にも BCC で届きます。`}
                </p>
              )}
              <label htmlFor={`${p}-reply-to`}>返信先（任意）</label>
              <input
                id={`${p}-reply-to`}
                type="text"
                list={`${p}-reply-to-list`}
                autoComplete="off"
                value={draft.replyTo ?? ''}
                onChange={(e) => edit('replyTo', e.target.value)}
                aria-describedby={`${p}-reply-to-hint`}
                {...field('replyTo')}
                data-testid="compose-reply-to"
              />
              <datalist id={`${p}-reply-to-list`}>
                {options.from
                  .filter((f) => f.mailboxId !== draft.mailboxId)
                  .map((f) => (
                    <option key={f.mailboxId} value={f.address}>
                      {f.name}
                    </option>
                  ))}
              </datalist>
              {errorOf('replyTo')}
              <p className="field-hint" id={`${p}-reply-to-hint`}>
                空欄なら、相手の返信は差出人のアドレスに届きます。別のアドレスで返信を受けたいときだけ、1 件入力します。
              </p>
            </>
          ) : (
            <button
              type="button"
              className="quiet compose-more-toggle"
              aria-expanded={false}
              onClick={() => {
                setMore(true);
                requestAnimationFrame(() => ccInput.current?.focus());
              }}
              data-testid="compose-more"
            >
              ＋ CC・BCC・返信先
            </button>
          )}
          {!table && (
            <MailLabelPicker
              idPrefix={p}
              to={draft.to}
              cc={draft.cc}
              bcc={draft.bcc}
              fromAddress={from?.address ?? ''}
              maxRecipients={options.maxRecipients}
              onAppend={(key, people) => {
                editWith(key, (text) => appendRecipients(text, people));
                if (key !== 'to') setMore(true);
              }}
              onRemove={(key, addresses) => editWith(key, (text) => removeRecipients(text, addresses))}
              disabled={busy}
              // The demo's sending has no labels of received mail to pick from (its inbox is the synthetic one): contacts only.
              mailLabels={!mock}
            />
          )}
          {options.connect && (
            <MailSheetPicker
              view={options.connect}
              pick={sheetPick}
              sheet={sheet}
              to={draft.to}
              cc={draft.cc}
              bcc={draft.bcc}
              fromAddress={from?.address ?? ''}
              maxRecipients={options.maxRecipients}
              onAppend={(key, people) => {
                editWith(key, (text) => appendRecipients(text, people));
                if (key !== 'to') setMore(true);
              }}
              onRemove={(key, addresses) => editWith(key, (text) => removeRecipients(text, addresses))}
              // A reply answers one message; a returned mail to fixed recipients stays one; 個人情報送信モード keeps no text.
              onMerge={onBatch && !privately && !draft.replyToReceiptId && (!resubmit || resubmit.table) ? mergeTo : null}
              privately={privately}
              merging={!!table}
              disabled={busy}
            />
          )}
          {beforeBot && (
            <p className="status ok compose-bot-used" role="status" ref={usedLine} data-testid="compose-bot-used">
              <span>{draft.replyToReceiptId ? '本文に Bot の草案を挿入しました。' : '件名と本文に Bot の草案を挿入しました。'}【 】の箇所を埋め、宛先・日時・金額などを確認してから送信してください。</span>
              <button type="button" className="quiet" onClick={undoBotDraft} data-testid="compose-bot-undo">
                元に戻す
              </button>
            </p>
          )}
          <label htmlFor={`${p}-subject`}>件名</label>
          <input
            id={`${p}-subject`}
            ref={subjectInput}
            type="text"
            value={draft.subject}
            onChange={(e) => edit('subject', e.target.value)}
            onFocus={() => {
              lastField.current = 'subject';
              usedFields.current.add('subject');
            }}
            {...(privately ? { 'aria-describedby': `${p}-subject-hint` } : {})}
            {...field('subject')}
            data-testid="compose-subject"
          />
          {errorOf('subject')}
          {table && <MergeColumns columns={table.columns} where="件名か本文" onInsert={insertColumn} disabled={busy} />}
          {privately && (
            <p className="field-hint" id={`${p}-subject-hint`} data-testid="compose-private-subject">
              件名は記録に残り、委員全員に見えます。
            </p>
          )}
          {choices.length > 1 ? (
            <div className="compose-body-head">
              <label htmlFor={`${p}-body`}>本文</label>
              <span className="compose-signature">
                <label htmlFor={`${p}-signature`}>署名</label>
                <select id={`${p}-signature`} value={inBody?.id ?? ''} onChange={(e) => changeSignature(e.target.value)} disabled={busy} data-testid="compose-signature">
                  {!inBody && (
                    <option value="" disabled>
                      （本文で編集済み）
                    </option>
                  )}
                  {choices.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>
              </span>
            </div>
          ) : (
            <label htmlFor={`${p}-body`}>本文</label>
          )}
          <textarea id={`${p}-body`} className="compose-body" ref={bodyInput} rows={14} value={draft.body} onChange={(e) => edit('body', e.target.value)} onFocus={() => { lastField.current = 'body'; usedFields.current.add('body'); }} {...field('body')} data-testid="compose-body" />
          {errorOf('body')}
          <div className="compose-files">
            <span className="compose-files-label">添付ファイル</span>
            {fileCount > 0 && (
              <ul>
                {kept.map((a) => (
                  <li key={`kept-${a.idx}`}>
                    <span className="compose-file-name">{a.filename}</span> <span className="hint">{fmtSize(a.size)}・前回の添付</span>
                    <button
                      type="button"
                      className="quiet"
                      aria-label={`${a.filename} を削除`}
                      onClick={() => {
                        setKept((all) => all.filter((k) => k.idx !== a.idx));
                        setPreview(null);
                      }}
                    >
                      削除
                    </button>
                  </li>
                ))}
                {files.map((f, i) => (
                  <li key={`${f.name}-${i}`}>
                    <span className="compose-file-name">{f.name}</span> <span className="hint">{fmtSize(f.size)}</span>
                    <button
                      type="button"
                      className="quiet"
                      aria-label={`${f.name} を削除`}
                      onClick={() => {
                        setFiles((all) => all.filter((_, j) => j !== i));
                        setPreview(null);
                      }}
                    >
                      削除
                    </button>
                  </li>
                ))}
              </ul>
            )}
            <label className="button secondary compose-file-button">
              ファイルを選ぶ
              <input ref={fileInput} type="file" multiple className="sr-only" onChange={(e) => addFiles(e.target.files)} data-testid="compose-files" />
            </label>
            <p className="hint">
              合わせて {fmtSize(options.maxAttachmentBytes)} まで{fileCount > 0 ? `（いま ${fileCount} 個・${fmtSize(size)}）` : ''}
            </p>
            {errorOf('attachments')}
          </div>
          {dueHere && (
            <div className="compose-due">
              <label htmlFor={`${p}-reply-due`}>回答期限（任意）</label>
              <input id={`${p}-reply-due`} type="date" min={today} value={replyDue} onChange={(e) => changeDue(e.target.value, dueSentence)} disabled={busy} {...field('replyDue')} data-testid="compose-reply-due" />
              <p className="hint">期限を入力すると、送信したスレッドは「返事待ち」になり、相手の返信が届くまで期限の一覧に出ます。</p>
              {replyDue && isDueDate(replyDue) && (
                <label className="confirm-check plain">
                  <input type="checkbox" checked={dueSentence} onChange={(e) => changeDue(null, e.target.checked)} disabled={busy} />
                  本文の末尾に「{replyDueSentence(replyDue, today)}」を入れる
                </label>
              )}
              {errorOf('replyDue')}
            </div>
          )}
          {draft.replyToReceiptId && (
            <label className="confirm-check plain">
              <input type="checkbox" checked={markDone} onChange={(e) => setMarkDone(e.target.checked)} />
              送信したら、このスレッドを「完了」にする
            </label>
          )}
          {needsApproval && (
            <>
              <label htmlFor={`${p}-note`}>校閲者への申し送り（任意）</label>
              <textarea
                id={`${p}-note`}
                rows={2}
                value={note}
                onChange={(e) => {
                  setNote(e.target.value);
                  setPreview(null);
                  setConfirmed(false);
                }}
                aria-describedby={`${p}-note-hint`}
                {...field('note')}
                data-testid="compose-note"
              />
              {errorOf('note')}
              <p className="field-hint" id={`${p}-note-hint`}>
                見てほしい所や急ぎの事情があれば書きます。この受信箱の校閲者に見えます。相手には送信されません。
              </p>
            </>
          )}
          {table ? (
            <p className={`field-hint ${sendAt ? 'caution' : ''}`} data-testid="merge-no-time">
              差し込み送信では、送信する日時を指定できません。{timeNotUsed}
              {needsApproval ? '承認されると' : '次の画面で確認して送信すると'}、すぐに始まります。
            </p>
          ) : !privately && (
            <>
              <label htmlFor={`${p}-send-at`}>{needsApproval ? '送信の希望日時（任意）' : '送信する日時（任意）'}</label>
              <SendTimeInput
                id={`${p}-send-at`}
                value={sendAt}
                onChange={(value) => {
                  setSendAt(value);
                  setErrors((e) => ({ ...e, sendAt: undefined }));
                }}
                error={errors.sendAt}
                hint={needsApproval ? '空欄なら、承認されたときに送信されます。日時は、校閲者が承認するときに変えることもあります。' : `空欄なら、すぐ${verb}します。`}
                clearable
                disabled={busy}
                inputRef={sendAtField}
                testId="compose-send-at"
              />
            </>
          )}
          <div className="actions">
            <button type="submit" data-testid="compose-check">
              {needsApproval ? '依頼内容を確認' : '送信内容を確認'}
            </button>
            <button type="button" className="secondary" onClick={onCancel} data-testid="compose-cancel">
              {cancelLabel}
            </button>
          </div>
        </form>
      ) : (
        <div className="compose-preview" data-testid="compose-preview">
          <h4 ref={intoView} tabIndex={-1}>{needsApproval ? '依頼内容の確認' : '送信内容の確認'}</h4>
          {privately && (
            <p className="status info" role="note" data-testid="preview-private">
              個人情報送信モードで{verb}します。本文と添付は委員会側に残さず、宛先・件名・添付の個数・用件のメモなどの記録だけを残します。
            </p>
          )}
          <dl>
            <dt>差出人</dt>
            <dd>
              {options.fromName} &lt;{from?.address}&gt;
            </dd>
            {preview.replyTo && (
              <>
                <dt>返信先</dt>
                <dd data-testid="preview-reply-to">
                  {preview.replyTo} <span className="hint">（相手の返信はこのアドレスに届きます）</span>
                </dd>
              </>
            )}
            <dt>宛先</dt>
            {table ? (
              <dd data-testid="preview-table">
                「{table.source}」の {n(mergedCount)} 行に 1 通ずつ（合わせて {n(mergedCount)} 通）
              </dd>
            ) : (
              <dd data-testid="preview-to">
                {preview.to.join('、')}
                {splitRecipients(draft.to).length === 0 && <span className="hint">（宛先が空のため、差出人のアドレスを自動で入れました）</span>}
              </dd>
            )}
            {preview.cc.length > 0 && (
              <>
                <dt>CC</dt>
                <dd>
                  {preview.cc.join('、')}
                  {table && <span className="hint">（1 通ごとに届きます）</span>}
                </dd>
              </>
            )}
            {(preview.bcc.length > 0 || recordBcc) && (
              <>
                <dt>BCC</dt>
                <dd>
                  {preview.bcc.join('、')}
                  {preview.bcc.length > 0 && recordBcc ? '、' : ''}
                  {recordBcc && <span className="hint">{recordBcc}（記録用・自動）</span>}
                  {table && preview.bcc.length > 0 && <span className="hint">（1 通ごとに届きます）</span>}
                </dd>
              </>
            )}
            {!table && (
              <>
                <dt>件名</dt>
                <dd data-testid="preview-subject">{draft.subject}</dd>
              </>
            )}
            {fileCount > 0 && (
              <>
                <dt>添付</dt>
                <dd>{[...kept.map((a) => `${a.filename}（${fmtSize(a.size)}）`), ...files.map((f) => `${f.name}（${fmtSize(f.size)}）`)].join('、')}</dd>
              </>
            )}
            {preview.replyDue && (
              <>
                <dt>回答期限</dt>
                <dd data-testid="preview-reply-due">
                  {japaneseDay(preview.replyDue, today)}まで <span className="hint">（送信したあと、{table ? 'それぞれのスレッド' : 'このスレッド'}は「返事待ち」になります）</span>
                </dd>
              </>
            )}
            {preview.sendAt && (
              <>
                <dt>{needsApproval ? '希望日時' : '送信日時'}</dt>
                <dd data-testid="preview-send-at">{sendAtLabel(preview.sendAt)}</dd>
              </>
            )}
            {privately && (
              <>
                <dt>用件</dt>
                <dd data-testid="preview-private-memo">{memo.trim() ? <span className="private-memo-text">{memo.trim()}</span> : <span className="hint">（メモなし）</span>}</dd>
              </>
            )}
          </dl>
          {table && timeNotUsed && (
            <p className="status warning" role="status" data-testid="preview-time-unused">
              {timeNotUsed}
              {needsApproval ? '承認される' : '送信する'}と、すぐに始まります。
            </p>
          )}
          {!privately && !dueHere && replyDue.trim() !== '' && (
            <p className="status warning" role="status" data-testid="preview-due-unavailable">
              この受信箱では回答期限を付けられないため、期限は付きません。
            </p>
          )}
          {table ? (
            <MergePreview
              rows={merged}
              onSend={(key, on) => {
                setRowChoice((c) => new Map(c).set(key, on));
                setConfirmed(false);
              }}
              at={rowAt}
              onAt={setRowAt}
              message={shownMessage}
              unit="通"
              busy={busy}
            />
          ) : (
            <pre className="mail-text compose-preview-body" data-testid="preview-body">
              {preview.body}
            </pre>
          )}
          {draft.replyToReceiptId && markDone && <p className="hint">送信したあと、このスレッドを「完了」にします。</p>}
          {needsApproval && note.trim() && (
            <p className="hint approval-note" data-testid="preview-note">
              校閲者への申し送り：{note.trim()}
            </p>
          )}
          {!table && recipientCount > MANY_RECIPIENTS && (
            <p className="status warning" role="status" data-testid="compose-many">
              宛先・CC・BCC を合わせて {recipientCount} 件に送信します。宛先に間違いがないか確認してください。
            </p>
          )}
          {table ? (
            <MergeChecks findings={mergedFindings} clean="署名・宛名・書きかけ・添付・日付と曜日・宛先で、気になる点は見つかりませんでした。" onShow={showRow} testId="compose-screen" />
          ) : (
            <section className="compose-screen" aria-labelledby={`${p}-screen-title`} data-testid="compose-screen">
              <h5 id={`${p}-screen-title`}>送信前のチェック</h5>
              {findings.length === 0 ? (
                <p className="status ok">署名・宛名・書きかけ・添付・日付と曜日・宛先で、気になる点は見つかりませんでした。</p>
              ) : (
                <ul>
                  {findings.map((f) => (
                    <li key={f.text} className={`screen-${f.level}`}>
                      <strong>{f.level === 'warning' ? '注意' : '参考'}</strong> {f.text}
                    </li>
                  ))}
                </ul>
              )}
            </section>
          )}
          {warnings > 0 ? (
            <label className="confirm-check">
              <input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} disabled={busy || locked || (!!table && mergedCount === 0)} data-testid="compose-confirm" />
              注意 {warnings} 件を確認したうえで、{willGo}
            </label>
          ) : (
            <p className="hint">{willGo}。</p>
          )}
          <div className="actions">
            <button type="button" onClick={() => void send()} disabled={(warnings > 0 && !confirmed) || busy || locked || (!!table && mergedCount === 0)} data-testid="compose-send">
              {table && !needsApproval ? (busy ? '送信開始中…' : `${n(mergedCount)} 通を${verb}する`) : needsApproval ? (busy ? '依頼中…' : '承認を依頼する') : busy ? (preview.sendAt ? '予約中…' : '送信中…') : sendLabel}
            </button>
            <button type="button" className="secondary" disabled={busy} onClick={() => setPreview(null)}>
              編集に戻る
            </button>
          </div>
        </div>
      )}
      {message && (
        <p className={`status ${message.kind}`} role="alert" data-testid="compose-message">
          <span>{message.text}</span>
          {message.batchId && onOpenBatch && (
            <button type="button" className="secondary" onClick={() => onOpenBatch(message.batchId!)} data-testid="compose-made-open">
              {resubmit || needsApproval ? '依頼を開く' : '進み具合を見る'}
            </button>
          )}
        </p>
      )}
      {/* Its text would go to the Bot: not offered in 個人情報送信モード. */}
      {!privately && <MailReview subject={draft.subject} body={draft.body} toNames={toNames} fromName={options.fromName} signatures={signatureTexts(options, draft.mailboxId)} meta={meta} />}
    </section>
  );
}
