// The earlier mail a message carries under its own text (2026-12-07). Mail clients that do not mark quoted lines with
// ">" put the mail answered under a header instead: Outlook's "-----Original Message-----" or its From:/Sent: block,
// Gmail's "On …, … wrote:" or "2026年11月28日(土) 17:58 … <…>:". The Bot was given that history with the message to
// answer and took the committee's own earlier words (an apology for a late reply) for something to say again.
// The message the Bot answers is the text above the first such header. The reply's own quote (mailDrafts.ts) keeps
// the whole message; only what the Bot is given is cut.

/** A separator line that starts the forwarded or answered mail. */
const SEPARATOR = /^-{2,}\s*(?:original message|forwarded message|元のメッセージ|転送されたメッセージ|転送メッセージ)\s*-{2,}$/i;
/** Outlook on the web: a line of underscores, then the header block. */
const RULE = /^_{10,}$/;
/** "On <date>, <name> <address> wrote:" (Gmail and others in English), on one line. */
const ON_WROTE = /^On\s.{4,300}\swrote:$/i;
/** The same, wrapped: "On <date>, <name> <address>" and then "wrote:" on the next line. */
const ON_START = /^On\s.{4,300}$/i;
const WROTE_END = /^.{0,200}wrote:$/i;
/**
 * A dated line naming the author, as Japanese clients write it: "2026年11月28日(土) 17:58 名前 <a@b>:" (Gmail),
 * "2026/11/28 17:58、名前 <a@b> のメッセージ:" (Apple Mail) and the like. It must name an address or say who wrote,
 * so an ordinary line that starts with a date ("2026年12月1日の予定:") is not taken.
 */
const DATED = /^\d{4}\s*[年/.-]\s*\d{1,2}\s*[月/.-]\s*\d{1,2}.{0,300}(?:@.{0,200}[:：]|wrote:|のメッセージ[:：]|のメール[:：]|書きました[:：])$/i;
/** The first line of a header block: From: (差出人:), with Sent:/Date:/To:/Subject: (送信日時: など) right after it. */
const HEADER_FROM = /^(?:from|差出人|送信者)\s*[:：]/i;
const HEADER_NEXT = /^(?:sent|date|to|cc|subject|送信日時|日付|日時|宛先|件名)\s*[:：]/i;

/** Where the earlier mail starts (a line index), or -1. */
function historyStart(lines: string[]): number {
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (!line) continue;
    if (SEPARATOR.test(line) || ON_WROTE.test(line) || DATED.test(line)) return i;
    if (ON_START.test(line) && i + 1 < lines.length && WROTE_END.test(lines[i + 1]!.trim())) return i;
    if (HEADER_FROM.test(line) && lines.slice(i + 1, i + 4).some((l) => HEADER_NEXT.test(l.trim()))) {
      // The rule Outlook on the web puts above the block goes with it.
      const above = lines.slice(0, i).findLastIndex((l) => l.trim() !== '');
      return above >= 0 && RULE.test(lines[above]!.trim()) ? above : i;
    }
  }
  return -1;
}

/**
 * The message's own text, without the earlier mail it carries under a header. A message that is nothing but such
 * mail (a forward without words) is kept whole. Line breaks come back as "\n"; blank lines at the end are dropped.
 */
export function withoutQuotedHistory(text: string): string {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const at = historyStart(lines);
  if (at < 0) return lines.join('\n');
  const own = lines.slice(0, at).join('\n').replace(/\s+$/, '');
  return own.trim() ? own : lines.join('\n');
}
