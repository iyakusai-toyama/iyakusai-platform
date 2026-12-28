import { BOOKS_LIMITS } from '../../../shared/books.js';

// The words and digits of an amount typed by a person (YenInput.tsx, and parseYen of common.tsx).

/** The digits of an amount typed: without commas, 円 and spaces, full-width digits as half-width ones. */
export const yenDigits = (text: string) => text.normalize('NFKC').replace(/[,円\s]/g, '');

/** A whole number, below zero too (期首の残高); − is the minus a Japanese keyboard gives. */
export const AMOUNT = /^[-−]?\d+$/;

/** An amount as it is shown while it is typed: 3300 → 3,300. What is no number is left as typed. */
export function groupYen(text: string): string {
  const digits = yenDigits(text);
  return AMOUNT.test(digits) ? digits.replace(/\B(?=(\d{3})+$)/g, ',') : text;
}

/** Where the caret goes in the grouped text: after as many digits as it had before it. */
export function caretAfterGrouping(before: string, grouped: string): number {
  const digits = yenDigits(before).length;
  let seen = 0;
  for (let i = 0; i < grouped.length; i += 1) {
    if (seen === digits) return i;
    if (grouped[i] !== ',') seen += 1;
  }
  return grouped.length;
}

/**
 * Backspace or Delete on a comma takes the digit beside it: the comma alone comes back, and the key would do nothing.
 * `caret` is where the caret is in `typed` (the text after the key). Null: the key took a digit, nothing to do.
 */
export function eraseThroughComma(shown: string, typed: string, caret: number, inputType: string): { text: string; caret: number } | null {
  if (inputType !== 'deleteContentBackward' && inputType !== 'deleteContentForward') return null;
  if (typed.length !== shown.length - 1 || shown[caret] !== ',' || yenDigits(typed) !== yenDigits(shown)) return null;
  const at = inputType === 'deleteContentBackward' ? caret - 1 : caret;
  if (at < 0 || at >= typed.length) return null;
  return { text: typed.slice(0, at) + typed.slice(at + 1), caret: at };
}

/**
 * Why parseYen refused an amount, in words (2026-12-28, 練習場の声「記帳上限１億円でした」): a number too large was told
 * 「金額を数字で入力してください」 though it was a number.
 */
export function yenProblem(text: string, example: string): string {
  const digits = yenDigits(text);
  if (/^\d+$/.test(digits) && Number(digits) > BOOKS_LIMITS.amountMax) return `金額が大きすぎます。1 件に入力できるのは ${BOOKS_LIMITS.amountMax.toLocaleString('en-US')} 円までです。`;
  return `金額を数字で入力してください（例: ${example}）。`;
}
