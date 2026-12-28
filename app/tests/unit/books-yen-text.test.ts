import { describe, expect, it } from 'vitest';
import { caretAfterGrouping, eraseThroughComma, groupYen, yenDigits, yenProblem } from '../../src/client/components/books/yenText.js';
import { balancesWords, movesWords } from '../../src/client/components/books/ledger/balancesWords.js';

// 会計's amount fields with the comma every three digits (2026-12-28, 練習場の声「3桁ごとにカンマがほしい」), and what the
// balances of a chosen day say about today's.

describe('yenText', () => {
  it('takes the digits out of what was typed or pasted: commas, 円, spaces, full-width digits', () => {
    expect(yenDigits('1,234,567')).toBe('1234567');
    expect(yenDigits('１２，３４５')).toBe('12345');
    expect(yenDigits(' 1,000 円')).toBe('1000');
    expect(yenDigits('')).toBe('');
  });

  it('puts a comma every three digits and leaves what is not an amount as it was typed', () => {
    expect(groupYen('1234567')).toBe('1,234,567');
    expect(groupYen('999')).toBe('999');
    expect(groupYen('-1234')).toBe('-1,234');
    expect(groupYen('12,34')).toBe('1,234');
    expect(groupYen('12a')).toBe('12a');
    expect(groupYen('')).toBe('');
  });

  it('keeps the caret after the same digit when a comma comes or goes', () => {
    expect(caretAfterGrouping('1234', '1,234')).toBe(5);
    expect(caretAfterGrouping('1', '1,234')).toBe(1);
    expect(caretAfterGrouping('1,23', '12,345')).toBe(4);
    expect(caretAfterGrouping('', '1,234')).toBe(0);
  });

  it('erases the digit beside a comma, not the comma alone', () => {
    // 1,|234 and Backspace leaves 1|234: the 1 goes.
    expect(eraseThroughComma('1,234', '1234', 1, 'deleteContentBackward')).toEqual({ text: '234', caret: 0 });
    // 1|,234 and Delete leaves 1|234: the 2 goes.
    expect(eraseThroughComma('1,234', '1234', 1, 'deleteContentForward')).toEqual({ text: '134', caret: 1 });
    // A digit went, or something was typed: nothing to do.
    expect(eraseThroughComma('1,234', '1,24', 3, 'deleteContentBackward')).toBeNull();
    expect(eraseThroughComma('1,234', '1234', 1, 'insertText')).toBeNull();
  });

  it('says the limit when an amount is too large, and asks for digits otherwise', () => {
    expect(yenProblem('1,000,000,000', '1200')).toContain('999,999,999 円まで');
    expect(yenProblem('１００００００００００', '1200')).toContain('金額が大きすぎます');
    expect(yenProblem('', '1200')).toBe('金額を数字で入力してください（例: 1200）。');
    expect(yenProblem('千円', '1200')).toContain('数字で');
  });
});

describe('balancesWords.js', () => {
  const none = { count: 0, inYen: 0, outYen: 0 };
  const today = '2026-12-19';
  it('says a day before today has the balance of today when nothing moved since, and what is left out when something did', () => {
    expect(balancesWords({ asOf: '2026-12-10', today, balancesMoves: { sinceThen: none, aheadIn: none, aheadLeft: none } })).toContain('今日の残高と同じ');
    expect(balancesWords({ asOf: '2026-12-10', today, balancesMoves: { sinceThen: { count: 2, inYen: 3_000, outYen: 500 }, aheadIn: none, aheadLeft: none } })).toContain('2 件（収入 3,000円・支出 500円） は入っていません');
  });
  it('says what of the days to come is in and is not', () => {
    const ahead = { count: 1, inYen: 100_000_000, outYen: 0 };
    expect(balancesWords({ asOf: today, today, balancesMoves: { sinceThen: none, aheadIn: none, aheadLeft: ahead } })).toContain('1 件（収入 100,000,000円） は、その日が来ると入ります');
    expect(balancesWords({ asOf: today, today, balancesMoves: { sinceThen: none, aheadIn: none, aheadLeft: none } })).not.toContain('これから');
    expect(balancesWords({ asOf: '2026-12-31', today, balancesMoves: { sinceThen: none, aheadIn: ahead, aheadLeft: none } })).toContain('2026-12-31 の見込み');
  });
  it('counts a move without a sum', () => {
    expect(movesWords({ count: 1, inYen: 0, outYen: 0 })).toBe('1 件');
  });
});
