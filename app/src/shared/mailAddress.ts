import type { Address } from './api.js';
import { isMailAddress } from './mailbox.js';

// Addresses a mail's headers name, and those that could not be read (2027-01-01). Mail programs disagree about an
// entry such as `info@a.example <b@c.example>` without quotes, so postal-mime (4.2.2 and later) gives no address for it:
// nobody is then shown as the sender who may not be. Such an entry is kept as it was written, as
// { address: '', name: <the header's text> }: the screen shows the text and says that its address could not be read,
// and a person picks the address to answer. The app itself never takes an address out of the text for who wrote a mail.

/** The sender's name of a mail that says nothing of its sender (also of mail stored before 2027-01-01 whose sender could not be read). */
export const NO_SENDER = '（差出人の記載なし）';
/** The name of an entry whose text cannot be shown either (control characters inside an address). */
export const HIDDEN_ADDRESS = '（表示できないアドレス）';

/** Whether a header's text looks as if it named an address. */
export const namesAddress = (written: string): boolean => /[@＠]/.test(written);

/** The header had an entry here, but its address could not be read: `name` is the entry as written. */
export const isUnreadable = (a: Address): boolean => a.address === '' && !!a.name && a.name !== NO_SENDER;

/** An address as shown in a line: 名前 <address>, the address alone, or an entry that could not be read as it was written. */
export const fmtAddress = (a: Address): string => (a.address === '' ? (a.name ?? '') : a.name ? `${a.name} <${a.address}>` : a.address);

/** The sender where only a name has room (lists, folded messages): the mark comes first, so that a cut line keeps it. */
export const senderLabel = (a: Address): string => (isUnreadable(a) ? `アドレス不明：${a.name}` : (a.name ?? a.address));

const QUOTES = "'‘’";

/**
 * A word without the quotes around it and the dots after it. Counted from each end: a pattern for the end (`\.+$`) looks
 * at a long run of dots once for each of them, and one mail made for it kept the whole app waiting for seconds.
 */
function bare(word: string): string {
  let start = 0;
  let end = word.length;
  while (start < end && QUOTES.includes(word[start]!)) start += 1;
  while (end > start && (word[end - 1] === '.' || QUOTES.includes(word[end - 1]!))) end -= 1;
  return word.slice(start, end);
}

/** The words of an entry as written, lower case: full-width letters and signs as their usual ones, marks that do not show as breaks. */
const wordsIn = (written: string): string[] =>
  written
    .normalize('NFKC')
    .toLowerCase()
    .split(/[\s<>()[\]",;:、。「」\u00ad\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]+/)
    .map(bare);

/** The addresses that stand in an entry as written, in order (lower case, each once): for a person to choose from. */
export const addressesIn = (written: string): string[] => [...new Set(wordsIn(written).filter(isMailAddress))];

/** Every domain that stands after an @ in an entry as written (lower case). */
export const domainsIn = (written: string): string[] => wordsIn(written).flatMap((w) => w.split('@').slice(1).map(bare)).filter(Boolean);

/**
 * The addresses an entry of From, To or Cc names, read or only written. For which mailbox a message is shown in and the
 * like; who wrote it is told by `address` alone.
 */
export const addressesOf = (a: Address): string[] => (a.address === '' ? addressesIn(a.name ?? '') : [a.address]);
