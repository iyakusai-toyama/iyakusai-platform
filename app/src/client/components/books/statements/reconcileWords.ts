import { yen } from '../../../../shared/books.js';
import { diffWords, type StatementReconcileResponse } from '../../../../shared/books-statements.js';

// The words of 残高照合 (StatementsReconcile.tsx), apart from the screen so that they are tested on their own.

/** 12/25 */
export const md = (day: string) => day.slice(5).replace('-', '/');

/** The 未処理 lines up to the last day compared whose money the books lack (statementActions.ts linesNotInBooks). */
export interface NotInBooks {
  count: number;
  inCount: number;
  inYen: number;
  outCount: number;
  outYen: number;
  unsure: number;
}

/** 入金 2 行 12,000円・出金 1 行 440円: the way of the money said in words (not by a sign). */
export const notInBooksWords = (m: NotInBooks) =>
  [m.inCount > 0 ? `入金 ${m.inCount} 行 ${yen(m.inYen)}` : '', m.outCount > 0 ? `出金 ${m.outCount} 行 ${yen(m.outYen)}` : ''].filter(Boolean).join('・');

/**
 * The difference said by its cause (N2): the lines the books lack, and what the difference becomes once they are in
 * the books (the statement − the book, less their money in − out). Only when that leaves nothing are they called the
 * cause; else the rest is said to be elsewhere (明細と結び付いていない帳簿の取引, 説明のつかない差).
 */
export function missingWords(day: string, diffYen: number, m: NotInBooks): string {
  const after = diffYen - (m.inYen - m.outYen);
  if (after === 0) return `${day} は${diffWords(diffYen)}。この差は、帳簿に入っていない明細の行 ${m.count} 行（${notInBooksWords(m)}）のぶんです。この行を帳簿の記録と結び付けるか登録すると、差はなくなります。`;
  return `帳簿に入っていない明細の行が、${day} までにあと ${m.count} 行あります（${notInBooksWords(m)}）。この行を帳簿の記録と結び付けるか登録すると、${day} の差は「${diffWords(after)}」になります（残りは、帳簿に入れない明細・明細と結び付いていない帳簿の取引・説明のつかない差のどれかです）。`;
}

/** The line always shown: how the balances stand, and what to do about it. Null: nothing to compare. */
export function reconcileLead(data: StatementReconcileResponse, notInBooks: NotInBooks | null): { cls: 'ok' | 'info' | 'warning'; text: string } | null {
  const c = data.counts;
  const compared = c.ok + c.explained + c.unexplained;
  const last = data.last;
  if (!data.from) return data.beforeBook > 0 ? { cls: 'info', text: '明細の日付が帳簿の始まり（期首の前の日）より前なので、帳簿の残高と照らせません。' } : null;
  if (compared === 0) return { cls: 'info', text: '明細に残高が無いため、帳簿の残高と照らせません。残高のある明細を取り込むと、日ごとに比べられます。' };
  if (c.unexplained > 0) return { cls: 'warning', text: `説明のつかない差のある日が ${c.unexplained} 日あります。「差のある日を見る」で、いちばん古い日から確かめてください。` };
  if (c.explained === 0) return { cls: 'ok', text: `照らした ${compared} 日（${data.from}〜${data.to}）は、毎日、明細の残高と帳簿の残高が一致しています。` };
  if (last && last.diffYen !== 0 && notInBooks && notInBooks.count > 0) {
    const after = last.diffYen - (notInBooks.inYen - notInBooks.outYen);
    return {
      cls: 'info',
      text:
        after === 0
          ? `${md(last.date)} の差 ${yen(Math.abs(last.diffYen))} は、帳簿に入っていない明細の行 ${notInBooks.count} 行のぶんです。結び付けるか登録すると、差はなくなります。`
          : `帳簿に入っていない明細の行が ${notInBooks.count} 行あります。結び付けるか登録すると、${md(last.date)} の差は ${yen(Math.abs(after))} になります。`,
    };
  }
  return { cls: 'info', text: `照らした ${compared} 日のうち ${c.explained} 日に差がありますが、どれも説明がつきます。${last && last.open > 0 ? '下の「未処理」の行を片付けると、差は小さくなります。' : ''}` };
}
