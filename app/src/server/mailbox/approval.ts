import { randomBytes } from 'node:crypto';
import {
  MAIL_APPROVAL_COMMENT_MAX,
  MAIL_APPROVAL_EDIT_FIELDS,
  MAIL_APPROVAL_FIELD_LABELS,
  MAIL_APPROVAL_NOTE_MAX,
  MAIL_APPROVALS_DONE_STEP,
  SEND_UNKNOWN,
  toOrSender,
  type MailApprovalApproveRequest,
  type MailApprovalCounts,
  type MailApprovalDetail,
  type MailApprovalEditField,
  type MailApprovalEditRequest,
  type MailApprovalMessage,
  type MailApprovalScheduleRequest,
  type MailApprovalsResponse,
  type MailApprovalSubmitRequest,
  type MailApprovalSummary,
  type MailPrivateSend,
  type MailScheduledResponse,
  type MailSendRequest,
} from '../../shared/mailbox.js';
import { DomainError, notFound, type User } from '../domain/types.js';
import { HttpError } from '../http/http-error.js';
import type { CommitteeAddresses } from './addresses.js';
import { type ApprovalNoticeKind, type ApprovalNotifier } from './approval-notice.js';
import {
  changeRequest,
  cutOffPrivateRequests,
  cutOffRequests,
  dueRequests,
  failedCountOf,
  finishedRequestsOf,
  insertRequest,
  messageJson,
  openRequestsOf,
  pendingForReview,
  readMessage,
  requestAttachmentFiles,
  requestAttachments,
  requestById,
  requestBySubmitToken,
  requestHistory,
  returnedCountOf,
  scheduledRequestsOf,
  scheduleOf,
  type RequestAttachment,
  type RequestChange,
  type SendRequestRow,
} from './approval-store.js';
import type { OutgoingAttachment } from './compose.js';
import type { MailboxDefinition } from './config.js';
import { privateMemo } from './private-send.js';
import { SendRefusedError, type MailSender } from './send.js';
import type { MailboxService, People } from './service.js';
import type { MailboxStore } from './store.js';

// Approval before sending (2026-11-11). A member whose mail from a mailbox needs an approval (no send grant
// there, or marked 承認必須) asks for it instead of sending: the mail and its files are kept here. A reviewer of
// that mailbox (the review grant) approves it — it is then sent at once, with the author as the sender of
// record and the reviewer in the request's history — or changes it first, or returns it, with a comment or without.
// The author changes a returned mail (its From mailbox too) and asks again, or withdraws it. Nobody approves their own mail.
// Who reads a request: its author and the reviewers of its mailbox. Anyone else gets "not found".
// Sending at a chosen time (2026-12-31): the author names a time when asking, the reviewer approves for that time,
// another one, or at once, and may leave words for the author (申し送り). The mail then waits as "scheduled": its author
// and the reviewers may change the time, send it now or cancel it. A person who needs no approval schedules their own
// mail the same way (`direct`, read by them alone). sendDue() sends what is due, called every few seconds
// (routes.ts); a mail whose time passed while the app was down is sent when it is up again, however late.
// 個人情報送信モード (2026-12-31, private-send.ts): such a mail can be asked for too, so its text and files are kept here
// until it is sent or withdrawn; then they are deleted (approval-store.ts), and also when nobody knows whether it went out.

/** A request still "sending" after this long was cut off (the app stopped): it may have gone out. */
const SENDING_STALE_MS = 10 * 60_000;
/** A scheduled mail the server did not take for now is tried again after this long, twice as long each time. */
const RETRY_FIRST_MS = 60_000;
const RETRY_LAST_MS = 10 * 60_000;
/** After this many refusals in a row the mail server is likely away: the rest of the due mail waits for the next round. */
const REFUSALS_PER_ROUND = 3;

const validation = (message: string, field: string) => new DomainError('validation', message, { field });
const conflict = () => new DomainError('conflict', '他の人が先にこの依頼を更新しました。最新の内容を確認してから、もう一度操作してください。');
/** The same form again although its mail did not go out, or was cancelled since: it waits as 未送信 (its files numbered anew). */
const keptUnsent = () => new DomainError('conflict', 'このメールは送信されず、「承認待ち・予約」に「未送信」で残っています。この画面を閉じて、そこから開き直して送信してください。');

function messageOf(request: Omit<MailSendRequest, 'clientToken' | 'mailboxId'>): MailApprovalMessage {
  return {
    to: request.to,
    cc: request.cc,
    bcc: request.bcc,
    subject: request.subject.trim(),
    body: request.body,
    replyTo: request.replyTo?.trim() || null,
    replyDue: request.replyDue ?? null,
    replyToReceiptId: request.replyToReceiptId,
    markThreadDone: request.markThreadDone,
    sendAt: request.sendAt ?? null,
    ...(request.privateSend ? { privateSend: { memo: privateMemo(request.privateSend) } } : {}),
  };
}

/** The time a mail is to be sent at, as it is kept: a real one, still ahead. */
function sendTime(value: string, now: Date): string {
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) throw validation('送信する日時は、実在する日時で指定してください。', 'sendAt');
  if (ms <= now.getTime()) throw validation('送信する日時は、今より後にしてください。', 'sendAt');
  return new Date(ms).toISOString();
}

/** Whether a scheduled mail that did not go out may go out later as it is: the mail server was away or busy. */
function retryable(err: unknown): boolean {
  if (err instanceof SendRefusedError) return err.temporary;
  if (err instanceof DomainError) return false;
  if (err instanceof HttpError) return err.status === 409 || err.status >= 500;
  return true;
}

const reasonOf = (err: unknown): string => (err instanceof SendRefusedError ? err.reason : err instanceof DomainError || err instanceof HttpError ? err.message : '送信の途中で問題が起きました。').slice(0, 300);
const codeOf = (err: unknown) => (err instanceof HttpError ? err.body.error : null);

const sameField = (a: MailApprovalMessage, b: MailApprovalMessage, field: MailApprovalEditField) => JSON.stringify(a[field]) === JSON.stringify(b[field]);

function stored(files: OutgoingAttachment[]): Omit<RequestAttachment, 'idx'>[] {
  return files.map((f) => ({ filename: f.filename, content_type: f.contentType, size: f.content.length, content: f.content }));
}

/** Files kept from the version before (they are numbered anew with the added ones). */
const unnumbered = (files: RequestAttachment[]): Omit<RequestAttachment, 'idx'>[] => files.map(({ filename, content_type, size, content }) => ({ filename, content_type, size, content }));
const fileNames = (files: Omit<RequestAttachment, 'idx'>[]) => files.map(({ filename, size }) => ({ filename, size }));

/** The mail as it would go from this mailbox: BCC alone gets its From address in To, so the reviewer reads it there. */
const withTo = <T extends { to: string[]; bcc: string[]; privateSend?: MailPrivateSend | null }>(from: MailboxDefinition, request: T): T => ({ ...request, to: toOrSender(request.to, request.bcc, from.address, !!request.privateSend) });

export class MailApprovals {
  /** The round of sendDue() now running. */
  private round: Promise<void> | null = null;
  private stopping = false;
  /** Scheduled mail that was refused for now: when it is tried again. */
  private readonly retries = new Map<string, { at: number; wait: number }>();

  constructor(
    private readonly store: MailboxStore,
    private readonly addresses: CommitteeAddresses,
    private readonly people: People,
    private readonly service: MailboxService,
    private readonly sender: MailSender,
    /** Tells people on Discord (approval-notice.ts); absent: only the counts on the screens tell. */
    private readonly notifier: ApprovalNotifier | null = null,
  ) {}

  /** The reviewers of a request's mailbox, its author left out. */
  private reviewersOf(row: SendRequestRow): User[] {
    return this.people.list().filter((u) => !u.disabled && u.id !== row.author_id && this.service.grantedMailboxes(u, 'review').has(row.mailbox_id));
  }

  /**
   * Tells the reviewers (a request arrived) or the author (the other steps; not of what they did themselves), and
   * `also` (who approved a mail that then did not go out). Never fails the step it follows.
   */
  private notify(kind: ApprovalNoticeKind, actor: User, id: string, also: User | null = null): void {
    if (!this.notifier) return;
    try {
      const row = requestById(this.store, id);
      if (!row) return;
      const author = this.people.lookup(row.author_id);
      const own = (kind === 'rescheduled' || kind === 'unscheduled') && actor.id === row.author_id;
      const told = kind === 'requested' ? this.reviewersOf(row) : [...(author && !own ? [author] : []), ...(also && also.id !== row.author_id ? [also] : [])];
      const targets = told.filter((u) => !u.disabled);
      if (targets.length === 0) return;
      const message = readMessage(row.message_json);
      const schedule = scheduleOf(this.store, row.id);
      this.notifier({
        kind,
        requestId: row.id,
        version: row.version,
        actor,
        targets,
        mailboxName: this.mailboxOf(row).name,
        authorName: this.name(row.author_id),
        subject: message.subject,
        sendAt: kind === 'requested' ? (message.sendAt ?? null) : row.state === 'scheduled' ? (schedule?.send_at ?? null) : null,
        hasComment: kind === 'requested' ? row.note !== '' : kind === 'returned' ? !!row.return_comment : (kind === 'approved' || kind === 'scheduled') && this.approvalComment(row) !== null,
        direct: schedule?.direct === 1,
      });
    } catch {
      // The step is done; the screens show it.
    }
  }

  private name(userId: string): string {
    return this.people.lookup(userId)?.displayName ?? '（不明な利用者）';
  }

  private mailboxOf(row: SendRequestRow): MailboxDefinition {
    const box = this.addresses.mailboxes.find((m) => m.id === row.mailbox_id);
    if (!box) throw notFound();
    return box;
  }

  private canReview(user: User, row: SendRequestRow): boolean {
    return row.author_id !== user.id && this.service.grantedMailboxes(user, 'review').has(row.mailbox_id);
  }

  private isDirect(row: SendRequestRow): boolean {
    return scheduleOf(this.store, row.id)?.direct === 1;
  }

  /** The request, when this person may read it. */
  private readable(user: User, id: string): SendRequestRow {
    const row = requestById(this.store, id);
    if (!row || user.disabled || (row.author_id !== user.id && (!this.canReview(user, row) || this.isDirect(row)))) throw notFound();
    return row;
  }

  /** 書いた人への申し送り: the reviewer's words with the approval that holds now. */
  private approvalComment(row: SendRequestRow): string | null {
    if (!['scheduled', 'sending', 'sent', 'unknown'].includes(row.state) || this.isDirect(row)) return null;
    return requestHistory(this.store, row.id).findLast((h) => h.action === 'approved')?.detail ?? null;
  }

  private state(row: SendRequestRow, now: Date): SendRequestRow['state'] {
    return row.state === 'sending' && now.getTime() - Date.parse(row.updated_at) > SENDING_STALE_MS ? 'unknown' : row.state;
  }

  private summary(user: User, row: SendRequestRow, now: Date): MailApprovalSummary {
    const box = this.mailboxOf(row);
    const message = readMessage(row.message_json);
    const state = this.state(row, now);
    const schedule = scheduleOf(this.store, row.id);
    return {
      id: row.id,
      state,
      version: row.version,
      mailbox: { id: box.id, name: box.name, address: box.address },
      subject: message.subject,
      to: message.to,
      authorName: this.name(row.author_id),
      mine: row.author_id === user.id,
      canReview: state === 'pending' && this.canReview(user, row),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      decidedByName: row.decided_by ? this.name(row.decided_by) : null,
      decidedAt: row.decided_at,
      sendAt: state === 'scheduled' ? (schedule?.send_at ?? null) : ['pending', 'returned', 'stopped'].includes(state) ? (message.sendAt ?? null) : null,
      ...(schedule?.direct === 1 ? { direct: true } : {}),
      ...(state === 'scheduled' && schedule?.error ? { delayed: true } : {}),
      ...(message.privateSend ? { privateSend: true as const } : {}),
    };
  }

  private detail(user: User, row: SendRequestRow, now: Date): MailApprovalDetail {
    const message = readMessage(row.message_json);
    const submitted = readMessage(row.submitted_json);
    const changedFields = MAIL_APPROVAL_EDIT_FIELDS.filter((f) => !sameField(message, submitted, f));
    const author = this.people.lookup(row.author_id);
    const holders = [user, ...(author ? [author] : [])];
    return {
      ...this.summary(user, row, now),
      message,
      submitted: changedFields.length > 0 ? submitted : null,
      changedFields,
      note: row.note,
      returnComment: row.state === 'returned' ? row.return_comment : null,
      approvalComment: this.approvalComment(row),
      sendError: ['pending', 'scheduled', 'stopped'].includes(row.state) ? (scheduleOf(this.store, row.id)?.error ?? null) : null,
      canReschedule: row.state === 'scheduled',
      attachments: requestAttachments(this.store, row.id).map((a) => ({ idx: a.idx, filename: a.filename, contentType: a.content_type, size: a.size })),
      replyThread: message.replyToReceiptId ? this.replyThread(user, message.replyToReceiptId) : null,
      sentThreadId: row.sent_thread_id,
      canSetDue: !message.privateSend && holders.some((u) => this.service.dueMailboxes(u).has(row.mailbox_id)),
      history: requestHistory(this.store, row.id).map((h) => ({ at: h.at, actorName: this.name(h.actor_id), action: h.action, detail: h.detail })),
    };
  }

  private replyThread(user: User, receiptId: string): { threadId: string; subject: string } | null {
    try {
      const receipt = this.service.getReceipt(user, receiptId);
      return { threadId: receipt.threadId, subject: receipt.subject };
    } catch {
      return null;
    }
  }

  counts(user: User): MailApprovalCounts {
    if (user.disabled) return { toReview: 0, returned: 0 };
    const reviewed = [...this.service.grantedMailboxes(user, 'review')];
    const failed = failedCountOf(this.store, user.id);
    return { toReview: pendingForReview(this.store, reviewed, user.id).length, returned: returnedCountOf(this.store, user.id), ...(failed > 0 ? { failed } : {}) };
  }

  /** `done`: how many of the finished requests to name (「続きを読む」 asks for more). */
  list(user: User, now: Date, done: number = MAIL_APPROVALS_DONE_STEP): MailApprovalsResponse {
    const reviewed = [...this.service.grantedMailboxes(user, 'review')];
    const known = (row: SendRequestRow) => this.addresses.mailboxes.some((m) => m.id === row.mailbox_id);
    const view = (rows: SendRequestRow[]) => rows.filter(known).map((r) => this.summary(user, r, now));
    const finished = finishedRequestsOf(this.store, user.id, done + 1);
    return {
      reviewer: reviewed.length > 0,
      review: view(pendingForReview(this.store, reviewed, user.id)),
      mine: view(openRequestsOf(this.store, user.id)),
      scheduled: view(scheduledRequestsOf(this.store, user.id, reviewed)),
      done: view(finished.slice(0, done)),
      doneMore: finished.length > done,
    };
  }

  get(user: User, id: string, now: Date): MailApprovalDetail {
    return this.detail(user, this.readable(user, id), now);
  }

  attachment(user: User, id: string, idx: number): { filename: string; content: Buffer } {
    const row = this.readable(user, id);
    const file = requestAttachmentFiles(this.store, row.id).find((a) => a.idx === idx);
    if (!file) throw notFound();
    return { filename: file.filename, content: file.content };
  }

  /** 校閲者への申し送り: the author's words to the reviewers with the request. */
  private note(value: string): string {
    const note = value.replace(/\r\n/g, '\n').trim();
    if (note.length > MAIL_APPROVAL_NOTE_MAX) throw validation(`校閲者への申し送りは ${MAIL_APPROVAL_NOTE_MAX.toLocaleString('ja-JP')} 文字までです（いま ${note.length.toLocaleString('ja-JP')} 文字）。`, 'note');
    return note;
  }

  /** A reviewer's words to the author (差し戻しの理由 or 申し送り). */
  private comment(value: string, label: string): string {
    const text = value.replace(/\r\n/g, '\n').trim();
    if (text.length > MAIL_APPROVAL_COMMENT_MAX) throw validation(`${label}は ${MAIL_APPROVAL_COMMENT_MAX.toLocaleString('ja-JP')} 文字までです（いま ${text.length.toLocaleString('ja-JP')} 文字）。`, 'comment');
    return text;
  }

  /** The From mailbox, when this person's mail from it goes through an approval. */
  private approvalMailbox(user: User, mailboxId: string): MailboxDefinition {
    const from = this.service.writeMailboxes(user).approval.has(mailboxId) ? this.sender.sendableMailbox(mailboxId) : null;
    if (!from) throw new DomainError('forbidden', 'この受信箱では承認の依頼ができません（校閲者がいないか、送信できない受信箱です）。権限管理者に確認してください。');
    return from;
  }

  /** Asks for an approval. The same clientToken again (an answer lost on the way) answers with the first request. */
  submit(user: User, asked: MailApprovalSubmitRequest, attachments: OutgoingAttachment[], now: Date): MailApprovalDetail {
    if (user.disabled) throw new DomainError('forbidden', 'このアカウントは利用できません。');
    const known = requestBySubmitToken(this.store, asked.clientToken);
    if (known) {
      if (known.author_id !== user.id) throw conflict();
      return this.detail(user, known, now);
    }
    const from = this.approvalMailbox(user, asked.mailboxId);
    const request = withTo(from, asked);
    const note = this.note(request.note);
    const sendAt = request.sendAt ? sendTime(request.sendAt, now) : null;
    this.sender.check([user], from, request, attachments, new Date(sendAt ?? now));
    const id = `ar_${randomBytes(8).toString('hex')}`;
    insertRequest(
      this.store,
      { id, author_id: user.id, mailbox_id: from.id, message_json: messageJson(messageOf({ ...request, sendAt })), note, submit_token: request.clientToken, send_token: randomBytes(24).toString('hex') },
      stored(attachments),
      now.toISOString(),
    );
    this.notify('requested', user, id);
    return this.detail(user, requestById(this.store, id)!, now);
  }

  /** The mail this person already scheduled with this send token (the same form again after its answer was lost). */
  scheduledByToken(user: User, clientToken: string): MailScheduledResponse | null {
    const row = requestBySubmitToken(this.store, clientToken);
    if (!row || row.author_id !== user.id || !this.isDirect(row)) return null;
    if (row.state === 'stopped') throw keptUnsent();
    return { status: 'scheduled', requestId: row.id, sendAt: scheduleOf(this.store, row.id)?.send_at ?? readMessage(row.message_json).sendAt ?? row.created_at };
  }

  /** Keeps the mail of a person who sends from this mailbox at once until its time (no approval). */
  scheduleDirect(user: User, asked: MailSendRequest, attachments: OutgoingAttachment[], now: Date): MailScheduledResponse {
    if (user.disabled) throw new DomainError('forbidden', 'このアカウントは利用できません。');
    const from = this.sender.directMailbox(user, asked.mailboxId);
    const request = withTo(from, asked);
    const sendAt = sendTime(request.sendAt ?? '', now);
    this.sender.check([user], from, request, attachments, new Date(sendAt));
    const id = `ar_${randomBytes(8).toString('hex')}`;
    insertRequest(
      this.store,
      { id, author_id: user.id, mailbox_id: from.id, message_json: messageJson(messageOf({ ...request, sendAt })), note: '', submit_token: request.clientToken, send_token: randomBytes(24).toString('hex') },
      stored(attachments),
      now.toISOString(),
      sendAt,
    );
    return { status: 'scheduled', requestId: id, sendAt };
  }

  /**
   * The author's new version of a returned mail (or of one whose scheduled send was cancelled or failed), asked again.
   * `keepAttachments` are the files kept from the earlier version; the new files follow them. The From mailbox may be
   * another one (2026-12-31): whether the mail waits for an approval, and whose, is what holds for it now. Mail that
   * needs no approval is scheduled instead, or sent at once.
   */
  async resubmit(user: User, id: string, asked: MailApprovalSubmitRequest, attachments: OutgoingAttachment[], now: Date): Promise<MailApprovalDetail> {
    const row = this.readable(user, id);
    if (row.author_id !== user.id) throw new DomainError('forbidden', '出し直せるのは、書いた本人だけです。');
    // The same form sent again: its answer was lost, or it was sent at once and the mail server refused it.
    if (row.submit_token === asked.clientToken) {
      if (row.state === 'stopped') throw keptUnsent();
      return this.detail(user, row, now);
    }
    if ((row.state !== 'returned' && row.state !== 'stopped') || asked.expectedVersion !== row.version) throw conflict();
    const direct = this.service.writeMailboxes(user).direct.has(asked.mailboxId);
    // The screen asked for an approval and none is needed any more: it would go out at once, which its author did not ask for.
    if (direct && !(asked.direct ?? this.isDirect(row))) throw new DomainError('conflict', 'この受信箱から、承認なしで送信できるようになりました。画面を再読み込みして、内容を確認してから送信してください。');
    const from = direct ? this.sender.directMailbox(user, asked.mailboxId) : this.approvalMailbox(user, asked.mailboxId);
    const request = withTo(from, asked);
    const note = this.note(request.note);
    const sendAt = request.sendAt ? sendTime(request.sendAt, now) : null;
    const keep = new Set(request.keepAttachments ?? []);
    const kept = requestAttachmentFiles(this.store, row.id).filter((a) => keep.has(a.idx));
    const files = [...unnumbered(kept), ...stored(attachments)];
    this.sender.check([user], from, request, files, new Date(sendAt ?? now));
    const message = messageJson(messageOf({ ...request, sendAt }));
    const content: RequestChange = {
      mailbox_id: from.id,
      message_json: message,
      submitted_json: message,
      note,
      submit_token: request.clientToken,
      attachments: files,
      schedule: { send_at: direct ? sendAt : null, direct: direct ? 1 : 0, error: null },
      // Without an approval nobody but the author decides on it any more: who returned it earlier is no longer named.
      ...(direct ? { return_comment: null, decided_by: null, decided_at: null } : {}),
    };
    const done = changeRequest(
      this.store,
      row.id,
      row.version,
      ['returned', 'stopped'],
      { ...content, state: !direct ? 'pending' : sendAt ? 'scheduled' : 'sending' },
      !direct ? { actorId: user.id, action: 'resubmitted', detail: note || null } : sendAt ? { actorId: user.id, action: 'scheduled', detail: sendAt } : [],
      now.toISOString(),
    );
    if (!done) throw conflict();
    if (!direct) this.notify('requested', user, row.id);
    else if (!sendAt) await this.sendNow(requestById(this.store, row.id)!, user, user, null, { state: 'stopped' }, '「承認待ち・予約」の「自分の依頼」に残っているので、少し待ってからもう一度送信してください。', now);
    return this.detail(user, requestById(this.store, row.id)!, now);
  }

  /** The request as a reviewer may act on it now: waiting, in a mailbox they review, at the version they read. */
  private reviewable(user: User, id: string, expectedVersion: number): SendRequestRow {
    const row = this.readable(user, id);
    if (!this.canReview(user, row)) throw new DomainError('forbidden', row.author_id === user.id ? '自分が書いたメールは、自分では承認・差し戻しできません。ほかの校閲者に頼んでください。' : 'この受信箱の校閲権限がありません。');
    if (row.state !== 'pending' || row.version !== expectedVersion) throw conflict();
    return row;
  }

  /**
   * A reviewer changes the mail before approving; what the author asked for stays in submitted_json. The files too
   * (2026-12-31): those of `keepAttachments` stay (absent: all), `added` follow them, and the names of the author's
   * files are kept beside their text. The files taken out are gone. `via`: what they changed it with, when it was not
   * the screen (an AI assistant's connection, 2026-12-31): the history says so.
   */
  edit(user: User, id: string, change: MailApprovalEditRequest, added: OutgoingAttachment[], now: Date, via: string | null = null): MailApprovalDetail {
    const row = this.reviewable(user, id, change.expectedVersion);
    const box = this.mailboxOf(row);
    const current = readMessage(row.message_json);
    const before = requestAttachmentFiles(this.store, row.id);
    const keep = change.keepAttachments ? new Set(change.keepAttachments) : null;
    const kept = keep ? before.filter((a) => keep.has(a.idx)) : before;
    const removed = before.filter((a) => !kept.includes(a));
    const filesChanged = removed.length > 0 || added.length > 0;
    const files = [...unnumbered(kept), ...stored(added)];
    const next: MailApprovalMessage = {
      ...current,
      to: toOrSender(change.to, change.bcc, box.address, !!current.privateSend),
      cc: change.cc,
      bcc: change.bcc,
      subject: change.subject.trim(),
      body: change.body,
      replyTo: change.replyTo?.trim() || null,
      replyDue: change.replyDue,
      ...(filesChanged ? { attachments: fileNames(files) } : {}),
    };
    const changed = MAIL_APPROVAL_EDIT_FIELDS.filter((f) => (f === 'attachments' ? filesChanged : !sameField(current, next, f)));
    if (changed.length === 0) return this.detail(user, row, now);
    const author = this.people.lookup(row.author_id);
    this.sender.check([user, ...(author ? [author] : [])], box, { ...next, mailboxId: row.mailbox_id }, files, now);
    const submitted = readMessage(row.submitted_json);
    // The history outlives the mail: in 個人情報送信モード it says how many files, not their names.
    const named = (files: { filename: string }[]) => (current.privateSend ? `${files.length} 件` : files.map((a) => a.filename).join('、'));
    const filesNote = [removed.length > 0 ? `削除：${named(removed)}` : '', added.length > 0 ? `追加：${named(added)}` : ''].filter(Boolean).join('／');
    const done = changeRequest(
      this.store,
      row.id,
      row.version,
      ['pending'],
      {
        message_json: messageJson(next),
        ...(filesChanged ? { attachments: files } : {}),
        ...(filesChanged && !submitted.attachments ? { submitted_json: messageJson({ ...submitted, attachments: fileNames(before) }) } : {}),
      },
      { actorId: user.id, action: 'edited', detail: `${changed.map((f) => (f === 'attachments' ? `${MAIL_APPROVAL_FIELD_LABELS[f]}（${filesNote}）` : MAIL_APPROVAL_FIELD_LABELS[f])).join('・')}${via ? `（${via}）` : ''}` },
      now.toISOString(),
    );
    if (!done) throw conflict();
    return this.detail(user, requestById(this.store, row.id)!, now);
  }

  returnToAuthor(user: User, id: string, expectedVersion: number, comment: string, now: Date): MailApprovalDetail {
    const row = this.reviewable(user, id, expectedVersion);
    const text = this.comment(comment, '差し戻しの理由');
    const at = now.toISOString();
    if (!changeRequest(this.store, row.id, row.version, ['pending'], { state: 'returned', return_comment: text, decided_by: user.id, decided_at: at }, { actorId: user.id, action: 'returned', detail: text || null }, at)) throw conflict();
    this.notify('returned', user, row.id);
    return this.detail(user, requestById(this.store, row.id)!, now);
  }

  /** The author takes the request back (while it waits, or after it was returned or its scheduled send stopped); its files are deleted. */
  withdraw(user: User, id: string, expectedVersion: number, now: Date): MailApprovalDetail {
    const row = this.readable(user, id);
    if (row.author_id !== user.id) throw new DomainError('forbidden', '取り下げられるのは、書いた本人だけです。');
    if (!changeRequest(this.store, row.id, expectedVersion, ['pending', 'returned', 'stopped'], { state: 'withdrawn', dropAttachments: true }, { actorId: user.id, action: 'withdrawn' }, now.toISOString())) throw conflict();
    return this.detail(user, requestById(this.store, row.id)!, now);
  }

  /**
   * Approves: the mail is sent at once, or (`sendAt`) kept until its time. The request is first marked "sending" (or
   * "scheduled") at the version the reviewer read, so a second approval (or a change meanwhile) is a conflict; the
   * send itself uses the request's own token, so it can never go out twice. A send the mail server refused leaves the
   * request waiting; one cut off on the way is "unknown".
   */
  async approve(user: User, id: string, request: MailApprovalApproveRequest, now: Date): Promise<MailApprovalDetail> {
    const row = this.reviewable(user, id, request.expectedVersion);
    const author = this.people.lookup(row.author_id);
    if (!author || author.disabled) throw new DomainError('forbidden', '書いた人のアカウントが利用できないため、送信できません。差し戻すか、書いた人に確認してください。');
    const message = readMessage(row.message_json);
    // Its text would stay here until then, which this mode is there to avoid.
    if (request.sendAt && message.privateSend) throw validation('個人情報送信モードのメールは、送信する日時を指定できません。「承認して送信」を選んでください。', 'sendAt');
    // A screen from before the scheduled send approves without a time: it does not show the author's wish, and would send now.
    if (request.sendAt === undefined && message.sendAt) throw new DomainError('conflict', '書いた人が、送信する日時を希望しています。画面を再読み込みして、日時を確認してから承認してください。');
    const comment = this.comment(request.comment ?? '', '申し送り') || null;
    const sendAt = request.sendAt ? sendTime(request.sendAt, now) : null;
    const at = now.toISOString();
    const decided = { decided_by: user.id, decided_at: at, schedule: { send_at: sendAt, error: null } };
    const approved = { actorId: user.id, action: 'approved' as const, detail: comment };
    if (sendAt) {
      this.sender.check([user, author], this.sendableMailboxOf(row), { ...message, mailboxId: row.mailbox_id }, requestAttachmentFiles(this.store, row.id), new Date(sendAt));
      if (!changeRequest(this.store, row.id, row.version, ['pending'], { ...decided, state: 'scheduled' }, [approved, { actorId: user.id, action: 'scheduled', detail: sendAt }], at)) throw conflict();
      this.notify('scheduled', user, row.id);
    } else {
      if (!changeRequest(this.store, row.id, row.version, ['pending'], { ...decided, state: 'sending' }, approved, at)) throw conflict();
      await this.sendNow(row, author, user, user, { state: 'pending', decided_by: null, decided_at: null }, '承認待ちのまま残っているので、少し待ってからもう一度「承認して送信」を押してください。', now);
      this.notify('approved', user, row.id);
    }
    return this.detail(user, requestById(this.store, row.id)!, now);
  }

  private sendableMailboxOf(row: SendRequestRow): MailboxDefinition {
    const from = this.sender.sendableMailbox(row.mailbox_id);
    if (!from) throw new DomainError('forbidden', 'この受信箱のアドレスからは送信できない設定です。');
    return from;
  }

  /**
   * Hands a request marked "sending" to the mail server, with its own token. Its thread, when it was stored. `dueFrom`:
   * a mail that goes at its time was checked for that day, so its reply deadline does not stop it when it goes late.
   */
  private async transmit(row: SendRequestRow, author: User, approver: User | null, now: Date, dueFrom: Date = now): Promise<string | null> {
    const message = readMessage(row.message_json);
    const files = requestAttachmentFiles(this.store, row.id).map((a) => ({ filename: a.filename, contentType: a.content_type, content: a.content }));
    const request = { ...message, clientToken: row.send_token, mailboxId: row.mailbox_id };
    const result = this.isDirect(row) ? await this.sender.sendMail(author, request, files, now, dueFrom) : await this.sender.sendApproved(author, approver, request, files, now, dueFrom);
    return result.threadId;
  }

  /** Sends a request marked "sending" because `actor` asked for it now. Not sent: it goes back to `before`, and `again` says what to do. */
  private async sendNow(row: SendRequestRow, author: User, actor: User, approver: User | null, before: RequestChange, again: string, now: Date): Promise<void> {
    try {
      const threadId = await this.transmit(row, author, approver, now);
      changeRequest(this.store, row.id, null, ['sending'], { state: 'sent', sent_thread_id: threadId, dropAttachments: true }, { actorId: actor.id, action: 'sent' }, new Date().toISOString());
    } catch (err) {
      const code = codeOf(err);
      if (code === SEND_UNKNOWN) {
        changeRequest(this.store, row.id, null, ['sending'], { state: 'unknown' }, { actorId: actor.id, action: 'send_unknown' }, new Date().toISOString());
        throw err;
      }
      // Refused before anything went out (a rule of the mail, the mail server): it waits as before.
      changeRequest(this.store, row.id, null, ['sending'], before, { actorId: actor.id, action: 'send_failed', detail: err instanceof Error ? err.message.slice(0, 300) : null }, new Date().toISOString());
      if (code === 'send_failed') throw new HttpError(502, { error: 'send_failed', message: `メールを送信できませんでした。${again}` });
      throw err;
    }
  }

  // ---- scheduled mail (2026-12-31)

  /** A scheduled mail as its author or a reviewer may act on it now, at the version they read. */
  private scheduledRow(user: User, id: string, expectedVersion: number): SendRequestRow {
    const row = this.readable(user, id);
    if (row.state !== 'scheduled' || row.version !== expectedVersion) throw conflict();
    return row;
  }

  /** Another time for a scheduled mail, or (null) now. */
  async schedule(user: User, id: string, request: MailApprovalScheduleRequest, now: Date): Promise<MailApprovalDetail> {
    const row = this.scheduledRow(user, id, request.expectedVersion);
    const author = this.people.lookup(row.author_id);
    if (!author || author.disabled) throw new DomainError('forbidden', '書いた人のアカウントが利用できないため、送信できません。書いた人に確認してください。');
    const approver = row.decided_by ? (this.people.lookup(row.decided_by) ?? null) : null;
    const at = now.toISOString();
    if (request.sendAt) {
      const sendAt = sendTime(request.sendAt, now);
      const message = readMessage(row.message_json);
      this.sender.check([user, author, ...(approver ? [approver] : [])], this.sendableMailboxOf(row), { ...message, mailboxId: row.mailbox_id }, requestAttachmentFiles(this.store, row.id), new Date(sendAt));
      // Without an approval there is no wish beside the time: the form shows this one when its author cancels it.
      const wish = this.isDirect(row) ? { message_json: messageJson({ ...message, sendAt }) } : {};
      if (!changeRequest(this.store, row.id, row.version, ['scheduled'], { ...wish, schedule: { send_at: sendAt, error: null } }, { actorId: user.id, action: 'rescheduled', detail: sendAt }, at)) throw conflict();
      this.retries.delete(row.id);
    } else {
      if (!changeRequest(this.store, row.id, row.version, ['scheduled'], { state: 'sending' }, { actorId: user.id, action: 'rescheduled' }, at)) throw conflict();
      await this.sendNow(row, author, user, approver ?? user, { state: 'scheduled' }, '予約のまま残っているので、予約の日時に送信します。', now);
    }
    this.notify('rescheduled', user, row.id);
    return this.detail(user, requestById(this.store, row.id)!, now);
  }

  /**
   * Cancels a scheduled send. The author gets the mail back (they change it and send or ask again, or withdraw it); a
   * reviewer puts it back among the waiting ones (they change, return or approve it again).
   */
  unschedule(user: User, id: string, expectedVersion: number, now: Date): MailApprovalDetail {
    const row = this.scheduledRow(user, id, expectedVersion);
    const state = row.author_id === user.id ? 'stopped' : 'pending';
    if (!changeRequest(this.store, row.id, row.version, ['scheduled'], { state, decided_by: null, decided_at: null, schedule: { send_at: null, error: null } }, { actorId: user.id, action: 'unscheduled' }, now.toISOString())) throw conflict();
    this.retries.delete(row.id);
    this.notify('unscheduled', user, row.id);
    return this.detail(user, requestById(this.store, row.id)!, now);
  }

  /** Sends the scheduled mail whose time has come, one after another. One round at a time: a call during one waits for it. */
  sendDue(clock: () => Date): Promise<void> {
    this.round ??= this.sendRound(clock).finally(() => {
      this.round = null;
    });
    return this.round;
  }

  /** The app closes: no further mail is taken up, and the one being handed over is waited for. */
  async stop(): Promise<void> {
    this.stopping = true;
    await this.round?.catch(() => undefined);
  }

  private async sendRound(clock: () => Date): Promise<void> {
    this.takeUpCutOff(clock());
    let refusals = 0;
    for (const { id } of dueRequests(this.store, clock().toISOString())) {
      if (this.stopping || refusals >= REFUSALS_PER_ROUND) return;
      if ((this.retries.get(id)?.at ?? 0) > clock().getTime()) continue;
      refusals = (await this.sendOnTime(id, clock)) === 'refused' ? refusals + 1 : 0;
    }
  }

  /** Takes up scheduled mail that was being sent when the app stopped: sent, not sent (again), or nobody knows. */
  private takeUpCutOff(now: Date): void {
    const at = now.toISOString();
    for (const row of cutOffRequests(this.store, new Date(now.getTime() - SENDING_STALE_MS).toISOString())) {
      const actorId = row.decided_by ?? row.author_id;
      const outgoing = this.store.outgoingByToken(row.send_token);
      if (!outgoing || outgoing.status === 'failed') changeRequest(this.store, row.id, row.version, ['sending'], { state: 'scheduled' }, [], at);
      else if (outgoing.status === 'sent') {
        const threadId = outgoing.message_id ? (this.store.message(outgoing.message_id)?.thread_id ?? null) : null;
        changeRequest(this.store, row.id, row.version, ['sending'], { state: 'sent', sent_thread_id: threadId, dropAttachments: true, schedule: { error: null } }, { actorId, action: 'sent_on_time' }, at);
      } else this.sendIsUnknown(row, at);
    }
    this.takeUpCutOffPrivate(now, at);
  }

  /**
   * A mail in 個人情報送信モード that a reviewer sent at once when the app stopped. Any other such request only shows as
   * 送信できたか不明 and keeps its files; the text and files of this one may not stay.
   */
  private takeUpCutOffPrivate(now: Date, at: string): void {
    for (const row of cutOffPrivateRequests(this.store, new Date(now.getTime() - SENDING_STALE_MS).toISOString())) {
      const actorId = row.decided_by ?? row.author_id;
      const outgoing = this.store.outgoingByToken(row.send_token);
      if (!outgoing || outgoing.status === 'failed') {
        // Nothing went out: it waits for a reviewer again.
        changeRequest(this.store, row.id, row.version, ['sending'], { state: 'pending', decided_by: null, decided_at: null }, { actorId, action: 'send_failed', detail: '送信の途中でシステムが止まりました。' }, at);
        continue;
      }
      if (outgoing.status === 'sent') {
        const threadId = outgoing.reply_to_id ? (this.store.message(outgoing.reply_to_id)?.thread_id ?? null) : null;
        changeRequest(this.store, row.id, row.version, ['sending'], { state: 'sent', sent_thread_id: threadId, dropAttachments: true }, { actorId, action: 'sent' }, at);
      } else this.sendIsUnknown(row, at);
    }
  }

  private sendIsUnknown(row: SendRequestRow, at: string): void {
    const actorId = row.decided_by ?? row.author_id;
    if (!changeRequest(this.store, row.id, null, ['sending'], { state: 'unknown', schedule: { error: null } }, { actorId, action: 'send_unknown' }, at)) return;
    const actor = this.people.lookup(actorId);
    if (actor) this.notify('send_unknown', actor, row.id, row.decided_by ? actor : null);
  }

  private async sendOnTime(id: string, clock: () => Date): Promise<'done' | 'refused'> {
    const row = requestById(this.store, id);
    const now = clock();
    const sendAt = scheduleOf(this.store, id)?.send_at;
    // Changed by a person since the round began (another time, sent now, cancelled).
    if (!row || row.state !== 'scheduled' || !sendAt || sendAt > now.toISOString()) return 'done';
    if (!changeRequest(this.store, id, row.version, ['scheduled'], { state: 'sending' }, [], now.toISOString())) return 'done';
    const author = this.people.lookup(row.author_id);
    const approver = row.decided_by ? (this.people.lookup(row.decided_by) ?? null) : null;
    const actorId = row.decided_by ?? row.author_id;
    try {
      if (!author || author.disabled) throw new DomainError('forbidden', '書いた人のアカウントが利用できないため、送信できませんでした。');
      const threadId = await this.transmit(row, author, approver, now, new Date(sendAt));
      changeRequest(this.store, id, null, ['sending'], { state: 'sent', sent_thread_id: threadId, dropAttachments: true, schedule: { error: null } }, { actorId, action: 'sent_on_time' }, clock().toISOString());
      this.retries.delete(id);
      return 'done';
    } catch (err) {
      const at = clock().toISOString();
      const reason = reasonOf(err);
      if (codeOf(err) === SEND_UNKNOWN) {
        this.retries.delete(id);
        this.sendIsUnknown(row, at);
        return 'done';
      }
      if (retryable(err)) {
        // Not taken for now: it stays scheduled and is tried again, however late it gets.
        changeRequest(this.store, id, null, ['sending'], { state: 'scheduled', schedule: { error: reason } }, [], at);
        const wait = Math.min((this.retries.get(id)?.wait ?? RETRY_FIRST_MS / 2) * 2, RETRY_LAST_MS);
        this.retries.set(id, { at: clock().getTime() + wait, wait });
        return 'refused';
      }
      this.retries.delete(id);
      const back: RequestChange = this.isDirect(row) ? { state: 'stopped' } : { state: 'pending', decided_by: null, decided_at: null };
      changeRequest(this.store, id, null, ['sending'], { ...back, schedule: { send_at: null, error: reason } }, { actorId, action: 'send_failed', detail: reason }, at);
      const actor = approver ?? author;
      if (actor) this.notify('send_failed', actor, id, approver);
      return 'done';
    }
  }
}
