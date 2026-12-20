import { fiscalRange } from '../../../../shared/books.js';
import type { ClaimNoReceiptRule } from '../../../../shared/books-claims.js';

// The line at the top of the claim form (2026-12-12, 見直し §5.3 (d)): until when this year's claims are taken
// (Open Collective's "the rules on the form", in one line).
// - The closing is the end of this fiscal year, from the books' settings (年度の始まりの月, BooksMe): the year's books
//   close at its end (the chair's decision of 2026-12-03, 要件定義 v5 §1-1). Not the books' lock (締めの日 of 設定 ›
//   期首と締め), which members do not see.
// - When the money comes back is not said: no setting keeps it, and the drafts disagree (毎月 15 日・月末). The chair
//   chose to leave it out until the accounting decides it (2026-12-12).
// 記帳テスト U4・N7 (2026-12-20): 「12/31 までに払った分は 12/31 までに申請」 was read as a riddle. It says now what to
// do and why, with the committee's days from the day paid (立替の確認の決まり, 会計設定; 0: none) before it.

/** The form's line: the days from the day paid (when the committee has such a rule) and this fiscal year's closing. */
export function claimRuleText(fiscalYear: number, fiscalStartMonth: number, deadlineDays = 0): string {
  const end = fiscalRange(fiscalYear, fiscalStartMonth).to;
  const day = `${Number(end.slice(5, 7))}/${Number(end.slice(8, 10))}`;
  const days = deadlineDays > 0 ? `払った日から ${deadlineDays} 日以内に申請してください。` : '';
  return `${days}${fiscalYear}年度に払った分は、${day} までに申請してください（年度末に帳簿を締めるため）。`;
}

/** The day in Japan of a moment (an ISO time), YYYY-MM-DD. */
export function japanDay(iso: string): string {
  return new Date(Date.parse(iso) + 9 * 3_600_000).toISOString().slice(0, 10);
}

/** Days from the day paid (YYYY-MM-DD) to the day a claim was filed (an ISO time, read in Japan); null when unreadable. */
export function daysToClaim(spentOn: string, submittedAt: string): number | null {
  const from = Date.parse(`${spentOn}T00:00:00Z`);
  const at = Date.parse(submittedAt);
  if (Number.isNaN(from) || Number.isNaN(at)) return null;
  return Math.round((Date.parse(`${japanDay(submittedAt)}T00:00:00Z`) - from) / 86_400_000);
}

/** 「払った日から 12 日後に申請」, or 「払った日に申請」 on the day itself (recorded: 登録 for its member). */
export function daysText(days: number, recorded = false): string {
  const what = recorded ? '登録' : '申請';
  return days === 0 ? `払った日に${what}` : `払った日から ${days} 日後に${what}`;
}

/** Filed later than the committee's days allow (0: no such rule). */
export const lateClaim = (days: number | null, deadlineDays: number): boolean => deadlineDays > 0 && days !== null && days > deadlineDays;

/** What the check says of a claim without a receipt, as 立替の確認の決まり sets it (unset: the words it always had). */
export function noReceiptText(rule: ClaimNoReceiptRule): string {
  if (rule === 'reject') return '領収書が付いていません。委員会の決まりでは、領収書の無い申請は差し戻します。';
  if (rule === 'allow') return '領収書が付いていません。委員会の決まりでは、領収書が無くても承認できます（何に使ったかを確認してから）。';
  return '領収書が付いていません。付けてもらうなら差し戻してください。';
}
