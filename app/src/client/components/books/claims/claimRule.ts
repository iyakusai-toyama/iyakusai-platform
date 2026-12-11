import { fiscalRange } from '../../../../shared/books';

// The line at the top of the claim form (2026-12-12, 見直し §5.3 (d)): until when this year's claims are taken, and
// when the money comes back (Open Collective's "the rules on the form", in one line).
// - The closing is the end of this fiscal year, from the books' settings (年度の始まりの月, BooksMe): the year's books
//   close at its end (the chair's decision of 2026-12-03, 要件定義 v5 §1-1). Not the books' lock (締めの日 of 設定 ›
//   期首と締め), which members do not see.
// - The payday is not kept in any setting. REFUND_TIMING is the AI's proposal (2026-12-12), from the accounting's
//   manual draft (会計マニュアル草案「毎月15日に一括返金（必要に応じて随時）」) and the draft by-laws (細則草案 第9条
//   「毎月 15 日を目安に一括返金」, not adopted). Changed here when the accounting decides otherwise.

/** When the claims are paid back, in the words of the line (the AI's proposal: not a setting yet). */
export const REFUND_TIMING = '返金は毎月 15 日ごろにまとめて';

/** 「12/31 までに払った分は 12/31 までに申請・返金は毎月 15 日ごろにまとめて」 for this fiscal year. */
export function claimRuleText(fiscalYear: number, fiscalStartMonth: number): string {
  const end = fiscalRange(fiscalYear, fiscalStartMonth).to;
  const day = `${Number(end.slice(5, 7))}/${Number(end.slice(8, 10))}`;
  return `${day} までに払った分は ${day} までに申請・${REFUND_TIMING}`;
}
