import type { AssistantMeta } from '../../shared/assistant';
import { composeMailReviewRequest, splitForReview } from '../../shared/mailReview';
import { BotReview } from './BotReview';

/**
 * Proofreading and fact-checking by the Bot while writing a committee mail (2026-10-26). Shown only when the
 * Bot's documents are on. Pressing the button sends the subject, the recipients' names, the person's own text
 * (not the signature) and, for a reply, the start of the quoted mail, without addresses, as a /doc job; the
 * answer stays here while the mail is changed. Since 2026-12-07 the Bot names only mistakes and what would
 * trouble the recipient (mailReview.ts).
 */
export function MailReview({
  subject,
  body,
  toNames,
  fromName,
  signatures,
  meta,
}: {
  subject: string;
  body: string;
  toNames: string[];
  fromName: string;
  /** The person's signatures (2026-12-07): not sent, also one without a rule. */
  signatures?: readonly string[];
  meta: AssistantMeta | null;
}) {
  return (
    <BotReview
      meta={meta}
      request={composeMailReviewRequest({ subject, toNames, body, fromName, signatures })}
      empty={!subject.trim() && !splitForReview(body, signatures).own}
      intro="誤字・敬語の誤り、資料や返信元のメールとの食い違い、宛名や件名との食い違い、書いてはいけない情報、委員会で決まっているか分からない約束、このまま送信すると相手が困る点を Bot（AI）が確認します（好みの言い換えは挙げません）。件名・宛先の名前・署名より上の本文と、返信のときは引用した相手のメールの冒頭が Bot に渡ります。メールアドレスは渡しません。"
      changedWhat="件名か本文"
      testId="mail-review"
    />
  );
}
