// Committee mailbox API contract (Discord login with SMM_MAIL_DIR): the parts the synthetic test
// version does not have. Thread, message and handling views are the shared ones in api.ts.
import type { Persona } from './api.js';
import type { ConnectView } from './connect.js';
import type { SignatureChoices, SignatureParts } from './signature.js';

/** GET /api/mail/status: whether the mailbox exists here and whether this device must type the password again. */
export interface MailStatusResponse {
  enabled: boolean;
  /** False while the mailbox is open only to the trial accounts and this account is not one of them. */
  canOpen: boolean;
  /** No mail use on this device for `idleHours`: the password is needed again before mail opens. */
  reauthRequired: boolean;
  idleHours: number;
  /** Unhandled messages across all mailboxes, each counted once; null while the mailbox cannot be opened. */
  unhandledTotal: number | null;
  /** Mail waiting for an approval (2026-11-11); null while the mailbox cannot be opened, absent without sending or on an older server. */
  approvals?: MailApprovalCounts | null;
  /** The server lists sent mail (GET /api/mail/sent, 2026-11-23); absent while the mailbox cannot be opened, or on an older server. */
  sentBox?: true;
}

/**
 * GET /api/demo/mail (2026-12-16): the demo's sending (its full data), for a synthetic current member. The counts of
 * the approvals and the 送信箱, as /api/mail/status gives them on the committee mailbox.
 */
export interface DemoMailStatusResponse {
  approvals: MailApprovalCounts;
  sentBox: true;
}

/** Error code of a mail request that needs the password again. */
export const REAUTH_REQUIRED = 'reauth_required';

/** GET /api/mail/admin/access (access administrators). */
export interface MailAccessResponse {
  people: Persona[];
  mailboxes: { id: string; name: string; address: string }[];
  /** Edit grants: the person may change status, assignee, labels and notes of mail in that mailbox. */
  grants: { userId: string; mailboxId: string }[];
  /** Send grants: the person may send mail with that mailbox's address as From. */
  sendGrants: { userId: string; mailboxId: string }[];
  /** Mailboxes the server can send from; null when sending is not set up on this server. */
  sendable: string[] | null;
  /** Departments that can be granted (those of the listed people, temporary staff left out). */
  departments: string[];
  /** Grants to a department: everyone in it, now or later, has them (2026-10-26). */
  departmentGrants: { department: string; mailboxId: string; kind: 'edit' | 'send' | 'review' }[];
  /** Review grants (2026-11-11): the person may approve, change and return mail that waits for an approval in that mailbox. */
  reviewGrants?: { userId: string; mailboxId: string }[];
  /** People whose mail from that mailbox always waits for an approval, even with a send grant (2026-11-11). */
  approvalRequired?: { userId: string; mailboxId: string }[];
  ingest: { messages: number; latestStoredAt: string | null; sources: Record<string, number> };
}

/** A person and a mailbox: one 承認必須 mark. */
export interface MailApprovalMark {
  userId: string;
  mailboxId: string;
}

/** PUT /api/mail/admin/access/approval (2026-11-23): 承認必須 for many people and mailboxes at once. */
export interface MailApprovalMarksRequest {
  items: MailApprovalMark[];
  approval: boolean;
  /** Puts back the marks an earlier change took away, with the rules of one tick (sending and reviewers are not checked). */
  restore?: boolean;
}

/**
 * Why a mark was not set: `mailbox` the server cannot send from it, `person` the account is gone, `cannot_send`
 * the person has no send grant there (their mail waits already, so the mark would change nothing), `no_reviewer`
 * nobody but the person reviews that mailbox (with the mark, their mail from it could not be sent at all).
 */
export type MailApprovalMarkSkip = 'mailbox' | 'person' | 'cannot_send' | 'no_reviewer';

export interface MailApprovalMarksResponse {
  access: MailAccessResponse;
  /** The marks that were set or removed now (the others were already so, or skipped). */
  changed: MailApprovalMark[];
  skipped: (MailApprovalMark & { reason: MailApprovalMarkSkip })[];
}

/** The department of temporary staff accounts: never granted mail (they use the rental screen only). */
export const TEMPORARY_STAFF_DEPARTMENT = '臨時スタッフ';

/**
 * The departments of a person, from the label the Discord login gives: the department names of their roles
 * joined with "・", or "委員" when they have none.
 */
export function departmentsOfLabel(roleLabel: string): string[] {
  if (roleLabel.trim() === '委員') return [];
  return [...new Set(roleLabel.split('・').map((d) => d.trim()).filter(Boolean))];
}

// ---- sending from the app (SMTP of the committee's Gmail account, per-mailbox send grants)

/** GET /api/mail/send/options: what the signed-in person can send. */
export interface MailSendOptions {
  /** Sending is set up on this server. */
  enabled: boolean;
  /**
   * Addresses this person may write mail from, in mailbox order: those they send from at once, and those where their
   * mail waits for an approval (`approvalMailboxIds`). Empty: this person cannot write mail.
   */
  from: { mailboxId: string; name: string; address: string }[];
  /** From mailboxes where this person's mail is sent only after a reviewer approves it (2026-11-11); absent: none. */
  approvalMailboxIds?: string[];
  /** Display name of the From line. */
  fromName: string;
  /** Added to every message as BCC (the committee archive), or null. */
  bcc: string | null;
  /** From mailboxes this person may also put a reply deadline on (the edit or the send grant there); empty when none (2026-11-03). */
  dueMailboxIds?: string[];
  maxAttachmentBytes: number;
  /** To, Cc and Bcc together, the archive BCC not counted. */
  maxRecipients: number;
  /** The signed-in person's name (for the signature). */
  senderName: string;
  /** What the committee's signature is made of (2026-11-10); absent on an older server: the old signature. */
  signature?: SignatureParts;
  /** The person's own mail signatures and the one to start with (2026-12-07); absent on an older server: the standard one. */
  signaturePresets?: SignatureChoices;
  /**
   * The demo's sending (2026-12-16, its full data): nothing goes out; a sent mail is only recorded in the demo's 送信箱.
   * The screens say 模擬送信. Absent on the committee mailbox.
   */
  mock?: true;
  /** Recipients from a spreadsheet and one mail for each row (2026-12-31, connect.ts); absent: off on this server. */
  connect?: ConnectView;
  /**
   * 個人情報送信モード (2026-12-31) can be used here; absent: this server has no way to send without a copy.
   * `committeeDomains`: a recipient on one of them is the committee itself, where the mail would be kept.
   */
  privateSend?: { committeeDomains: string[] };
}

/**
 * 個人情報送信モード (2026-12-31, docs/mail-private.md): a mail with a copy of an ID card or the like. Its text and its
 * files are kept nowhere on the committee's side: no BCC to the archive, no copy in the account's sent mail, nothing in
 * the mailbox. What is kept is that it was sent: when, by whom, from which mailbox, to whom, its subject, how many files,
 * and this memo. Everyone who reads the committee mail sees that.
 */
export interface MailPrivateSend {
  /** 用件のメモ: what it was for, in the sender's words; may be empty. Never sent to the other side. */
  memo: string;
}

/** The "message" part of POST /api/mail/send (multipart/form-data; files are the "attachments" parts). */
export interface MailSendRequest {
  /** Made by the screen once per message: sending again with it never sends the message twice. */
  clientToken: string;
  mailboxId: string;
  /** "名前 <address>" or "address", as typed. */
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  body: string;
  /** Reply: the message answered; the reply continues its thread. */
  replyToReceiptId: string | null;
  /** Reply: set the whole thread to 完了 once it is sent. */
  markThreadDone: boolean;
  /** Reply-To: one "名前 <address>" or "address" that answers should go to instead of From; null or empty for none. */
  replyTo?: string | null;
  /** Reply deadline (YYYY-MM-DD): the message then waits for the partner's reply (2026-11-03). Null or absent: none. */
  replyDue?: string | null;
  /**
   * When to send it (an ISO instant, 2026-12-31). Null or absent: at once. For mail that waits for an approval it is the
   * author's wish: the reviewer chooses the time when approving.
   */
  sendAt?: string | null;
  /** 個人情報送信モード: null or absent for any other mail. It has no `sendAt` and no `replyDue`. */
  privateSend?: MailPrivateSend | null;
}

/** POST /api/mail/send with a `sendAt`: kept until then (予約送信, 2026-12-31). It is read under 承認待ち・予約. */
export interface MailScheduledResponse {
  status: 'scheduled';
  requestId: string;
  sendAt: string;
}

export interface MailSendResponse {
  status: 'sent';
  /** The sent message in the mailbox; null when only the account's own copy (collected within minutes) will show it. */
  receiptId: string | null;
  threadId: string | null;
  threadDone: boolean;
  /** The reply deadline as kept: 'set', 'failed' (the mail is sent; set it again on the screen), or 'none' (none asked). */
  replyWait?: 'none' | 'set' | 'failed';
  /** How many mails this person sent within the last hour, this one included; only above MANY_SENDS_AN_HOUR. */
  recentSends?: number;
  /** Sent in 個人情報送信モード: no message is kept (receiptId is null; threadId is the thread it answers, if any). */
  privateSend?: true;
}

/**
 * Above this many mails an hour the sender is told how many went out (2026-12-31, the chair: no limit, only a notice).
 * Nothing is refused: the number is there to be noticed when it is not their own doing.
 */
export const MANY_SENDS_AN_HOUR = 30;

/** Above this many recipients the check before sending says how many the mail goes to (a notice, never a refusal). */
export const MANY_RECIPIENTS = 30;

/**
 * Mail to BCC alone: a mail needs an address in To, so it goes to the committee's own From address, as is usual for
 * mail to many people who do not know each other. The other mail keeps its To, and so does one in 個人情報送信モード
 * (`privately`): its text and files would stay in that mailbox.
 */
export function toOrSender(to: string[], bcc: string[], fromAddress: string, privately = false): string[] {
  return !privately && to.length === 0 && bcc.length > 0 ? [fromAddress] : to;
}

/** Why a mail with nobody in To is not sent. */
export const toMissing = (privately = false): string =>
  privately
    ? '宛先を入力してください。個人情報送信モードでは、BCC だけでは送信できません（宛先の代わりに入る委員会のアドレスに、本文と添付が残るため）。'
    : '宛先を入力してください。BCC だけで送信するときは、空のままで構いません。';

/** Why a mail to more than `max` recipients (To, Cc and Bcc) is not sent, and what to do. */
export function tooManyRecipients(count: number, max: number): string {
  const why = max === 99 ? 'Gmail が 1 通で送れるのは 100 件までで、記録用の BCC に 1 件使うため、' : '';
  return `${why}1 通の宛先・CC・BCC は合わせて ${max} 件までです（いま ${count} 件）。宛先を ${max} 件以下に分けて、${Math.ceil(count / max)} 通で送信してください。`;
}

/** Error code: the connection ended after the message was handed over; it may have been sent. Do not send it again. */
export const SEND_UNKNOWN = 'send_unknown';
/** Error code: this message (its clientToken) is being sent right now, or was sent. */
export const SEND_DUPLICATE = 'send_duplicate';

/** Error code of POST /api/mail/send: this person's mail from that mailbox needs an approval (POST /api/mail/approvals). */
export const APPROVAL_NEEDED = 'approval_needed';

// ---- approval before sending (2026-11-11): a member's mail waits until a reviewer of the From mailbox approves it

/**
 * pending: waits for a reviewer. returned: sent back with a comment; the author changes it and asks again, or
 * withdraws it. sending: approved, being handed to the mail server. sent. unknown: approved, but the connection
 * ended while it was handed over (it may have been sent; never sent again). withdrawn: taken back by the author.
 * Since 2026-12-31 — scheduled: approved (or needing no approval), sent by the server at its time. stopped: the author
 * cancelled the scheduled send, or a scheduled mail that needs no approval could not be sent; the author changes it and
 * sends or asks again, or withdraws it.
 */
export const MAIL_APPROVAL_STATES = ['pending', 'returned', 'scheduled', 'stopped', 'sending', 'sent', 'unknown', 'withdrawn'] as const;
export type MailApprovalState = (typeof MAIL_APPROVAL_STATES)[number];

export const MAIL_APPROVAL_STATE_LABELS: Record<MailApprovalState, string> = {
  pending: '承認待ち',
  returned: '差し戻し',
  scheduled: '予約済み',
  stopped: '未送信',
  sending: '送信中',
  sent: '送信済み',
  unknown: '送信できたか不明',
  withdrawn: '取り下げ',
};

export const MAIL_APPROVAL_NOTE_MAX = 10_000;
export const MAIL_APPROVAL_COMMENT_MAX = 10_000;

/** GET /api/mail/status: what waits for this person. */
export interface MailApprovalCounts {
  /** Requests this person may approve (others' mail in the mailboxes they review). */
  toReview: number;
  /** This person's own requests that were sent back. */
  returned: number;
  /** This person's own scheduled mail that could not be sent at its time (2026-12-31); absent: none. */
  failed?: number;
  /** Mail a connection asked for that needs this person: it waits to be sent, or nobody can tell whether it went out (設定 › 外部との連携, 2027-01-01); absent: none. */
  asked?: number;
  /** The same of the official LINE. */
  askedLine?: number;
}

/** What a request would send; the same fields as MailSendRequest without the token. */
export interface MailApprovalMessage {
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  body: string;
  replyTo: string | null;
  replyDue: string | null;
  replyToReceiptId: string | null;
  markThreadDone: boolean;
  /** When the author wants it sent (an ISO instant, 2026-12-31); null or absent (older requests): once it is approved. */
  sendAt?: string | null;
  /** The files, named once a reviewer changed them (what they are now, and in `submitted` what the author attached). */
  attachments?: { filename: string; size: number }[];
  /** 個人情報送信モード: its text (`body` is then empty) and files are deleted once it is sent or withdrawn. */
  privateSend?: MailPrivateSend | null;
}

/** The fields a reviewer may change before approving. */
export const MAIL_APPROVAL_EDIT_FIELDS = ['to', 'cc', 'bcc', 'subject', 'body', 'replyTo', 'replyDue', 'attachments'] as const;
export type MailApprovalEditField = (typeof MAIL_APPROVAL_EDIT_FIELDS)[number];

export const MAIL_APPROVAL_FIELD_LABELS: Record<MailApprovalEditField, string> = {
  to: '宛先',
  cc: 'CC',
  bcc: 'BCC',
  subject: '件名',
  body: '本文',
  replyTo: '返信先',
  replyDue: '回答期限',
  attachments: '添付ファイル',
};

export interface MailApprovalSummary {
  id: string;
  state: MailApprovalState;
  version: number;
  mailbox: { id: string; name: string; address: string };
  subject: string;
  /** The To recipients as written. */
  to: string[];
  authorName: string;
  /** The signed-in person wrote it. */
  mine: boolean;
  /** The signed-in person may approve, change or return it now. */
  canReview: boolean;
  createdAt: string;
  updatedAt: string;
  /** Who approved or returned it, and when; null while nobody has. */
  decidedByName: string | null;
  decidedAt: string | null;
  /** When it will be sent (scheduled), or the author's wish while nobody has approved it; null: none (2026-12-31). */
  sendAt?: string | null;
  /** Scheduled mail that needs no approval: only its author reads it (2026-12-31). */
  direct?: boolean;
  /** Its time came but the mail server did not take it: the server tries again on its own (2026-12-31). */
  delayed?: boolean;
  /** Asked for in 個人情報送信モード (2026-12-31). */
  privateSend?: true;
}

/** scheduled, rescheduled: detail is the time (ISO). submitted, resubmitted: detail is the author's words to the reviewers. approved: detail is the reviewer's words to the author. sent_on_time: sent by the server at the scheduled time. */
export type MailApprovalAction =
  | 'submitted'
  | 'resubmitted'
  | 'edited'
  | 'returned'
  | 'approved'
  | 'scheduled'
  | 'rescheduled'
  | 'unscheduled'
  | 'sent'
  | 'sent_on_time'
  | 'send_failed'
  | 'send_unknown'
  | 'withdrawn';

export interface MailApprovalDetail extends MailApprovalSummary {
  message: MailApprovalMessage;
  /** What the author asked for, when a reviewer changed it since; null when nothing was changed. */
  submitted: MailApprovalMessage | null;
  /** The fields a reviewer changed since the author asked. */
  changedFields: MailApprovalEditField[];
  /** The author's words to the reviewer. */
  note: string;
  /** The reviewer's words with the return (empty: none were written); null unless it was returned. */
  returnComment: string | null;
  /** 書いた人への申し送り (2026-12-31): the reviewer's words to the author with the approval; null while it is not approved, or none. */
  approvalComment?: string | null;
  /** Why a scheduled send has not gone out: it could not be sent, or is tried again soon (2026-12-31). Null: nothing wrong. */
  sendError?: string | null;
  /** The signed-in person may change the time of this scheduled mail, send it now or cancel it (2026-12-31). */
  canReschedule?: boolean;
  attachments: { idx: number; filename: string; contentType: string; size: number }[];
  /** The thread a reply continues, when it can still be read. */
  replyThread: { threadId: string; subject: string } | null;
  /** The sent message's thread, once sent and stored. */
  sentThreadId: string | null;
  /** The author may put a reply deadline on mail from this mailbox, or the signed-in reviewer may. */
  canSetDue: boolean;
  history: { at: string; actorName: string; action: MailApprovalAction; detail: string | null }[];
}

/** Finished requests one step of 「続きを読む」 adds. */
export const MAIL_APPROVALS_DONE_STEP = 30;

/** GET /api/mail/approvals?done=N (N: how many of the finished ones; absent: MAIL_APPROVALS_DONE_STEP). */
export interface MailApprovalsResponse {
  /** The signed-in person reviews at least one mailbox. */
  reviewer: boolean;
  /** Waiting for the signed-in person's approval, oldest first. */
  review: MailApprovalSummary[];
  /** The signed-in person's own requests that are not finished, newest first. */
  mine: MailApprovalSummary[];
  /** Scheduled mail the person wrote or may review, the next to go first (2026-12-31). */
  scheduled?: MailApprovalSummary[];
  /** Finished ones (sent, withdrawn, unknown) the person wrote or decided, newest first, the latest N. */
  done: MailApprovalSummary[];
  /** There are older finished ones than `done` holds. */
  doneMore?: boolean;
}

/** POST /api/mail/approvals/:id/approve. */
export interface MailApprovalApproveRequest {
  expectedVersion: number;
  /** When to send it (an ISO instant), or null: at once. A request with the author's wish needs one of them. */
  sendAt?: string | null;
  /** 申し送り: words to the author; the mailbox's reviewers read them too. */
  comment?: string;
}

/** POST /api/mail/approvals/:id/schedule: another time for a scheduled mail, or null: now. */
export interface MailApprovalScheduleRequest {
  expectedVersion: number;
  sendAt: string | null;
}

/** The "message" part of POST /api/mail/approvals and PUT /api/mail/approvals/:id (multipart; files are "attachments"). */
export interface MailApprovalSubmitRequest extends MailSendRequest {
  /** Words to the reviewer; may be empty. */
  note: string;
  /** PUT only: the request's version as read, and the attachments kept from it (by idx). */
  expectedVersion?: number;
  keepAttachments?: number[];
  /** PUT only: the screen said the mail goes without an approval from the chosen mailbox. */
  direct?: boolean;
}

/** PATCH /api/mail/approvals/:id (a reviewer changes the mail before approving): JSON, or multipart as above to add files. */
export interface MailApprovalEditRequest {
  expectedVersion: number;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  body: string;
  replyTo: string | null;
  replyDue: string | null;
  /** The files kept (by idx); absent: all of them. */
  keepAttachments?: number[];
}

export const MAIL_SUBJECT_MAX = 300;
export const MAIL_BODY_MAX = 100_000;
/** Files of one mail: what the mailbox can read back when it stores the sent mail (mailbox/parse.ts). Their total size is the limit people meet. */
export const MAIL_ATTACHMENTS_MAX = 200;

const ADDRESS = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;

export const isMailAddress = (value: string): boolean => value.length <= 254 && ADDRESS.test(value);

/** Above the longest name the address book gives (contacts.ts); a longer one is a list that lost its separators. */
const RECIPIENT_NAME_MAX = 500;
/** One recipient as typed: the name and the address, with room to spare. */
export const RECIPIENT_MAX = 900;

/** One recipient as typed: "address", "<address>" or "名前 <address>" (the name may be quoted). Null when it is not one. */
export function parseRecipient(value: string): { name: string | null; address: string } | null {
  const v = value.trim();
  // eslint-disable-next-line no-control-regex
  if (!v || v.length > RECIPIENT_MAX || /[\u0000-\u001f\u007f]/.test(v)) return null;
  const angle = /^(.*?)\s*<([^<>\s]+)>$/.exec(v);
  const address = (angle ? angle[2]! : v).trim();
  if (!isMailAddress(address)) return null;
  const name = angle ? angle[1]!.trim().replace(/^"(.*)"$/, '$1').trim() : '';
  if (/[<>"]/.test(name) || name.length > RECIPIENT_NAME_MAX) return null;
  return { name: name || null, address };
}

/** Recipients typed in one field, separated by commas, semicolons, full-width commas or new lines. */
export function splitRecipients(text: string): string[] {
  const out: string[] = [];
  let current = '';
  let quoted = false;
  for (const ch of text) {
    if (ch === '"') quoted = !quoted;
    if (!quoted && /[,;、，；\n\r]/.test(ch)) {
      if (current.trim()) out.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  if (current.trim()) out.push(current.trim());
  return out;
}

// ---- 送信箱 (2026-11-23): mail sent from the committee mailboxes, newest first

/**
 * sent: the mail server took it (or the account's copy shows it went out). sending: being handed over now.
 * unknown: the connection ended while it was handed over, or a send stopped half way; it may have gone out
 * (never send it again without asking the other side). failed: the mail server refused it; nothing went out.
 */
export const MAIL_SENT_STATES = ['sent', 'sending', 'unknown', 'failed'] as const;
export type MailSentState = (typeof MAIL_SENT_STATES)[number];

export const MAIL_SENT_STATE_LABELS: Record<MailSentState, string> = {
  sent: '送信済み',
  sending: '送信中',
  unknown: '送信できたか不明',
  failed: '送れなかった',
};

export interface MailSentItem {
  /** The stored message (rc_…), or the send (og_…) when no copy of the message is kept. */
  id: string;
  state: MailSentState;
  /** When it was sent (or the send was started, for one not kept). */
  at: string;
  /** The From mailbox; null for mail a member sent from their own address (2026-11-23). */
  mailbox: { id: string; name: string } | null;
  /**
   * Sent from this app (the member who wrote it is known), from the account's Gmail directly with a mailbox's address,
   * or from a member's own address on a committee domain.
   */
  via: 'app' | 'gmail' | 'personal';
  /**
   * The member who wrote it; for a member's own address, the member whose signature names it (設定 › 署名), else the
   * name the mail gives. Null for mail sent from the account's Gmail.
   */
  senderName: string | null;
  /** The thread of the message; null for a send whose message is not kept. */
  threadId: string | null;
  /** Null for a send whose message is not kept (its subject and text are never stored). */
  subject: string | null;
  /** The To recipients as names (or addresses where there is no name); empty for a send whose message is not kept. */
  to: string[];
  /** All recipients: To and CC, and BCC for mail sent from this app. */
  recipients: number;
  /** Null for a send whose message is not kept (its attachments are not recorded). */
  attachments: number | null;
  /** A send whose message is not kept, written as a reply: the thread it answers, while it can be read. */
  replyTo: { threadId: string; subject: string } | null;
  /** Why the mail server refused it (failed only), in words. */
  reason: string | null;
  /**
   * Sent in 個人情報送信モード: the addresses of all its recipients (BCC too), and the memo. `subject` and `attachments`
   * are known; its text and files are kept nowhere, so there is nothing to open.
   */
  privateSend?: { to: string[]; cc: string[]; bcc: string[]; memo: string };
}

/**
 * GET /api/mail/sent: `mailboxId` from one mailbox, `personal=1` from members' own addresses, `mine=1` the signed-in
 * person's, `state=problem` the ones that may not have gone out (unknown, failed).
 */
export interface MailSentResponse {
  items: MailSentItem[];
  total: number;
  page: number;
  pageSize: number;
}
