import type { Address, ReceiptView } from './api.js';
import { withoutGroupFooter } from './groupFooter.js';
import { addressesIn, fmtAddress, isUnreadable } from './mailAddress.js';
import type { MailSendOptions } from './mailbox.js';
import { legacyMailSignature, locateSignature, mailSignature, replaceDraftSignature, STANDARD_SIGNATURE_ID, STANDARD_SIGNATURE_NAME } from './signature.js';
import { fmtDate } from './fmtDate.js';

// The first text of the mail form (MailCompose): new mail, a reply or a reply to all, with the committee's signature.
// Kept apart from the form so the rules for whom a reply goes to can be tested without a browser. In src/shared since
// 2026-12-18: a draft an AI assistant makes (server/mcp/) starts with the same text as one made on the screen.

export type ComposeMode = 'new' | 'reply' | 'replyAll';

/** An entry of the mail answered whose address could not be read, to put an address of it in the field by hand. */
export interface UnreadEntry {
  /** What it was in the mail (差出人, 返信先, …). */
  label: string;
  /** As the mail wrote it. */
  written: string;
  /** The addresses standing in it, for a person to choose from. */
  addresses: string[];
  /** The field of the reply it is missing from. */
  field: 'to' | 'cc';
}

export interface ComposeDraft {
  mailboxId: string;
  to: string;
  cc: string;
  bcc: string;
  subject: string;
  body: string;
  replyToReceiptId: string | null;
  /** 返信先 (Reply-To) as typed; empty: answers go to From. */
  replyTo?: string;
  /**
   * A reply to mail a Google Group passed on ("'名前' via システム課" <system@…>): the group's own address. Mail sent
   * back to it only reaches the committee, so the form says so, and the check before sending warns when it is in To.
   */
  viaGroupAddress?: string;
  /** Said above the form: the author of the mail being answered is not known (its group rewrote From, or its address could not be read). */
  notice?: string;
  /** A reply: who is missing from its fields, or to be checked, because an address could not be read (2027-01-01). */
  unread?: UnreadEntry[];
  /** A reply: the message answered, quoted under the text (a Bot draft put in later keeps it). */
  quote?: string;
}

/**
 * The committee's standard signature: its shape, made from what the server says (2026-11-10; each person sets their
 * title and address in the settings). An older server sends no parts: the earlier signature, which names the From
 * mailbox.
 */
function standardSignature(options: MailSendOptions, mailboxId: string): string {
  if (options.signature) return mailSignature(options.signature);
  const box = options.from.find((f) => f.mailboxId === mailboxId);
  return ['--', options.fromName, box ? `${box.name}（${box.address}）` : '', options.senderName].filter(Boolean).join('\n');
}

/** A signature the form offers. */
export interface SignatureChoice {
  /** STANDARD_SIGNATURE_ID, or a preset's id. */
  id: string;
  name: string;
  text: string;
}

/** The signatures the form offers: the committee's standard one, then the person's own (2026-12-07). */
export function signatureChoices(options: MailSendOptions, mailboxId: string): SignatureChoice[] {
  const own = options.signaturePresets?.presets ?? [];
  return [{ id: STANDARD_SIGNATURE_ID, name: STANDARD_SIGNATURE_NAME, text: standardSignature(options, mailboxId) }, ...own.map((p) => ({ id: p.id, name: p.name, text: p.text }))];
}

/** The standard signature's earlier shape (with "送信者", until 2026-12-18), which drafts saved before then hold. */
function legacyStandard(options: MailSendOptions): string | null {
  return options.signature ? legacyMailSignature(options.signature) : null;
}

/** Every text that counts as the person's signature in a body (the checks before sending and the Bot's proofreading cut there). */
export function signatureTexts(options: MailSendOptions, mailboxId: string): string[] {
  const legacy = legacyStandard(options);
  return [...signatureChoices(options, mailboxId).map((c) => c.text), ...(legacy ? [legacy] : [])];
}

/**
 * The signature the body starts with (it can be changed like the rest of the text): the one the person chose in the
 * settings (2026-12-07), else the committee's standard one.
 */
export function signature(options: MailSendOptions, mailboxId: string): string {
  const chosen = options.signaturePresets?.presets.find((p) => p.id === options.signaturePresets?.defaultId);
  return chosen ? chosen.text : standardSignature(options, mailboxId);
}

/**
 * Which of the signatures offered is in the body now, as it was put in; null when none is (changed or removed). The
 * standard one's earlier shape (a draft saved before 2026-12-18) counts as the standard one; `text` is then that shape,
 * so switching replaces it whole and the deadline sentence goes above it.
 */
export function currentSignature(options: MailSendOptions, mailboxId: string, body: string): (SignatureChoice & { at: number }) | null {
  const choices = signatureChoices(options, mailboxId);
  const legacy = legacyStandard(options);
  const found = locateSignature(body, [...choices.map((c) => c.text), ...(legacy ? [legacy] : [])]);
  if (!found) return null;
  const choice = choices.find((c) => c.text === found.text) ?? (found.text === legacy ? choices.find((c) => c.id === STANDARD_SIGNATURE_ID) : undefined);
  return choice ? { ...choice, text: found.text, at: found.at } : null;
}

/** Where the quoted mail starts: the first "> " line, or the line above it when that is its heading ("… :"); -1 for none. */
function quoteStart(text: string): number {
  const lines = text.split('\n');
  const first = lines.findIndex((l) => /^\s*>/.test(l));
  if (first < 0) return -1;
  const start = first > 0 && /[:：]\s*$/.test(lines[first - 1]!) ? first - 1 : first;
  return lines.slice(0, start).reduce((n, l) => n + l.length + 1, 0);
}

/**
 * The body with another signature (2026-12-07): in place of the one it has, as it was put in; else above the quoted
 * mail of a reply (the quote the form knows, else the first "> " lines), else after the text.
 */
export function switchSignature(body: string, current: { text: string; at: number } | null, next: string, quote?: string): string {
  const text = body.replace(/\r\n/g, '\n');
  if (current) return text.slice(0, current.at) + next + text.slice(current.at + current.text.length);
  const known = quote ? text.lastIndexOf(quote.replace(/\r\n/g, '\n')) : -1;
  const q = known >= 0 ? known : quoteStart(text);
  if (q >= 0) return `${text.slice(0, q).trimEnd()}\n\n${next}\n\n${text.slice(q)}`;
  return `${text.trimEnd()}\n\n${next}\n`;
}

/** The reply deadline sentence goes at the end of what the sender wrote: before the signature when there is one (MailCompose). */
export function withDueSentence(options: MailSendOptions, mailboxId: string, body: string, sentence: string): string {
  // The signature in the body now (2026-12-07: the person may have switched to another one of theirs).
  const sig = currentSignature(options, mailboxId, body);
  if (sig) {
    const text = body.replace(/\r\n/g, '\n');
    return `${text.slice(0, sig.at)}${sentence}\n\n${text.slice(sig.at)}`;
  }
  return `${body.replace(/\s+$/, '')}\n\n${sentence}`;
}

/** The body without the person's signature (as it was put in): a form where only the signature was switched is still empty. */
export function withoutSignature(body: string, signatures: readonly string[]): string {
  const text = body.replace(/\r\n/g, '\n');
  const found = locateSignature(text, signatures);
  return found ? text.slice(0, found.at) + text.slice(found.at + found.text.length) : text;
}

/**
 * A Bot draft's body with the person's signature (the one in the form, else the one to start with): the Bot's own
 * signature block is replaced by it, and a draft without one gets it after the text unless the Bot already wrote the
 * committee's name.
 */
function withSignature(options: MailSendOptions, body: string, sig: string): string {
  const text = body.replace(/\r\n/g, '\n').trimEnd();
  const replaced = options.signature ? replaceDraftSignature(text, sig, options.fromName) : null;
  if (replaced !== null) return `${replaced}\n`;
  return text.includes(options.fromName) ? `${text}\n` : `${text}\n\n${sig}\n`;
}

/**
 * The subject and the body a Bot draft gives the form: its body with the committee's signature, then the quote of the
 * message answered. New mail takes the Bot's subject (the form's when the Bot wrote none); a reply keeps its own
 * ("Re: " and the subject answered, 2026-12-07): the Bot never sees that subject and made up another, which took the
 * reply out of its thread on the other side.
 */
export function withBotDraft(
  options: MailSendOptions,
  draft: Pick<ComposeDraft, 'mailboxId' | 'subject' | 'quote'> & { replyToReceiptId?: string | null },
  bot: { subject: string; body: string },
  sig: string = signature(options, draft.mailboxId),
): { subject: string; body: string } {
  const body = withSignature(options, bot.body, sig);
  const reply = !!draft.replyToReceiptId || !!draft.quote;
  return {
    subject: reply ? draft.subject : bot.subject.trim() || draft.subject,
    body: draft.quote ? `${body}\n${draft.quote}` : body,
  };
}

/** New mail; `to` is set when it is written from a contact. */
export function newDraft(options: MailSendOptions, mailboxId?: string, fromBot?: { subject: string; body: string }, to = ''): ComposeDraft {
  const from = options.from.find((f) => f.mailboxId === mailboxId)?.mailboxId ?? options.from[0]?.mailboxId ?? '';
  const empty = { subject: '', body: `\n\n${signature(options, from)}\n` };
  return {
    mailboxId: from,
    to,
    cc: '',
    bcc: '',
    ...(fromBot ? withBotDraft(options, { mailboxId: from, subject: '' }, fromBot) : empty),
    replyToReceiptId: null,
  };
}

/**
 * A reply to one message, quoting it: for the committee's own mail, to whom it was sent; otherwise to where the mail
 * asked answers to go (Reply-To), else to its author when a Google Group passed it on (X-Original-From), else to From.
 * A group's own address in From is never where an answer goes (2026-11-27: a reply to "'名前' via システム課"
 * <system@…> went back to the committee's own group and never reached the sender outside). When the author is not
 * known, To is left empty with a notice. With a Bot draft, its subject and body replace the empty start.
 * An entry whose address could not be read (mailAddress.ts) is never put in a field: the notice says so, and `unread`
 * gives its text and the addresses in it, for the person to choose.
 */
export function replyDraft(options: MailSendOptions, receipt: ReceiptView, mode: 'reply' | 'replyAll', fromBot?: { subject: string; body: string }): ComposeDraft {
  const lower = (a: Address) => a.address.toLowerCase();
  // From: among the mailboxes the message is in, the one whose address wrote it (the committee's own mail, or the group
  // that passed it on), else the one it was written to, else the first. Mail to a group that forwards into another
  // mailbox is in both; mailbox order alone once picked the other one (2026-11-27).
  const inMailbox = new Set((receipt.mailboxes ?? [receipt.mailbox]).map((m) => m.id));
  const boxes = options.from.filter((f) => inMailbox.has(f.mailboxId));
  const named = (list: Address[]) => boxes.find((f) => list.some((a) => lower(a) === f.address.toLowerCase()));
  const from = named([receipt.from]) ?? named([...receipt.to, ...receipt.cc]) ?? boxes[0] ?? options.from[0];
  const sender = from?.address.toLowerCase() ?? '';
  // Never written back: the addresses this person sends from (one account's aliases) and the archive BCC.
  const skip = new Set([sender, ...options.from.map((f) => f.address.toLowerCase()), ...(options.bcc ? [options.bcc.toLowerCase()] : [])]);
  // A reply to the committee's own message from the same address goes to whom it was sent; any other, to its sender.
  // Mail a group passed on carries the group's address in From but was written by someone else: never "own" mail.
  const read = (a: Address) => a.address !== '';
  const own = !receipt.viaGroup && read(receipt.from) && lower(receipt.from) === sender;
  const back = own ? receipt.to.filter((a) => read(a) && !skip.has(lower(a))) : [];
  const group = receipt.viaGroup ? lower(receipt.from) : null;
  const answerable = (a: Address) => read(a) && !skip.has(lower(a)) && lower(a) !== group;
  const asked = (receipt.replyTo ?? []).filter(answerable);
  const author = receipt.originalFrom && answerable(receipt.originalFrom) ? [receipt.originalFrom] : [];
  // The committee's own mail to people whose addresses could not be read: no one, rather than the committee itself.
  const lost = own && back.length === 0 && receipt.to.some(isUnreadable);
  const to = back.length > 0 ? back : lost ? [] : asked.length > 0 ? asked : author.length > 0 ? author : group || !read(receipt.from) ? [] : [receipt.from];
  const toKeys = new Set(to.map(lower));
  const cc =
    mode === 'replyAll'
      ? [...receipt.to, ...receipt.cc].filter((a, i, all) => {
          const k = lower(a);
          return read(a) && !skip.has(k) && !toKeys.has(k) && all.findIndex((b) => lower(b) === k) === i;
        })
      : [];
  const subject = /^\s*re\s*[:：]/i.test(receipt.subject) ? receipt.subject : `Re: ${receipt.subject}`;
  // Without the note Google Groups adds under the mail (2026-12-03: it filled the end of every reply).
  const quoted = withoutGroupFooter(receipt.text)
    .split('\n')
    .slice(0, 300)
    .map((l) => `> ${l}`)
    .join('\n');
  const entries = (field: UnreadEntry['field'], label: string, list: Address[]): UnreadEntry[] =>
    list.filter(isUnreadable).map((a) => ({ label, written: a.name!, addresses: addressesIn(a.name!).filter((x) => !skip.has(x) && x !== group), field }));
  const unread = [
    ...(own
      ? entries('to', '宛先', receipt.to)
      : [...entries('to', '差出人', [receipt.from]), ...entries('to', '返信先', receipt.replyTo ?? []), ...entries('to', BEFORE_GROUP, receipt.originalFrom ? [receipt.originalFrom] : [])]),
    ...(mode === 'replyAll' ? [...(own ? [] : entries('cc', '宛先', receipt.to)), ...entries('cc', 'CC', receipt.cc)] : []),
  ].filter((e, i, all) => all.findIndex((x) => x.field === e.field && x.written === e.written) === i);
  const notice = replyNotice(receipt, { to: to.length > 0, put: asked.length > 0 ? '返信先' : author.length > 0 ? BEFORE_GROUP : '差出人', own, group: !!group, unread });
  const mailboxId = from?.mailboxId ?? '';
  const quote = `${fmtDate(receipt.receivedAt)} ${fmtAddress(receipt.from)}:\n${quoted}\n`;
  // A subject too long to send stays whole: the form says so before sending, and the person shortens it.
  const empty = { subject, body: `\n\n${signature(options, mailboxId)}\n\n${quote}` };
  return {
    mailboxId,
    to: to.map(fmtAddress).join(', '),
    cc: cc.map(fmtAddress).join(', '),
    bcc: '',
    ...(fromBot ? withBotDraft(options, { mailboxId, subject, quote }, fromBot) : empty),
    replyToReceiptId: receipt.receiptId,
    quote,
    ...(group ? { viaGroupAddress: group } : {}),
    ...(notice ? { notice } : {}),
    ...(unread.length > 0 ? { unread } : {}),
  };
}

/** X-Original-From: the sender before a Google Group wrote its own address in From. */
const BEFORE_GROUP = '書き換え前の差出人';
const CC_UNREAD = '元のメールの宛先か CC に、アドレスを読み取れなかった人がいます。CC に入れるときは、次の表記から入力してください。';

/** What a reply says above its fields when someone is missing from them, or To is not the sender as read; null when nothing is. `put`: whose address To has. */
function replyNotice(receipt: ReceiptView, r: { to: boolean; put: string; own: boolean; group: boolean; unread: UnreadEntry[] }): string | null {
  const unread = [...new Set(r.unread.filter((e) => e.field === 'to').map((e) => e.label))].join('・');
  const via = `元のメールはグループ（${receipt.from.address}）経由`;
  const said: string[] = [];
  if (!r.to && unread) {
    said.push(`${r.own ? '元のメールの宛先' : r.group ? `${via}で、差出人` : '元のメールの差出人'}のアドレスを読み取れませんでした。次の表記を確認して、宛先に相手のアドレスを入力してください。`);
  } else if (!r.to) {
    said.push(`${r.group ? `${via}のため、` : '元のメールの'}差出人のアドレスが分かりません。宛先に相手のアドレスを入力してください。`);
  } else if (unread && r.own) {
    said.push('元のメールの宛先に、アドレスを読み取れなかった人がいます。次の表記の人は、宛先に入っていません。');
  } else if (unread) {
    said.push(`元のメールの${unread}に、読み取れなかったアドレスがあります。宛先には、そのメールの${r.put}のアドレスが入っています。相手のアドレスか確認してください。`);
  }
  if (r.unread.some((e) => e.field === 'cc')) said.push(CC_UNREAD);
  return said.join('') || null;
}

/**
 * What a saved reply says when it is opened again (`again`: the same reply made anew): the same, or, with another To than
 * it starts with, only that To is to be checked. An AI assistant's draft is first seen by a person here.
 */
export function savedReplyNotice(again: ComposeDraft, to: string): string | undefined {
  const unread = again.unread ?? [];
  if (!unread.some((e) => e.field === 'to') || to.trim() === again.to.trim()) return again.notice;
  return `元のメールに、読み取れなかったアドレスがあります。次の表記を見て、宛先が相手のアドレスになっているか確認してください。${unread.some((e) => e.field === 'cc') ? CC_UNREAD : ''}`;
}
