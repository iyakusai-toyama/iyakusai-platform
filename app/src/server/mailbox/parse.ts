import PostalMime, { addressParser, type Address as MimeAddress } from 'postal-mime';
import type { Address } from '../../shared/api.js';
import { HIDDEN_ADDRESS, namesAddress, NO_SENDER } from '../../shared/mailAddress.js';
import { isMailAddress } from '../../shared/mailbox.js';
import { htmlToText } from '../domain/sanitize.js';

// Raw mail (RFC 5322, as Gmail stores it) to the fields the mailbox keeps. Charsets (ISO-2022-JP,
// Shift_JIS, ...), encoded words and attachments are decoded by postal-mime. Bcc is never kept.
// Limits keep a hostile message from exhausting the server; a message beyond them is refused whole.

export const MAX_RAW_BYTES = 40 * 1024 * 1024;
const MAX_TEXT = 1_000_000;
const MAX_HTML = 3_000_000;
const MAX_ATTACHMENTS = 200;
const MAX_ADDRESSES = 500;

export interface ParsedAttachment {
  filename: string;
  contentType: string;
  disposition: string | null;
  contentId: string | null;
  content: Buffer;
}

export interface ParsedMail {
  /** Message-ID without angle brackets, or null. */
  messageId: string | null;
  subject: string;
  /** As for every address here: one that could not be read has `address` '' and the header's text in `name` (shared/mailAddress.ts). */
  from: Address;
  to: Address[];
  cc: Address[];
  /** Date header as ISO 8601, or null when missing or unreadable. */
  date: string | null;
  text: string;
  html: string | null;
  inReplyTo: string | null;
  references: string[];
  /** Reply-To: where the sender asks answers to go (a Google Group that rewrote From puts the author here). */
  replyTo?: Address[];
  /** X-Original-From: the author of mail a Google Group passed on with its own address in From. */
  originalFrom?: Address | null;
  /** List-Id headers (mail delivered through a Google Group). */
  listIds: string[];
  /** Delivered-To and X-Original-To headers. */
  deliveredTo: string[];
  /** The login code mail's mark (X-Iyakusai-Login-Code, 2026-11-30): the ingest does not store such mail. */
  loginCode?: boolean;
  attachments: ParsedAttachment[];
}

export class MailParseError extends Error {}

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/g;

/** Marks that change the direction of text: an entry shown as written must not read in another order than it was written. */
const DIRECTION = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/** `"ab."@mail.example` names the same mailbox as `ab.@mail.example`, the form the app writes to. */
function withoutQuotes(address: string): string {
  const quoted = /^"((?:[^"\\]|\\.)*)"@([^@]+)$/.exec(address);
  if (!quoted) return address;
  const plain = `${quoted[1]!.replace(/\\(.)/g, '$1')}@${quoted[2]!}`;
  return isMailAddress(plain) ? plain : address;
}

/** One entry; null when it says nothing. Without an address, its name is the entry as written. */
function entryOf(m: { name?: string; address?: string }): Address | null {
  const address = withoutQuotes((m.address ?? '').trim().toLowerCase());
  const name = m.name?.replace(CONTROL, ' ').trim() || null;
  if (address) return { name, address };
  const written = name?.replace(DIRECTION, '').trim();
  return written ? { name: written, address: '' } : null;
}

type MimeEntries = MimeAddress[] | MimeAddress | undefined;
const membersOf = (list: MimeEntries) => (Array.isArray(list) ? list : list ? [list] : []).flatMap((a) => (a.group ? a.group : [a]));

/** Names an address, read or not. An entry without an @ (「各位」) has none to miss. */
const hasAddress = (a: Address) => a.address !== '' || namesAddress(a.name!);

/** Control characters other than those of a folded line: postal-mime gives an entry with one in its address without that address, as its name alone. */
// eslint-disable-next-line no-control-regex
const IN_ADDRESS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

/** The entries of To, Cc and the like that name an address, read or not (`written`: the header's text). */
function flatten(list: MimeEntries, written: string): Address[] {
  const lost = IN_ADDRESS.test(written);
  return membersOf(list)
    .flatMap((m) => {
      const a = entryOf(m);
      if (a) return lost || hasAddress(a) ? a : [];
      return lost ? { name: HIDDEN_ADDRESS, address: '' } : [];
    })
    .slice(0, MAX_ADDRESSES);
}

/** The first entry that names an address, read or not: a later one that could be read is not put in its place. */
const firstOf = (list: Address[]): Address | null => list.find(hasAddress) ?? list[0] ?? null;

/**
 * Who wrote the mail: From, or Sender when From has no address in it (`written`: From as the header has it). A From whose
 * address could not be read stays what it says: another address in its place would hide that.
 */
function senderOf(from: Address | null, sender: Address | null, written: string): Address {
  if (namesAddress(written) || namesAddress(from?.name ?? '')) return from ?? { name: HIDDEN_ADDRESS, address: '' };
  return sender?.address ? sender : (from ?? sender ?? { name: NO_SENDER, address: '' });
}

const ids = (value: string | undefined): string[] => {
  if (!value) return [];
  const bracketed = [...value.matchAll(/<([^<>\s]+)>/g)].map((m) => m[1]!);
  return (bracketed.length > 0 ? bracketed : value.split(/\s+/).filter(Boolean)).map((v) => v.slice(0, 500)).slice(0, 200);
};

function safeFilename(name: string | null, index: number, mimeType: string): string {
  const cleaned = (name ?? '').replace(CONTROL, '').replace(/[\\/]/g, '_').trim().slice(0, 255);
  if (cleaned) return cleaned;
  const ext = mimeType === 'message/rfc822' ? '.eml' : mimeType === 'text/calendar' ? '.ics' : '';
  return `attachment-${index + 1}${ext}`;
}

export async function parseRawMail(raw: Buffer): Promise<ParsedMail> {
  if (raw.length === 0 || raw.length > MAX_RAW_BYTES) throw new MailParseError('size');
  let email;
  try {
    email = await PostalMime.parse(raw, { attachmentEncoding: 'arraybuffer', maxPartCount: 2000, maxNestingDepth: 50, maxRfc822NestingDepth: 3, rfc822Attachments: true });
  } catch {
    throw new MailParseError('parse');
  }
  const written = (key: string) => header(key).join(', ');
  const header = (key: string) => email.headers.filter((h) => h.key === key).map((h) => h.value.trim()).filter(Boolean);
  const first = (list: MimeEntries) => firstOf(membersOf(list).flatMap((m) => entryOf(m) ?? []));
  const from = senderOf(first(email.from), first(email.sender), header('from')[0] ?? '');
  let html = email.html ?? null;
  if (html !== null && html.length > MAX_HTML) html = null;
  let text = email.text ?? (email.html ? htmlToText(email.html.slice(0, MAX_HTML)) : '');
  if (text.length > MAX_TEXT) text = `${text.slice(0, MAX_TEXT)}\n…（長すぎるため以降を省略）`;
  const date = email.date && !Number.isNaN(Date.parse(email.date)) ? new Date(email.date).toISOString() : null;
  if (email.attachments.length > MAX_ATTACHMENTS) throw new MailParseError('attachments');
  return {
    messageId: ids(email.messageId)[0] ?? null,
    subject: (email.subject ?? '').replace(CONTROL, ' ').trim().slice(0, 1000) || '（件名なし）',
    from,
    to: flatten(email.to, written('to')),
    cc: flatten(email.cc, written('cc')),
    date,
    text,
    html,
    inReplyTo: ids(email.inReplyTo)[0] ?? null,
    references: ids(email.references),
    replyTo: flatten(email.replyTo, written('reply-to')).slice(0, 10),
    originalFrom: firstOf(header('x-original-from').flatMap((v) => flatten(addressParser(v), v))),
    listIds: header('list-id').slice(0, 10),
    deliveredTo: [...header('delivered-to'), ...header('x-original-to')].map((v) => v.replace(/^<|>$/g, '').toLowerCase()).slice(0, 20),
    loginCode: header('x-iyakusai-login-code').length > 0,
    attachments: email.attachments.map((a, i) => ({
      filename: safeFilename(a.filename, i, a.mimeType),
      contentType: /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(a.mimeType) ? a.mimeType : 'application/octet-stream',
      disposition: a.disposition ?? null,
      contentId: a.contentId?.slice(0, 500) ?? null,
      content: Buffer.from(a.content instanceof ArrayBuffer ? new Uint8Array(a.content) : typeof a.content === 'string' ? Buffer.from(a.content, 'utf8') : a.content),
    })),
  };
}
