import { SEND_DUPLICATE, SEND_UNKNOWN } from '../../shared/mailbox.js';
import type { GasAccount } from '../../shared/gasConnect.js';
import { DomainError, type User } from '../domain/types.js';
import { HttpError } from '../http/http-error.js';
import type { CommitteeAddresses } from '../mailbox/addresses.js';
import { APPROVAL_NOTICE_MAX_TARGETS } from '../mailbox/approval-notice.js';
import type { OutgoingAttachment } from '../mailbox/compose.js';
import { SendRefusedError, type MailSender } from '../mailbox/send.js';
import type { MailboxService, People } from '../mailbox/service.js';
import type { MailboxStore } from '../mailbox/store.js';
import type { BatchBox, KnownOutcome, MailJob, MailPort, SendOutcome } from './port.js';

// The committee mailbox as a batch uses it (2026-12-31): the same sending service, grants and approval rule as the
// mail screens (mailbox/send.ts). A batch's own is only which answers mean "again later" and which stop it.

/** Two seconds between two mails: 1,800 in an hour, and a sign-in to the mail server each. */
const GAP_MS = 2_000;

const reasonOf = (err: unknown) => (err instanceof SendRefusedError ? err.reason : err instanceof DomainError || err instanceof HttpError ? err.message : '送信の途中で問題が起きました。').slice(0, 300);

/** What an answer of the mail sender means for the batch. */
export function mailOutcome(err: unknown): SendOutcome {
  const reason = reasonOf(err);
  if (err instanceof SendRefusedError) return err.dailyLimit ? { kind: 'blocked', reason } : err.temporary ? { kind: 'later', reason } : { kind: 'failed', reason };
  if (err instanceof HttpError) {
    if (err.body.error === SEND_UNKNOWN) return { kind: 'unknown', reason: '送信できたか確認できませんでした。委員会の Gmail の送信済みか、相手に確認してください。' };
    if (err.body.error === SEND_DUPLICATE) return { kind: 'later', reason };
    // The approval mark set since, or no record address: nothing goes until someone acts.
    return { kind: 'blocked', reason };
  }
  if (err instanceof DomainError) return err.code === 'validation' ? { kind: 'failed', reason } : { kind: 'blocked', reason };
  // Before the mail server was asked (the storage file, for one): deliver() keeps every later answer itself.
  return { kind: 'later', reason };
}

export class CommitteeMailPort implements MailPort {
  constructor(
    private readonly store: MailboxStore,
    private readonly addresses: CommitteeAddresses,
    private readonly people: People,
    private readonly service: MailboxService,
    private readonly sender: MailSender,
    readonly gapMs: number = GAP_MS,
  ) {}

  get fromName(): string {
    return this.sender.fromName;
  }

  box(id: string): BatchBox | null {
    const box = this.addresses.mailboxes.find((m) => m.id === id);
    return box ? { id: box.id, name: box.name, address: box.address } : null;
  }

  recipientLabel(recipient: string[]): string {
    return recipient.join('、');
  }

  integrationAccounts(user: User): GasAccount[] {
    const direct = new Set(this.sender.options(user).from.map((choice) => choice.mailboxId));
    const approval = this.service.writeMailboxes(user).approval;
    return this.addresses.mailboxes.flatMap((box) =>
      this.sender.sendableMailbox(box.id) && (direct.has(box.id) || approval.has(box.id))
        ? [{ kind: 'mail' as const, id: box.id, name: box.name, automatic: direct.has(box.id) && !approval.has(box.id) }]
        : [],
    );
  }

  mode(user: User, mailboxId: string): 'direct' | 'approval' {
    if (!user.disabled && this.service.writeMailboxes(user).approval.has(mailboxId) && this.sender.sendableMailbox(mailboxId)) return 'approval';
    this.sender.directMailbox(user, mailboxId);
    return 'direct';
  }

  canReview(user: User, mailboxId: string, authorId: string): boolean {
    return !user.disabled && user.id !== authorId && this.service.grantedMailboxes(user, 'review').has(mailboxId);
  }

  reviewers(mailboxId: string, authorId: string): User[] {
    return this.people
      .list()
      .filter((u) => this.canReview(u, mailboxId, authorId))
      .slice(0, APPROVAL_NOTICE_MAX_TARGETS);
  }

  reviewed(user: User): string[] {
    return user.disabled ? [] : [...this.service.grantedMailboxes(user, 'review')];
  }

  check(author: User, request: Parameters<MailPort['check']>[1], message: Parameters<MailPort['check']>[2], files: Pick<OutgoingAttachment, 'content'>[], now: Date): void {
    const from = this.sender.sendableMailbox(request.mailboxId);
    if (!from) throw new DomainError('forbidden', 'この受信箱のアドレスからは送信できない設定です。');
    this.sender.check([author], from, { mailboxId: from.id, to: message.to, cc: request.cc, bcc: request.bcc, subject: message.subject, body: message.body, replyToReceiptId: null, markThreadDone: false, replyTo: request.replyTo, replyDue: request.replyDue }, files, now);
  }

  async send(job: MailJob): Promise<SendOutcome> {
    const request = { clientToken: job.token, mailboxId: job.mailboxId, to: job.to, cc: job.cc, bcc: job.bcc, subject: job.subject, body: job.body, replyToReceiptId: null, markThreadDone: false, replyTo: job.replyTo, replyDue: job.replyDue };
    try {
      const result = job.approver === undefined ? await this.sender.sendOfBatch(job.author, request, job.files, job.now, job.dueFrom, job.automated) : await this.sender.sendApproved(job.author, job.approver, request, job.files, job.now, job.dueFrom);
      return { kind: 'sent', ref: result.threadId };
    } catch (err) {
      return mailOutcome(err);
    }
  }

  /** A mail is sent by its batch alone. */
  handBack(): void {}

  known(token: string): KnownOutcome | null {
    const known = this.store.outgoingByToken(token);
    if (!known || known.status === 'failed') return null;
    if (known.status === 'sent') return { kind: 'sent', ref: known.message_id ? (this.store.message(known.message_id)?.thread_id ?? null) : null };
    return { kind: 'unknown', reason: '送信の途中でシステムが止まったため、送信できたか確認できませんでした。委員会の Gmail の送信済みか、相手に確認してください。' };
  }
}
