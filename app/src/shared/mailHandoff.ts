import type { ReceiptView } from './api.js';
import { withoutGroupFooter } from './groupFooter.js';
import { HIDDEN_ADDRESS, namesAddress, NO_SENDER } from './mailAddress.js';
import { MAIL_LIMITS } from './mailDraft.js';
import { withoutQuotedHistory } from './quotedHistory.js';

// Mail drafts by the Bot (2026-12-03: asked for in the mailbox's compose form, no longer on the Bot tab):
// - the message to answer fills the draft form beside the reply. The Bot gets it only when the person presses
//   草案を作る there (as when the text is pasted by hand).
// - the Bot tab keeps the record of the drafts; a finished one opens the mailbox's compose form as new mail.
// Both are held by the app in memory only (never in browser storage, so no mail text stays on the device).

/** The message to answer, for the draft form. */
export interface BotReplyRequest {
  receiptId: string;
  threadId: string;
  subject: string;
  /** For the draft form's 相手 field: the author's name as a 宛名 (addresseeName), or empty. */
  to: string;
  /** The message text without quoted lines, cut to the Bot's limit. */
  received: string;
  /** The text was longer than the Bot's limit and was cut. */
  cut: boolean;
}

/** Bot tab → mailbox: a draft from the record, written as new mail. */
export interface DraftToSend {
  subject: string;
  body: string;
}

/** What the Bot tab's mail screen gets from the app (App holds the state). */
export interface MailBotLink {
  /** Null while it is not known yet whether this person can send from the mailbox. */
  canSend: boolean | null;
  /** Opens the mailbox's compose form with a draft (the record's 「この草案でメールを作る」). */
  onUseDraft: (draft: DraftToSend) => void;
  /** Opens an empty compose form, where the draft is asked for. */
  onCompose: () => void;
}

/** A name already addressed politely: kept as it is. */
const HONORIFIC = /(様|さま|先生|殿|御中|各位|さん|くん|君)$/;

/**
 * A display name as the 宛名 the Bot writes (2026-12-07): without the quotes and the " via <group>" Google Groups put
 * around the author ("'名前' via 役員会"), with 様 when it has no honorific. Empty when there is no name to use (an
 * address is never given to the Bot).
 */
export function addresseeName(name: string | null | undefined): string {
  let n = (name ?? '').trim();
  const via = /^(.+?)\s+via\s+\S.*$/i.exec(n);
  if (via) n = via[1]!;
  n = n.replace(/^['"‘’“”]+|['"‘’“”]+$/g, '').trim();
  if (!n || namesAddress(n) || n === NO_SENDER || n === HIDDEN_ADDRESS) return '';
  return HONORIFIC.test(n) ? n : `${n} 様`;
}

/**
 * The message to answer, for the Bot's draft form: its own text without the quoted lines, the Google Groups note and
 * the earlier mail it carries under a header (Outlook's -----Original Message-----, "On … wrote:"; 2026-12-07: the Bot
 * took the committee's earlier apology in it for something to say again), cut to the Bot's limit. 相手 is its author
 * (for mail a group passed on, the author the group named).
 */
export function botReplyRequest(receipt: ReceiptView): BotReplyRequest {
  const text = withoutQuotedHistory(withoutGroupFooter(receipt.text))
    .split('\n')
    .filter((l) => !/^\s*[>＞]/.test(l))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  const cut = text.length > MAIL_LIMITS.receivedMax;
  const author = receipt.viaGroup && receipt.originalFrom ? receipt.originalFrom : receipt.from;
  return {
    receiptId: receipt.receiptId,
    threadId: receipt.threadId,
    subject: receipt.subject,
    to: (addresseeName(author.name) || addresseeName(receipt.from.name)).slice(0, MAIL_LIMITS.toMax),
    received: cut ? text.slice(0, MAIL_LIMITS.receivedMax) : text,
    cut,
  };
}
