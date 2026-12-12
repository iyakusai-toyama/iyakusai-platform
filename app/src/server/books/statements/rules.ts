import { ruleCategoryFits, STATEMENT_RULE_LIMITS, statementTextKey, ruleMatches, type StatementRuleInput, type StatementRuleMatch } from '../../../shared/books-statements.js';
import { newId, type BooksStore } from '../store.js';
import type { StatementLineRow } from './store.js';

// 明細のルール (A-4b, 2026-12-12; 見直し_v1 §5.3 (a)「次から同じ摘要は、この科目を候補にする」, 委員長の決定 Q4「候補に出す
// だけ」): the rules of the settings (stmt_rules, schema.ts) and what they offer a line. Whatever is here only ever
// reaches the screen as a candidate (source 'rule') and the start of the 登録 form (candidates.ts): nothing registers a
// line by itself, and the writes of 登録 take only what the screen sends. Rules have no fiscal year; they are turned off
// or removed with a mark, never deleted.

export interface StatementRuleRow {
  id: string;
  name: string;
  note: string;
  match: StatementRuleMatch;
  text: string;
  key: string;
  direction: 'in' | 'out';
  accountId: string | null;
  categoryId: string | null;
  counterparty: string;
  department: string;
  active: boolean;
  version: number;
  createdAt: string;
  createdBy: string;
  updatedAt: string;
  updatedBy: string;
  removedAt: string | null;
}

type Raw = Record<string, unknown>;
const orNull = (v: unknown) => (v === null || v === undefined ? null : String(v));
const ruleOf = (r: Raw): StatementRuleRow => ({
  id: String(r.id),
  name: String(r.name),
  note: String(r.note ?? ''),
  match: String(r.match_kind) as StatementRuleMatch,
  text: String(r.match_text),
  key: String(r.match_key),
  direction: String(r.direction) as 'in' | 'out',
  accountId: orNull(r.account_id),
  categoryId: orNull(r.category_id),
  counterparty: String(r.counterparty ?? ''),
  department: String(r.department ?? ''),
  active: Number(r.active) === 1,
  version: Number(r.version),
  createdAt: String(r.created_at),
  createdBy: String(r.created_by),
  updatedAt: String(r.updated_at),
  updatedBy: String(r.updated_by),
  removedAt: orNull(r.removed_at),
});

/** The rows of stmt_rules. Writes run inside the caller's BooksStore.tx. */
export class StatementRulesStore {
  constructor(readonly books: BooksStore) {}

  /** The rules not removed, oldest first. */
  list(): StatementRuleRow[] {
    return (this.books.db.prepare('SELECT * FROM stmt_rules WHERE removed_at IS NULL ORDER BY created_at, id').all() as Raw[]).map(ruleOf);
  }

  get(id: string): StatementRuleRow | null {
    const r = this.books.db.prepare('SELECT * FROM stmt_rules WHERE id=?').get(id) as Raw | undefined;
    return r ? ruleOf(r) : null;
  }

  /** An active rule (not removed) of the same words, way and account, other than `exceptId`. */
  sameActive(v: Pick<StatementRuleInput, 'match' | 'text' | 'direction' | 'accountId'>, exceptId: string | null): StatementRuleRow | null {
    const r = this.books.db
      .prepare("SELECT * FROM stmt_rules WHERE removed_at IS NULL AND active=1 AND match_kind=? AND match_key=? AND direction=? AND IFNULL(account_id,'')=? AND id<>?")
      .get(v.match, statementTextKey(v.text), v.direction, v.accountId ?? '', exceptId ?? '') as Raw | undefined;
    return r ? ruleOf(r) : null;
  }

  insert(v: StatementRuleInput, actor: string, now: string): StatementRuleRow {
    const id = newId('sr');
    this.books.db
      .prepare(
        'INSERT INTO stmt_rules(id,name,note,match_kind,match_text,match_key,direction,account_id,category_id,counterparty,department,active,version,created_at,created_by,updated_at,updated_by) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,1,?,?,?,?)',
      )
      .run(id, v.name, v.note, v.match, v.text, statementTextKey(v.text), v.direction, v.accountId, v.categoryId, v.counterparty, v.department, v.active ? 1 : 0, now, actor, now, actor);
    return this.get(id)!;
  }

  update(id: string, v: StatementRuleInput, actor: string, now: string): StatementRuleRow {
    this.books.db
      .prepare(
        'UPDATE stmt_rules SET name=?, note=?, match_kind=?, match_text=?, match_key=?, direction=?, account_id=?, category_id=?, counterparty=?, department=?, active=?, version=version+1, updated_at=?, updated_by=? WHERE id=?',
      )
      .run(v.name, v.note, v.match, v.text, statementTextKey(v.text), v.direction, v.accountId, v.categoryId, v.counterparty, v.department, v.active ? 1 : 0, now, actor, id);
    return this.get(id)!;
  }

  remove(id: string, actor: string, now: string): void {
    this.books.db.prepare('UPDATE stmt_rules SET removed_at=?, removed_by=?, version=version+1 WHERE id=?').run(now, actor, id);
  }
}

/**
 * Why a rule offers nothing now, or null: its 科目 is gone, turned off, or not one of its way (収入 for money in, 支出
 * for money out, 預り金・仮受金 either way: #276). A rule with only 相手先・部局 offers those.
 */
export function ruleProblem(books: BooksStore, rule: Pick<StatementRuleRow, 'categoryId' | 'direction'>): string | null {
  if (!rule.categoryId) return null;
  const a = books.account(rule.categoryId);
  if (!a) return '科目が見つかりません。科目を選び直してください。';
  if (a.active !== 1) return '科目が無効です。科目を有効に戻すか選び直すまで、候補に出ません。';
  if (!ruleCategoryFits(a, rule.direction)) return `${rule.direction === 'in' ? '入金' : '出金'}の行には使えない科目です。選び直してください。`;
  return null;
}

/** What a rule offers a line (shown on the candidate). */
export interface RuleSuggestion {
  ruleId: string;
  /** The rule's name and note, shown on the candidate. */
  name: string;
  note: string;
  categoryId: string | null;
  counterparty: string;
  department: string;
}

const STRENGTH: Record<StatementRuleMatch, number> = { equals: 0, prefix: 1, contains: 2 };

/**
 * The rules' suggestions for a line, strongest first (AI の案: the same words, then words it starts with, then words in
 * it; then longer words; then the rule changed last), up to STATEMENT_RULE_LIMITS.suggestions: the active rules of the
 * line's way and account (or of every account) whose words match its 摘要 and whose 科目 can be used. `rules`: the list,
 * read once for many lines.
 */
export function ruleSuggestions(books: BooksStore, line: StatementLineRow, rules: readonly StatementRuleRow[] = new StatementRulesStore(books).list()): RuleSuggestion[] {
  return rules
    .filter((r) => r.active && r.removedAt === null && r.direction === line.direction && (r.accountId === null || r.accountId === line.accountId) && ruleMatches(r.match, r.key, line.description) && ruleProblem(books, r) === null)
    .sort((a, b) => STRENGTH[a.match] - STRENGTH[b.match] || b.key.length - a.key.length || b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, STATEMENT_RULE_LIMITS.suggestions)
    .map((r) => ({ ruleId: r.id, name: r.name, note: r.note, categoryId: r.categoryId, counterparty: r.counterparty, department: r.department }));
}
