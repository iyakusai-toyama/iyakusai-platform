import { ASSISTANT_LIMITS, cleanText } from './assistant.js';
import { withoutQuotedHistory } from './quotedHistory.js';
import { isSignatureRule, markSignature } from './signature.js';

// Asking the Bot to proofread and fact-check a mail before it is sent, from the compose screen.
// It goes as a /doc job (docType free, txt, with the committee's materials), like the mail drafts go as docType mail.
// The first line marks it: the Bot (mail_review.py, 2026-12-07) then checks it with its own instructions (only
// mistakes and what would trouble the recipient, by the committee's way of writing mails) instead of the ones for
// drafting a document, and throws away what comes before 【差出人】. The short instruction kept here is for a Bot
// older than that. The labels must match mail_review.py; change both together.
//
// What goes: the subject, the recipients' names (no addresses), what the person wrote above the signature, and, for
// a reply, the start of the quoted mail as reference, so the Bot can see whether it is answered. The signature is
// the committee's own, put in by this app: sending it made the Bot ask for phone numbers and posts, and call the
// hidden addresses half-written (2026-11/12). Addresses are hidden. The whole request fits the doc limit; a long
// body is cut and says so.

export interface MailReviewInput {
  subject: string;
  /** Display names of the recipients; addresses are not sent. */
  toNames: string[];
  /** The whole body as in the form (the person's text, the signature, the quoted mail). */
  body: string;
  /** The committee's name (who sends it). */
  fromName: string;
  /** The person's signatures (2026-12-07): one without a rule of its own is not sent either. */
  signatures?: readonly string[];
}

export const MAIL_REVIEW_MARK = '【依頼】委員会から送る前のメールの校閲とファクトチェック';

const HEAD = [
  MAIL_REVIEW_MARK,
  '送る直前のメールです。誤り（誤字・敬語・事実の食い違い）、宛名・件名・返信元との食い違い、書いてはいけない情報（個人の連絡先・口座番号など）、委員会で決まっているか分からない約束、このまま送ると相手が困る点だけを短く挙げてください。好みの言い換えや、情報を足す案は要りません。直す点が無ければ「直す点は見つかりませんでした。」とだけ書いてください。',
].join('\n');

const L_RECEIVED = '【返信元のメール(参考)】';
const NO_NAME = '（名前なし）';
const CUT = '（長いので、ここから後は省きました）';
/** How much of the quoted mail goes along, at most (it is there only to see what is answered). */
export const RECEIVED_MAX = 600;

const EMAIL_IN_TEXT = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;
/** The line above a quote: this app's reply ("2026/12/04 10:35 名前 <アドレス>:"), Outlook's, Gmail's in English. */
const QUOTE_HEAD = /^\s*(?:\d{4}\/\d{1,2}\/\d{1,2}\s+\d{1,2}:\d{2}\s.*[:：]|-{3,}\s*Original Message\s*-{3,}|On .+ wrote:)\s*$/i;

const hide = (text: string) => cleanText(text).replace(EMAIL_IN_TEXT, '（メールアドレス）');

/** The person's own text (above the signature and the quote) and the quoted mail (without the "> "); `signatures` as for MailReviewInput. */
export function splitForReview(body: string, signatures?: readonly string[]): { own: string; quoted: string } {
  const own: string[] = [];
  const quoted: string[] = [];
  let below = false;
  for (const line of markSignature(body.replace(/\r\n?/g, '\n'), signatures).split('\n')) {
    if (/^\s*>/.test(line)) {
      quoted.push(line.replace(/^\s*>+ ?/, ''));
      continue;
    }
    if (isSignatureRule(line) || QUOTE_HEAD.test(line)) below = true;
    if (!below) own.push(line);
  }
  return { own: own.join('\n').trim(), quoted: quoted.join('\n').trim() };
}

/** The doc job's content and whether the body had to be cut. */
export function composeMailReviewRequest(input: MailReviewInput): { content: string; cut: boolean } {
  // A recipient without a name (the form says （名前なし）) is left out: the Bot read it as "no recipient set".
  const names = input.toNames.map((n) => cleanText(n)).filter((n) => n && n !== NO_NAME).join('、');
  const top = `${HEAD}\n\n【差出人】${cleanText(input.fromName)}\n${names ? `【宛先】${names}\n` : ''}【件名】${cleanText(input.subject)}\n【本文】\n`;
  const parts = splitForReview(input.body, input.signatures);
  const own = hide(parts.own);
  const room = ASSISTANT_LIMITS.docContentMax - top.length - 40;
  if (own.length > room) return { content: `${top}${own.slice(0, Math.max(0, room))}\n${CUT}`, cut: true };
  // Only the message answered: the earlier mail it carries under itself (Outlook's Original Message, "On … wrote:")
  // is left out, as for the Bot's reply draft (quotedHistory.ts).
  const quoted = hide(withoutQuotedHistory(parts.quoted));
  const left = Math.min(RECEIVED_MAX, room - own.length - L_RECEIVED.length - 2);
  const received = quoted && left > 50 ? `\n${L_RECEIVED}\n${quoted.slice(0, left)}` : '';
  return { content: `${top}${own}${received}`, cut: false };
}
