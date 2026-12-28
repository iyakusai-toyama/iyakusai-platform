import { describe, expect, it } from 'vitest';
import type { StatementReconcileResponse } from '../../src/shared/books-statements.js';
import { reconcileLead, txsWaiting, type NotInBooks, type OnlyInBooks } from '../../src/client/components/books/statements/reconcileWords.js';
import { diffWords, type StatementLineCandidates } from '../../src/shared/books-statements.js';

// 残高照合 in one line (2026-12-26): how the balances stand and what to do next, for each state.

const data = (over: { counts?: Partial<StatementReconcileResponse['counts']>; from?: string | null; beforeBook?: number; diffYen?: number; open?: number; excludedYen?: number; excluded?: number }) =>
  ({
    from: over.from === undefined ? '2026-06-10' : over.from,
    to: '2026-12-25',
    beforeBook: over.beforeBook ?? 0,
    counts: { ok: 0, explained: 0, unexplained: 0, unknown: 0, ...over.counts },
    runs: [],
    last: over.diffYen === undefined ? null : { date: '2026-12-25', diffYen: over.diffYen, open: over.open ?? 0, excludedYen: over.excludedYen ?? 0, excluded: over.excluded ?? 0 },
  }) as unknown as StatementReconcileResponse;
const lines = (over: Partial<NotInBooks>): NotInBooks => ({ count: 0, inCount: 0, inYen: 0, outCount: 0, outYen: 0, unsure: 0, ...over });

describe('reconcileLead', () => {
  it('says every day agrees', () => {
    expect(reconcileLead(data({ counts: { ok: 5 } }), null)).toEqual({ cls: 'ok', text: '照らした 5 日（2026-06-10〜2026-12-25）は、毎日、明細の残高と帳簿の残高が一致しています。' });
  });

  it('says the lines the books lack are the whole difference, and what makes it go', () => {
    const lead = reconcileLead(data({ counts: { ok: 1, explained: 2 }, diffYen: 18_240 }), lines({ count: 6, inCount: 3, inYen: 19_560, outCount: 3, outYen: 1_320 }));
    expect(lead).toEqual({ cls: 'info', text: '12/25 の差 18,240円 は、帳簿に入っていない明細の行 6 行のぶんです。結び付けるか登録すると、差はなくなります。' });
  });

  it('says what is left when they are only a part of it', () => {
    const lead = reconcileLead(data({ counts: { explained: 2 }, diffYen: -500 }), lines({ count: 1, inCount: 1, inYen: 1_000 }));
    expect(lead?.text).toBe('帳簿に入っていない明細の行が 1 行あります。結び付けるか登録すると、12/25 の差は 1,500円 になります。');
  });

  it('sends to the oldest day when a difference is not explained, whatever lines are missing', () => {
    const lead = reconcileLead(data({ counts: { explained: 2, unexplained: 3 }, diffYen: 700 }), lines({ count: 1, inCount: 1, inYen: 700 }));
    expect(lead).toEqual({ cls: 'warning', text: '説明のつかない差のある日が 3 日あります。「差のある日を見る」で、いちばん古い日から確かめてください。' });
  });

  it('points to 未処理 only while there are such lines', () => {
    expect(reconcileLead(data({ counts: { explained: 2 }, diffYen: 700, open: 1 }), null)?.text).toContain('下の「未処理」の行を片付けると');
    expect(reconcileLead(data({ counts: { explained: 2 }, diffYen: 700 }), null)?.text).toBe('照らした 2 日のうち 2 日に差があります。内訳は「差のある日を見る」で見られます。');
  });

  it('names the transactions only the books have as the cause, to be opened and checked', () => {
    const only: OnlyInBooks = { count: 1, yen: 1_980 };
    const check = '二重の記帳や、日付・金額・口座の違いがないか、取引を開いて確かめてください。';
    expect(reconcileLead(data({ counts: { ok: 3, explained: 2 }, diffYen: 1_980 }), null, only)).toEqual({ cls: 'warning', text: `12/25 の差 1,980円 は、明細と結び付いていない帳簿の取引 1 件のぶんです。${check}` });
    // A part of the difference only.
    expect(reconcileLead(data({ counts: { explained: 2 }, diffYen: 2_500 }), null, only)).toEqual({ cls: 'warning', text: `12/25 は${diffWords(2_500)}。明細と結び付いていない帳簿の取引が 1 件あります。${check}` });
    // With lines the books lack: what registering them leaves is theirs.
    expect(reconcileLead(data({ counts: { explained: 2 }, diffYen: 2_980 }), lines({ count: 1, inCount: 1, inYen: 1_000 }), only)).toEqual({
      cls: 'warning',
      text: `帳簿に入っていない明細の行が 1 行あります。結び付けるか登録すると、12/25 の差は 1,980円 になります。明細と結び付いていない帳簿の取引も 1 件あります。${check}`,
    });
  });

  it('says so when the last day agrees again, and when the lines set aside are the difference', () => {
    expect(reconcileLead(data({ counts: { ok: 4, explained: 2 }, diffYen: 0 }), null, { count: 1, yen: 1_980 })).toEqual({ cls: 'info', text: '照らした 6 日のうち 2 日に差がありますが、最後の日（12/25）の残高は一致しています。' });
    expect(reconcileLead(data({ counts: { explained: 2 }, diffYen: -300, excludedYen: -300, excluded: 2 }), null)).toEqual({ cls: 'info', text: '12/25 の差 300円 は、「帳簿に入れない」にした明細の行 2 行のぶんです。' });
  });

  it('says why there is nothing to compare', () => {
    expect(reconcileLead(data({}), null)?.text).toContain('明細に残高が無いため');
    expect(reconcileLead(data({ from: null, beforeBook: 3 }), null)?.text).toContain('帳簿の始まり');
    expect(reconcileLead(data({ from: null }), null)).toBeNull();
  });
});

describe('txsWaiting', () => {
  it('takes the transactions an open line may be tied to, not those another account ties', () => {
    const c = (candidates: unknown[]) => ({ candidates }) as unknown as StatementLineCandidates;
    const map = new Map([
      ['a', c([{ kind: 'tx', txs: [{ id: 'tx1' }, { id: 'tx2' }] }])],
      ['b', c([{ kind: 'planned', tx: { id: 'tx3' } }, { kind: 'transfer', tx: { id: 'tx4' } }, { kind: 'filebox' }])],
    ]);
    expect([...txsWaiting(map)]).toEqual(['tx1', 'tx2', 'tx3']);
  });
});
