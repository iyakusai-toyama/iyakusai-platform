import { yen } from '../../../../shared/books.js';
import { diffWords, type StatementLineCandidates, type StatementReconcileResponse } from '../../../../shared/books-statements.js';

/** The transactions of the book an open line has among its candidates: they wait to be tied, and cancel out with the line. */
export function txsWaiting(byLine: ReadonlyMap<string, StatementLineCandidates>): Set<string> {
  const out = new Set<string>();
  for (const c of byLine.values()) {
    for (const x of c.candidates) {
      if (x.kind === 'tx') for (const t of x.txs) out.add(t.id);
      else if (x.kind === 'planned') out.add(x.tx.id);
    }
  }
  return out;
}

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

/** The book's transactions tied to no bank line that no 未処理 line waits to be tied to, and their part in the difference. */
export interface OnlyInBooks {
  count: number;
  /** −(money in − out): what they add to 明細 − 帳簿. */
  yen: number;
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

/**
 * The line always shown: how the balances stand, and what to do about it. Null: nothing to compare. A difference whose
 * parts are known was said as 「どれも説明がつきます」 and read as nothing to do, a transaction entered twice among them
 * (2026-12-28, 練習場の試し): its cause is named instead, and a transaction only the books have is to be looked at.
 */
export function reconcileLead(data: StatementReconcileResponse, notInBooks: NotInBooks | null, onlyInBooks: OnlyInBooks | null = null): { cls: 'ok' | 'info' | 'warning'; text: string } | null {
  const c = data.counts;
  const compared = c.ok + c.explained + c.unexplained;
  const last = data.last;
  if (!data.from) return data.beforeBook > 0 ? { cls: 'info', text: '明細の日付が帳簿の始まり（期首の前の日）より前なので、帳簿の残高と照らせません。' } : null;
  if (compared === 0) return { cls: 'info', text: '明細に残高が無いため、帳簿の残高と照らせません。残高のある明細を取り込むと、日ごとに比べられます。' };
  if (c.unexplained > 0) return { cls: 'warning', text: `説明のつかない差のある日が ${c.unexplained} 日あります。「差のある日を見る」で、いちばん古い日から確かめてください。` };
  if (c.explained === 0) return { cls: 'ok', text: `照らした ${compared} 日（${data.from}〜${data.to}）は、毎日、明細の残高と帳簿の残高が一致しています。` };
  if (last && last.diffYen === 0) return { cls: 'info', text: `照らした ${compared} 日のうち ${c.explained} 日に差がありますが、最後の日（${md(last.date)}）の残高は一致しています。` };
  const check = '二重の記帳や、日付・金額・口座の違いがないか、取引を開いて確かめてください。';
  const only = onlyInBooks && onlyInBooks.count > 0 ? onlyInBooks : null;
  if (last && notInBooks && notInBooks.count > 0) {
    const after = last.diffYen - (notInBooks.inYen - notInBooks.outYen);
    if (after === 0) return { cls: 'info', text: `${md(last.date)} の差 ${yen(Math.abs(last.diffYen))} は、帳簿に入っていない明細の行 ${notInBooks.count} 行のぶんです。結び付けるか登録すると、差はなくなります。` };
    return {
      cls: only ? 'warning' : 'info',
      text: `帳簿に入っていない明細の行が ${notInBooks.count} 行あります。結び付けるか登録すると、${md(last.date)} の差は ${yen(Math.abs(after))} になります。${only ? `明細と結び付いていない帳簿の取引も ${only.count} 件あります。${check}` : ''}`,
    };
  }
  if (last && only) {
    return {
      cls: 'warning',
      text:
        only.yen === last.diffYen
          ? `${md(last.date)} の差 ${yen(Math.abs(last.diffYen))} は、明細と結び付いていない帳簿の取引 ${only.count} 件のぶんです。${check}`
          : `${md(last.date)} は${diffWords(last.diffYen)}。明細と結び付いていない帳簿の取引が ${only.count} 件あります。${check}`,
    };
  }
  if (last && last.excludedYen === last.diffYen) return { cls: 'info', text: `${md(last.date)} の差 ${yen(Math.abs(last.diffYen))} は、「帳簿に入れない」にした明細の行 ${last.excluded} 行のぶんです。` };
  return { cls: 'info', text: `照らした ${compared} 日のうち ${c.explained} 日に差があります。${last && last.open > 0 ? '下の「未処理」の行を片付けると、差は小さくなります。' : '内訳は「差のある日を見る」で見られます。'}` };
}
