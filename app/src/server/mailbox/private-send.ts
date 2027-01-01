import type { MailPrivateSend } from '../../shared/mailbox.js';
import { DomainError } from '../domain/types.js';
import type { ParsedMail } from './parse.js';
import type { MailboxStore, OutgoingRow } from './store.js';

// 個人情報送信モード (2026-12-31, ../../../docs/mail-private.md): a mail whose text and files the committee keeps nowhere.
// This file holds what is kept of one: a row next to its `outgoing` row (which has the time, the sender, the mailbox
// and the number of recipients) with the subject, the recipients, how many files and the sender's memo. It is written
// with the claim of the send, before anything goes out, so a mail that went out always has its record.
// The mail itself is never in this app's mailbox: send.ts does not store it, ingest.ts does not take a copy of it, and
// of a "not delivered" notice (which carries the mail again) only the notice is kept (withoutTheMail below).
// The table is only added (CREATE TABLE IF NOT EXISTS): an older version of the app opens the same file, and shows
// such a send as one whose subject is not known.

export const PRIVATE_SEND_SCHEMA = `
CREATE TABLE IF NOT EXISTS private_sends(
  outgoing_id TEXT PRIMARY KEY,
  internet_message_id TEXT NOT NULL UNIQUE,
  subject TEXT NOT NULL,
  to_json TEXT NOT NULL,
  cc_json TEXT NOT NULL,
  bcc_json TEXT NOT NULL,
  attachments INTEGER NOT NULL,
  memo TEXT NOT NULL
);
`;

/** What is kept of one mail. Never its text, its files or their names. */
export interface PrivateSendFacts {
  subject: string;
  /** Addresses, as the mail went to them (each once). */
  to: string[];
  cc: string[];
  bcc: string[];
  attachments: number;
  memo: string;
}

interface PrivateSendRow {
  outgoing_id: string;
  internet_message_id: string;
  subject: string;
  to_json: string;
  cc_json: string;
  bcc_json: string;
  attachments: number;
  memo: string;
}

const factsOf = (row: PrivateSendRow): PrivateSendFacts => ({
  subject: row.subject,
  to: JSON.parse(row.to_json) as string[],
  cc: JSON.parse(row.cc_json) as string[],
  bcc: JSON.parse(row.bcc_json) as string[],
  attachments: row.attachments,
  memo: row.memo,
});

/** Inside the claim's transaction. `facts` null: a refused send tried again as an ordinary mail has no such record. */
export function writePrivateFacts(store: MailboxStore, outgoingId: string, internetMessageId: string, facts: PrivateSendFacts | null): void {
  store.db.prepare('DELETE FROM private_sends WHERE outgoing_id=?').run(outgoingId);
  if (!facts) return;
  store.db
    .prepare('INSERT INTO private_sends(outgoing_id,internet_message_id,subject,to_json,cc_json,bcc_json,attachments,memo) VALUES(?,?,?,?,?,?,?,?)')
    .run(outgoingId, internetMessageId, facts.subject, JSON.stringify(facts.to), JSON.stringify(facts.cc), JSON.stringify(facts.bcc), facts.attachments, facts.memo);
}

/** Every such record, by the ID of its send. */
export function privateFacts(store: MailboxStore): Map<string, PrivateSendFacts> {
  const rows = store.db.prepare('SELECT * FROM private_sends').all() as unknown as PrivateSendRow[];
  return new Map(rows.map((r) => [r.outgoing_id, factsOf(r)]));
}

export function isPrivateSend(store: MailboxStore, outgoingId: string): boolean {
  return store.db.prepare('SELECT 1 FROM private_sends WHERE outgoing_id=?').get(outgoingId) !== undefined;
}

/** The send with this Message-ID, when it was one of these. */
export function privateSendOf(store: MailboxStore, internetMessageId: string): { send: OutgoingRow; facts: PrivateSendFacts } | null {
  const row = store.db.prepare('SELECT * FROM private_sends WHERE internet_message_id=?').get(internetMessageId) as unknown as PrivateSendRow | undefined;
  const send = row ? (store.db.prepare('SELECT * FROM outgoing WHERE id=?').get(row.outgoing_id) as unknown as OutgoingRow | undefined) : undefined;
  return row && send ? { send, facts: factsOf(row) } : null;
}

/** The sends of this kind that answer a message of this thread and went out (or may have), oldest first. */
export function privateRepliesOf(store: MailboxStore, threadId: string): OutgoingRow[] {
  return store.db
    .prepare(
      `SELECT o.* FROM outgoing o JOIN private_sends p ON p.outgoing_id=o.id JOIN messages m ON m.id=o.reply_to_id
       WHERE m.thread_id=? AND o.status<>'failed' ORDER BY o.created_at, o.id`,
    )
    .all(threadId) as unknown as OutgoingRow[];
}

// eslint-disable-next-line no-control-regex
const MEMO_CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

/** The memo as it is kept; it may be empty. */
export function privateMemo(value: MailPrivateSend): string {
  const memo = value.memo.replace(/\r\n?/g, '\n').trim();
  if (MEMO_CONTROL.test(memo)) throw new DomainError('validation', '用件のメモに使えない制御文字があります。', { field: 'privateMemo' });
  return memo;
}

// ---- the notice of a mail that was not delivered

/** Message-IDs as compose.ts makes them (newMessageId), wherever they stand in a mail. */
const OWN_MESSAGE_ID = /(?:p\.)?[0-9a-z]{6,12}\.[0-9a-f]{24}@[a-z0-9.-]+[a-z0-9]/g;
const NOTICE_SENDER = /^(mailer-daemon|postmaster)@/i;
/** The same in a sender whose address could not be read (shared/mailAddress.ts). */
const NOTICE_SENDER_WRITTEN = /(?:^|[\s<>()",:;'])(mailer-daemon|postmaster)@/i;
/** Only a mail server's notice has these parts (RFC 3464). */
const DELIVERY_STATUS = /^content-type:\s*(multipart\/report|message\/delivery-status)\b/im;

/** Whom the notice is about, in its machine-readable part. */
const NOTICE_RECIPIENT = /^(?:Final|Original)-Recipient:[^;\r\n]*;[ \t]*<?([^\s<>;]+@[^\s<>;]+)>?/gim;
const DELIVERY_CODE = /^Status:[ \t]*([245]\.\d{1,3}\.\d{1,3})[ \t]*\r?$/gim;

/** How the text begins that stands in place of such a notice's own. */
export const PRIVATE_NOTICE = '個人情報送信モードで送信したメールについて、メールサーバーから届いた通知です';

/**
 * A mail server's notice about a mail sent in this mode, without the mail: such a notice carries the original again
 * (its text, often its files), which is what this mode keeps nowhere. What the sender needs is put in its place: which
 * mail, to whom (only addresses the mail went to), and the delivery status code. A server's diagnostic text can quote
 * the original mail, so none of it is kept.
 */
export function withoutTheMail(store: MailboxStore, raw: Buffer, parsed: ParsedMail): ParsedMail | null {
  const source = raw.toString('latin1');
  const fromServer = parsed.from.address === '' ? NOTICE_SENDER_WRITTEN.test(parsed.from.name ?? '') : NOTICE_SENDER.test(parsed.from.address);
  if (!fromServer && !DELIVERY_STATUS.test(source)) return null;
  const ids = new Set([...(parsed.inReplyTo ? [parsed.inReplyTo] : []), ...parsed.references, ...(source.match(OWN_MESSAGE_ID) ?? []), ...(parsed.text.match(OWN_MESSAGE_ID) ?? [])]);
  for (const id of ids) {
    const found = privateSendOf(store, id);
    if (!found) continue;
    const recipients = [...found.facts.to, ...found.facts.cc, ...found.facts.bcc];
    const named = new Set([...source.matchAll(NOTICE_RECIPIENT)].map((m) => m[1]!.toLowerCase()));
    const undelivered = recipients.filter((address) => named.has(address.toLowerCase()));
    const codes = [...new Set([...source.matchAll(DELIVERY_CODE)].map((m) => m[1]))];
    const lines = [
      `${PRIVATE_NOTICE}（届かなかった、または遅れているという知らせ）。`,
      '通知に元のメールの本文や添付が含まれていることがあるため、ここには内容を残していません。',
      '',
      `件名：${found.facts.subject}`,
      undelivered.length > 0 ? `届かなかった、または遅れている宛先：${undelivered.join('、')}` : `元の宛先：${recipients.join('、')}`,
      ...(codes.length > 0 ? [`配信状況コード：${codes.join(' / ')}`] : []),
      '',
      '送信した人・日時・用件のメモは、送信箱で確認できます。',
    ];
    return { ...parsed, text: lines.join('\n'), html: null, attachments: [] };
  }
  return null;
}
