import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ACCOUNT_ID, accountTitle, BOOKS_LIMITS, oneLine } from '../../../shared/books.js';
import {
  normalizeRuleText,
  ruleCategoryFits,
  STATEMENT_RULE_ID,
  STATEMENT_RULE_LIMITS,
  STATEMENT_RULE_MATCHES,
  type StatementRuleInput,
  type StatementRuleView,
  type StatementRulesResponse,
} from '../../../shared/books-statements.js';
import { DomainError, notFound } from '../../domain/types.js';
import { historyDetail, type BooksRouteContext } from '../context.js';
import { openStatements } from './access.js';
import { ruleProblem, StatementRulesStore, type StatementRuleRow } from './rules.js';

// 明細のルール (口座：明細から記帳 A-4b, 2026-12-12) under /api/books/ledger/statements/rules, with the part's switch,
// permission and version (access.ts: 会計を見る reads, 会計の確定 writes). A rule only ever offers its 科目・相手先・部局
// as a candidate (rules.ts, candidates.ts; 委員長の決定 Q4): nothing here touches the book or a line. Each write is
// checked against the version the screen read (409). One active rule per words, way and account (409 with the other
// rule's name, AI の案: refused rather than overwritten). The history keeps the 科目 only: never the words (the 摘要 is
// the payer's name) nor the rule's name (it starts as the 摘要).

const body = z.strictObject({
  name: z.string().max(STATEMENT_RULE_LIMITS.name * 2),
  note: z.string().max(STATEMENT_RULE_LIMITS.note * 2),
  match: z.enum(STATEMENT_RULE_MATCHES),
  text: z.string().max(STATEMENT_RULE_LIMITS.text * 2),
  direction: z.enum(['in', 'out']),
  accountId: z.string().regex(ACCOUNT_ID).nullable(),
  categoryId: z.string().regex(ACCOUNT_ID).nullable(),
  counterparty: z.string().max(BOOKS_LIMITS.counterparty * 2),
  department: z.string().max(BOOKS_LIMITS.department * 2),
  active: z.boolean(),
});
const params = z.strictObject({ id: z.string().regex(STATEMENT_RULE_ID) });
const version = z.number().int().min(1);

export function registerStatementRuleRoutes(app: FastifyInstance, ctx: BooksRouteContext): void {
  const { deps } = ctx;
  const rules = new StatementRulesStore(ctx.store);

  ctx.addHistoryText((h) => {
    if (h.subject !== 'stmt_rule') return null;
    const { s } = historyDetail(h);
    const what = s('categoryName') ? `（${s('categoryName')}）` : '';
    switch (h.action) {
      case 'statement_rule_added':
        return `明細のルールを追加しました${what}`;
      case 'statement_rule_changed':
        return `明細のルールを変更しました${what}`;
      case 'statement_rule_removed':
        return `明細のルールを削除しました${what}`;
      default:
        return null;
    }
  });

  const titleOf = (id: string | null) => {
    const a = id ? ctx.store.account(id) : null;
    return a ? accountTitle(a) : '';
  };

  const view = (r: StatementRuleRow): StatementRuleView => ({
    id: r.id,
    version: r.version,
    name: r.name,
    note: r.note,
    match: r.match,
    text: r.text,
    direction: r.direction,
    accountId: r.accountId,
    categoryId: r.categoryId,
    counterparty: r.counterparty,
    department: r.department,
    active: r.active,
    categoryName: titleOf(r.categoryId),
    accountName: titleOf(r.accountId),
    problem: ruleProblem(ctx.store, r),
    updatedAt: r.updatedAt,
    updatedByName: ctx.nameOf(r.updatedBy),
  });

  /** The rule as written: its words read as a 摘要 is, and what it offers checked (422 with the field). */
  const valuesOf = (b: z.infer<typeof body>): StatementRuleInput => {
    const fail = (field: string, message: string): never => {
      throw new DomainError('validation', message, { field });
    };
    const name = ctx.checked(() => oneLine(b.name, STATEMENT_RULE_LIMITS.name, '名前', 'name'));
    if (!name) fail('name', 'ルールの名前を入力してください。');
    const note = ctx.checked(() => oneLine(b.note, STATEMENT_RULE_LIMITS.note, '説明', 'note'));
    const text = normalizeRuleText(b.text);
    if (!text) fail('text', '摘要の文字を入力してください。');
    if (text.length > STATEMENT_RULE_LIMITS.text) fail('text', `摘要の文字は ${STATEMENT_RULE_LIMITS.text} 文字までです。`);
    const counterparty = ctx.checked(() => oneLine(b.counterparty, BOOKS_LIMITS.counterparty, '相手先', 'counterparty'));
    const department = ctx.checked(() => oneLine(b.department, BOOKS_LIMITS.department, '部局', 'department'));
    if (b.accountId) {
      const a = ctx.store.account(b.accountId);
      if (!a || a.money !== 1) fail('accountId', '口座には「口座（現金・預金）」の印がある科目を選んでください。');
    }
    if (b.categoryId) {
      const a = ctx.store.account(b.categoryId);
      // 収入 for money in, 支出 for money out, or 預り金・仮受金・仮払金 either way (#276・#279).
      if (!a || !ruleCategoryFits(a, b.direction)) fail('categoryId', `${b.direction === 'in' ? '入金の行には収入' : '出金の行には支出'}の科目か、預り金・仮受金・仮払金を選んでください。`);
      if (a!.active !== 1) fail('categoryId', '無効の科目は選べません。科目の設定で有効に戻してください。');
    }
    if (!b.categoryId && !counterparty && !department) fail('categoryId', '候補に出す科目・相手先・部局のどれかを入力してください。');
    return { name, note, match: b.match, text, direction: b.direction, accountId: b.accountId, categoryId: b.categoryId, counterparty, department, active: b.active };
  };

  /** One active rule per words, way and account. */
  const notTwice = (v: StatementRuleInput, exceptId: string | null) => {
    if (!v.active) return;
    const other = rules.sameActive(v, exceptId);
    if (other) throw new DomainError('conflict', `同じ摘要・向き・口座の明細のルール「${other.name}」がもうあります。そちらを編集するか、無効にしてから追加してください。`);
  };

  app.get('/api/books/ledger/statements/rules', async (request): Promise<StatementRulesResponse> => {
    openStatements(ctx, request, 'viewer');
    return { rules: rules.list().map(view) };
  });

  app.post('/api/books/ledger/statements/rules', async (request, reply) => {
    const { user } = openStatements(ctx, request, 'editor');
    const v = valuesOf(deps.parse(body, request.body));
    const made = ctx.store.tx(() => {
      if (rules.list().length >= STATEMENT_RULE_LIMITS.rules) throw new DomainError('validation', `明細のルールは ${STATEMENT_RULE_LIMITS.rules} 件までです。使っていないルールを削除してから追加してください。`);
      notTwice(v, null);
      const now = deps.clock();
      const r = rules.insert(v, user.id, now);
      ctx.store.addHistory('stmt_rule', r.id, user.id, now, 'statement_rule_added', { categoryName: titleOf(r.categoryId) });
      return r;
    });
    return reply.code(201).send({ rule: view(made) });
  });

  app.put('/api/books/ledger/statements/rules/:id', async (request) => {
    const { user } = openStatements(ctx, request, 'editor');
    const { id } = deps.parse(params, request.params);
    const b = deps.parse(body.extend({ expectedVersion: version }), request.body);
    const { expectedVersion, ...rest } = b;
    const v = valuesOf(rest);
    const changed = ctx.store.tx(() => {
      const r = rules.get(id);
      if (!r || r.removedAt) throw notFound();
      if (r.version !== expectedVersion) throw new DomainError('conflict', 'ほかの人が先にこのルールを変更しました。再読み込みしてから、もう一度操作してください。');
      notTwice(v, id);
      const now = deps.clock();
      const out = rules.update(id, v, user.id, now);
      ctx.store.addHistory('stmt_rule', id, user.id, now, 'statement_rule_changed', { categoryName: titleOf(out.categoryId) });
      return out;
    });
    return { rule: view(changed) };
  });

  app.post('/api/books/ledger/statements/rules/:id/remove', async (request) => {
    const { user } = openStatements(ctx, request, 'editor');
    const { id } = deps.parse(params, request.params);
    const { expectedVersion } = deps.parse(z.strictObject({ expectedVersion: version }), request.body);
    ctx.store.tx(() => {
      const r = rules.get(id);
      if (!r || r.removedAt) throw notFound();
      if (r.version !== expectedVersion) throw new DomainError('conflict', 'ほかの人が先にこのルールを変更しました。再読み込みしてから、もう一度操作してください。');
      const now = deps.clock();
      rules.remove(id, user.id, now);
      ctx.store.addHistory('stmt_rule', id, user.id, now, 'statement_rule_removed', { categoryName: titleOf(r.categoryId) });
    });
    return { removed: true };
  });
}
