import { yen } from '../../../../shared/books.js';
import type { LedgerReport, MoneyMoves } from '../../../../shared/books-ledger-reports.js';

// Whether the balances of the day chosen are today's, and why (2026-12-28, 練習場の声「日付を変えても残高が変わらない」): a
// day earlier than today with nothing moved since gives the same figures, which read as a field that did nothing.

/** 「n 件（収入 x 円・支出 y 円）」 of the transactions that move money; a move between accounts is only counted. */
export const movesWords = (m: MoneyMoves) => {
  const sums = [m.inYen > 0 ? `収入 ${yen(m.inYen)}` : '', m.outYen > 0 ? `支出 ${yen(m.outYen)}` : ''].filter(Boolean).join('・');
  return `${m.count} 件${sums ? `（${sums}）` : ''}`;
};

export function balancesWords(r: Pick<LedgerReport, 'asOf' | 'today' | 'balancesMoves'>): string {
  const { sinceThen, aheadIn, aheadLeft } = r.balancesMoves;
  if (r.asOf < r.today) {
    return sinceThen.count === 0
      ? `${r.asOf} のあと今日（${r.today}）までに動いたお金は無いので、今日の残高と同じです。`
      : `${r.asOf} のあと今日（${r.today}）までに動いた取引 ${movesWords(sinceThen)} は入っていません。`;
  }
  if (r.asOf > r.today) {
    return aheadIn.count === 0
      ? `今日（${r.today}）のあと ${r.asOf} までに動く予定の取引は無いので、今日の残高と同じです。`
      : `これからの日付の取引 ${movesWords(aheadIn)} も入れた、${r.asOf} の見込みです。`;
  }
  return `今日（${r.today}）までに動いたお金の残高です。${aheadLeft.count > 0 ? `これからの日付の取引 ${movesWords(aheadLeft)} は、その日が来ると入ります。` : ''}`;
}
