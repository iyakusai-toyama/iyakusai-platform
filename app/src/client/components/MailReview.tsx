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
      intro="誤字・敬語、資料や返信元との食い違い、書いてはいけない情報、決まっていない約束などを Bot（AI）が確認します。件名・宛先の名前・本文と、返信では相手のメールの冒頭が Bot に渡り、メールアドレスは渡しません。"
      changedWhat="件名か本文"
      testId="mail-review"
    />
  );
}
