import type { BatchKind, LineBatchRequest, MailBatchRequest } from '../../shared/connect.js';
import type { GasAccount } from '../../shared/gasConnect.js';
import type { User } from '../domain/types.js';
import type { OutgoingAttachment } from '../mailbox/compose.js';

// What a batch (batches.ts) asks of the mailbox and of the official LINE (2026-12-31). Each side keeps its own rules:
// who may send, what a message may hold, the month's count of LINE. A batch adds none and passes none by.

/**
 * What became of one message.
 * later: nothing went out: the same message again after a while. `inDoubt`: it may have, and LINE will tell a second
 * one from the first (the same retry key).
 * failed: refused for good. unknown: it may have gone out, and is never sent again. blocked: nothing went out, and
 * nothing of this batch will until a person does something (a right was lost, the month's or the day's limit).
 */
export type SendOutcome = { kind: 'sent'; ref: string | null } | { kind: 'later'; reason: string; inDoubt?: boolean } | { kind: 'failed'; reason: string } | { kind: 'unknown'; reason: string } | { kind: 'blocked'; reason: string };

export type KnownOutcome = Extract<SendOutcome, { kind: 'sent' | 'unknown' }>;

export interface BatchBox {
  id: string;
  name: string;
  address: string | null;
}

/** A message as it is sent: what the row's cells made of the subject and the text. */
export interface PreparedMessage {
  line: number;
  title: string;
  subject: string;
  body: string;
}

interface Port {
  /** The time left between two messages. */
  readonly gapMs: number;
  box(id: string): BatchBox | null;
  /** 「名前 <address>」, or the conversation's name now. */
  recipientLabel(recipient: string[]): string;
  integrationAccounts(user: User): GasAccount[];
  /** What its record says of a message that is not being handed over now: it went out, it may have, or (null) it did not. */
  known(token: string): KnownOutcome | null;
  /** Its message did not go out and will be sent anew by a person (gas.ts): its record is not tried again from elsewhere. */
  handBack(token: string): void;
}

export interface MailPort extends Port {
  /** The committee's name as the From line writes it. */
  readonly fromName: string;
  /** Whether this person's mail from the mailbox goes at once or after an approval; throws when they may not write from it. */
  mode(user: User, mailboxId: string): 'direct' | 'approval';
  canReview(user: User, mailboxId: string, authorId: string): boolean;
  reviewers(mailboxId: string, authorId: string): User[];
  /** The mailboxes this person reviews. */
  reviewed(user: User): string[];
  /** The rules of a send for one message of the batch, before any goes out. Throws with why not. */
  check(author: User, request: Pick<MailBatchRequest, 'mailboxId' | 'cc' | 'bcc' | 'replyTo' | 'replyDue'>, message: PreparedMessage & { to: string[] }, files: Pick<OutgoingAttachment, 'content'>[], now: Date): void;
  send(job: MailJob): Promise<SendOutcome>;
}

export interface MailJob {
  token: string;
  author: User;
  /** Set for an approved batch: who approved it (null when their account is gone). Absent: the author sends by their own right. */
  approver?: User | null;
  mailboxId: string;
  to: string[];
  cc: string[];
  bcc: string[];
  replyTo: string | null;
  replyDue: string | null;
  subject: string;
  body: string;
  files: OutgoingAttachment[];
  now: Date;
  /** The day the reply deadline was checked against. */
  dueFrom: Date;
  automated?: boolean;
}

export interface LinePort extends Port {
  integrationRecipient(user: User, accountId: string, name: string): string;
  /** Rights, recipients, the texts' length and the month's counts for the whole batch; answers with the texts as sent. `line` null: of no table. */
  prepare(user: User, request: Omit<LineBatchRequest, 'clientToken' | 'rows' | 'source' | 'columns' | 'skipped'>, messages: (Omit<PreparedMessage, 'line'> & { line: number | null; conversationId: string })[]): Promise<{ bodies: string[]; until: string | null }>;
  send(job: LineJob): Promise<SendOutcome>;
  usage(user: User, accountId: string): Promise<{ used: number | null; limit: number | null }>;
}

export interface LineJob {
  token: string;
  author: User;
  accountId: string;
  conversationId: string;
  body: string;
  imageIds: string[];
  fileIds: string[];
  until: string | null;
}

export interface BatchPorts {
  mail: MailPort | null;
  line: LinePort | null;
}

export const KIND_LABELS: Record<BatchKind, string> = { mail: 'メール', line: '公式LINE' };
