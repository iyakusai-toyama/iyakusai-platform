// 前回の相手先 (2026-12-11, R5 of 会計の使いやすさ見直し): in 帳簿's 記帳する (版 '2'), the counterparties written before
// are offered as the 相手先's choices, and choosing one fills the fields not touched yet with what its last
// transaction of the same kind had (口座・科目・部局), as 証憑から選ぶ does. Read with 会計を見る; nothing is written.

/** How a 相手先 is matched (the form and the server alike): NFKC, spaces folded, any case. */
export function counterpartyKey(value: string): string {
  return value.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
}

/** The last 収入 or 支出 with one 相手先 (by 日付, then the order put in). */
export interface TxSuggestion {
  counterparty: string;
  kind: 'income' | 'expense';
  /** Null: none on it, or the account is turned off since (it cannot be chosen again). */
  accountId: string | null;
  categoryId: string | null;
  department: string;
  /** The transaction it comes from: its 日付 and number (said on the form). */
  date: string;
  number: string;
}

export interface TxSuggestionsResponse {
  /** Newest first; one per 相手先 and kind; at most TX_SUGGESTIONS_MAX. */
  suggestions: TxSuggestion[];
}

/** The most the form is sent (the committee writes about 500 transactions a year). */
export const TX_SUGGESTIONS_MAX = 300;
