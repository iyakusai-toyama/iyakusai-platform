import type { BooksStore } from '../store.js';
import type { StatementLineRow } from './store.js';

// 明細のルール (A-4 fills this in): what a rule of the settings suggests for a line (「次から同じ摘要は、この科目を
// 候補にする」). The chair's decision (Q4, 2026-12-11): a rule is a candidate only, never registered without a person, so
// whatever is here only ever reaches the screen as a candidate (source 'rule') and the start of the form.

export interface RuleSuggestion {
  /** The rule's name, shown on the candidate. */
  name: string;
  categoryId: string | null;
  counterparty: string;
  department: string;
}

/** The rules' suggestions for a line, strongest first. None until A-4 keeps rules in the settings. */
export function ruleSuggestions(_books: BooksStore, _line: StatementLineRow): RuleSuggestion[] {
  return [];
}
