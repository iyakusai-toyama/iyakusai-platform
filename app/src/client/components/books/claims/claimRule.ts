import { fiscalRange } from '../../../../shared/books';

// The line at the top of the claim form (2026-12-12, 見直し §5.3 (d)): until when this year's claims are taken
// (Open Collective's "the rules on the form", in one line).
// - The closing is the end of this fiscal year, from the books' settings (年度の始まりの月, BooksMe): the year's books
//   close at its end (the chair's decision of 2026-12-03, 要件定義 v5 §1-1). Not the books' lock (締めの日 of 設定 ›
//   期首と締め), which members do not see.
// - When the money comes back is not said: no setting keeps it, and the drafts disagree (毎月 15 日・月末). The chair
//   chose to leave it out until the accounting decides it (2026-12-12).

/** 「12/31 までに払った分は 12/31 までに申請」 for this fiscal year. */
export function claimRuleText(fiscalYear: number, fiscalStartMonth: number): string {
  const end = fiscalRange(fiscalYear, fiscalStartMonth).to;
  const day = `${Number(end.slice(5, 7))}/${Number(end.slice(8, 10))}`;
  return `${day} までに払った分は ${day} までに申請`;
}
