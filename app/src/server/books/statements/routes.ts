import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ACCOUNT_ID, accountTitle, oneLine } from '../../../shared/books.js';
import {
  readStatementLine,
  STATEMENT_IMPORT_ID,
  STATEMENT_LIMITS,
  STATEMENT_LINE_ID,
  STATEMENT_LINE_STATES,
  type StatementAccountView,
  type StatementImportCounts,
  type StatementImportResponse,
  type StatementImportView,
  type StatementLineState,
  type StatementLineView,
  type StatementLinesResponse,
  type StatementPlanLine,
  type StatementsOverview,
} from '../../../shared/books-statements.js';
import { PAYMENT_LIMITS } from '../../../shared/payments.js';
import { DomainError, notFound } from '../../domain/types.js';
import { historyDetail, type BooksRouteContext } from '../context.js';
import { CashStore } from '../cash/store.js';
import { bookMode, lineKey, lineLinks, LedgerStore } from '../ledger/index.js';
import type { AccountRow } from '../store.js';
import { openStatements, STATEMENTS_FEATURE } from './access.js';
import { bookStarts, linesByAccount, reconcileAccount } from './reconcile.js';
import { lineStatuses, type LineStatus } from './state.js';
import { StatementsStore, type NewStatementLine, type StatementLineRow } from './store.js';

// 口座：明細から記帳 (第 2 弾 A-1, 2026-12-12, 要件 C), after the switch to the single-entry book (版 '2'). The routes
// are under /api/books/ledger/statements and check, in this order: the part's switch (404 while 'statements' is off),
// the permission (403: 会計を見る reads, 会計の確定 imports and sets lines aside), the book's version (409 before the
// switch). This part writes no transaction yet (候補と登録・照合 is A-2).
// - A statement (a CSV mapped on the screen, the same cells as 入金確認's import) comes in per money account, money in
//   and money out. The preview and the import send the same rows; the import is written only when its plan is the one
//   previewed (planToken), in one SQLite transaction. A line already in the account (the same key) is not added again.
// - Each line has the key the book ties bank lines by (ledger/line-key.ts), the one 入金確認's deposits have: a line is
//   登録済み when the book has a live link of its key from the line itself or from 入金確認's deposit of the same bank
//   line (入金から記帳, its mark). So the same bank line imported by 入金確認 and here is counted and tied once. A key
//   tied by another account's line leaves the line 未処理 with a conflict (state.ts). 対象外 is this part's own mark,
//   kept with a note and put back on request; a line in the books cannot be set aside.
// - An import nothing was done with yet (no line tied by itself, none set aside) can be taken back: its rows stay,
//   marked, and the statement can be imported again (into the right account).
// Nothing here logs a description or an amount; the history keeps the account, the counts and the days only.

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const cell = z.string().max(PAYMENT_LIMITS.statementCell * 2);
const importBody = z.strictObject({
  accountId: z.string().regex(ACCOUNT_ID),
  dryRun: z.boolean(),
  label: z.string().max(STATEMENT_LIMITS.label * 2).optional(),
  rows: z
    .array(z.strictObject({ line: z.number().int().min(1).max(1_000_000), date: cell, description: cell, deposit: cell, withdrawal: cell, balance: cell }))
    .min(1)
    .max(STATEMENT_LIMITS.rows),
  planToken: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
});
const linesQuery = z.strictObject({
  accountId: z.string().regex(ACCOUNT_ID),
  state: z.enum([...STATEMENT_LINE_STATES, 'all']).default('all'),
  from: day.optional(),
  to: day.optional(),
});
const linesBody = z.strictObject({
  lines: z
    .array(z.strictObject({ id: z.string().regex(STATEMENT_LINE_ID), expectedVersion: z.number().int().min(1) }))
    .min(1)
    .max(STATEMENT_LIMITS.bulk),
  note: z.string().max(STATEMENT_LIMITS.note * 2).optional(),
});
const importParams = z.strictObject({ importId: z.string().regex(STATEMENT_IMPORT_ID) });

// eslint-disable-next-line no-control-regex
const LABEL_CONTROL = /[\u0000-\u001f\u007f]/g;

const emptyCounts = (): Record<StatementLineState, number> => ({ open: 0, booked: 0, excluded: 0 });

export function registerStatementRoutes(app: FastifyInstance, ctx: BooksRouteContext): void {
  const { deps } = ctx;
  const statements = new StatementsStore(ctx.store);

  // The 未処理 lines of every account, for 口座's tab and やること (A-3): 0 while the part is off or before the switch.
  ctx.addSummaryCount('statements', () => {
    try {
      if (!ctx.featureOn(STATEMENTS_FEATURE) || bookMode(ctx.store) !== 'ledger') return 0;
      const lines = statements.liveLines();
      const statuses = lineStatuses(LedgerStore.of(ctx.store), statements, lines);
      return lines.filter((l) => statuses.get(l.id)!.state === 'open').length;
    } catch {
      return 0;
    }
  });

  ctx.addHistoryText((h) => {
    if (h.subject !== 'stmt_import' && h.subject !== 'stmt_line') return null;
    const { n, s, withNote } = historyDetail(h);
    switch (h.action) {
      case 'statement_imported': {
        const range = s('firstDate') ? `・${s('firstDate')}〜${s('lastDate')}` : '';
        return `明細を取り込みました（${s('accountName')}・入金 ${n('inCount')} 件・出金 ${n('outCount')} 件${range}）`;
      }
      case 'statement_import_removed':
        return `明細の取り込みを取り消しました（${s('accountName')}・${n('added')} 件）`;
      case 'statement_excluded':
        return withNote('明細の行を帳簿に入れない行にしました');
      case 'statement_restored':
        return '明細の行を未処理に戻しました';
      default:
        return null;
    }
  });

  const open = (request: Parameters<typeof openStatements>[1], who: 'viewer' | 'editor') => openStatements(ctx, request, who);

  const moneyAccount = (id: string, forImport: boolean): AccountRow => {
    const a = ctx.store.account(id);
    if (!a || a.money !== 1) throw new DomainError('validation', '口座には「口座（現金・預金）」の印がある科目を選んでください。', { field: 'accountId' });
    if (forImport && a.active !== 1) throw new DomainError('validation', '無効の口座には取り込めません。科目の設定で有効に戻してから取り込んでください。', { field: 'accountId' });
    return a;
  };

  const nameOfAccount = (id: string): string => {
    const a = ctx.store.account(id);
    return a ? accountTitle(a) : '（不明な口座）';
  };

  const lineView = (ledger: LedgerStore, l: StatementLineRow, status: LineStatus): StatementLineView => ({
    id: l.id,
    accountId: l.accountId,
    importId: l.importId,
    line: l.line,
    date: l.date,
    direction: l.direction,
    description: l.description,
    amountYen: l.amountYen,
    balanceYen: l.balanceYen,
    state: status.state,
    version: l.version,
    excluded: l.excludedAt ? { at: l.excludedAt, byName: ctx.nameOf(l.excludedBy ?? ''), note: l.excludeNote } : null,
    booked: status.link
      ? {
          via: status.link.lineKind,
          sameLine: status.own,
          txs: status.link.txIds.map((id) => ({ id, number: ledger.tx(id)?.number ?? '' })),
          note: status.link.note,
          at: status.link.linkedAt,
          byName: ctx.nameOf(status.link.linkedBy),
        }
      : null,
    conflict: status.conflict ? { ...status.conflict, accountName: status.conflict.accountId ? nameOfAccount(status.conflict.accountId) : '（不明な口座）' } : null,
  });

  /** Each row: a new line (with its key), one the account has already, or unreadable. Read only. */
  const plan = (ledger: LedgerStore, accountId: string, rows: z.infer<typeof importBody>['rows']): { rows: StatementPlanLine[]; lines: NewStatementLine[] } => {
    const read = rows.map((r) => ({ line: r.line, result: readStatementLine(r) }));
    const dupKeys = read.flatMap((r) => (r.result.kind === 'line' ? [lineKey(r.result)] : []));
    const stored = statements.liveKeys(accountId, dupKeys);
    // Equal rows in one file (a statement without a balance column) are separate lines: the n-th is a duplicate only
    // when the account has n already (入金確認's rule). A new one takes the first number free among the account's
    // lines and this plan's: n itself, unless an import taken back left a gap (then the keys stay 1…m, as 入金確認's).
    const seen = new Map<string, number>();
    const used = new Map<string, Set<string>>();
    const out: StatementPlanLine[] = [];
    const lines: NewStatementLine[] = [];
    for (const { line, result } of read) {
      if (result.kind === 'unreadable') {
        out.push({ line, action: 'unreadable', direction: null, date: null, description: '', amountYen: null, balanceYen: null, reason: result.reason, booked: false, otherAccount: null });
        continue;
      }
      const base = { line, direction: result.direction, date: result.date, description: result.description, amountYen: result.amountYen, balanceYen: result.balanceYen };
      const dupKey = lineKey(result);
      const n = (seen.get(dupKey) ?? 0) + 1;
      seen.set(dupKey, n);
      if ((stored.get(dupKey)?.size ?? 0) >= n) {
        out.push({ ...base, action: 'duplicate', reason: 'この口座に取り込み済みの行です', booked: false, otherAccount: null });
        continue;
      }
      const taken = used.get(dupKey) ?? new Set(stored.get(dupKey));
      let occurrence = 1;
      while (taken.has(lineKey(result, occurrence))) occurrence += 1;
      taken.add(lineKey(result, occurrence));
      used.set(dupKey, taken);
      out.push({ ...base, action: 'new', reason: '', booked: false, otherAccount: null });
      lines.push({ line, direction: result.direction, date: result.date, description: result.description, amountYen: result.amountYen, balanceYen: result.balanceYen, dupKey, lineKey: lineKey(result, occurrence) });
    }
    const keys = lines.map((l) => l.lineKey);
    const links = lineLinks(ledger, keys);
    const others = statements.otherAccounts(accountId, keys);
    const byLine = new Map(lines.map((l) => [l.line, l]));
    for (const row of out) {
      const l = row.action === 'new' ? byLine.get(row.line) : undefined;
      if (!l) continue;
      // In the books already through 入金確認 (入金から記帳 or its mark). A key tied by another account's line shows as
      // otherAccount instead (state.ts: the line comes in 未処理 with a conflict).
      row.booked = links.get(l.lineKey)?.lineKind === 'payments_deposit';
      const other = others.get(l.lineKey);
      row.otherAccount = other ? nameOfAccount(other) : null;
    }
    return { rows: out, lines };
  };

  const tokenOf = (accountId: string, rows: StatementPlanLine[]) =>
    createHash('sha256')
      .update(JSON.stringify([accountId, rows.map((r) => [r.line, r.action, r.direction, r.date, r.amountYen, r.balanceYen, r.description, r.reason, r.booked, r.otherAccount])]))
      .digest('hex');

  const countsOf = (rows: StatementPlanLine[]): StatementImportCounts => {
    const c: StatementImportCounts = { new: 0, duplicate: 0, unreadable: 0, newIn: 0, newOut: 0, booked: 0, otherAccount: 0 };
    for (const r of rows) {
      c[r.action] += 1;
      if (r.action !== 'new') continue;
      if (r.direction === 'in') c.newIn += 1;
      else c.newOut += 1;
      if (r.booked) c.booked += 1;
      if (r.otherAccount) c.otherAccount += 1;
    }
    return c;
  };

  // ---- the overview and the lines

  app.get('/api/books/ledger/statements', async (request): Promise<StatementsOverview> => {
    const { ledger } = open(request, 'viewer');
    const lines = statements.liveLines();
    const statuses = lineStatuses(ledger, statements, lines);
    type Entry = { counts: Record<StatementLineState, number>; firstDate: string | null; lastDate: string | null };
    const byAccount = new Map<string, Entry>();
    const doneByImport = new Set<string>();
    for (const l of lines) {
      const status = statuses.get(l.id)!;
      const entry: Entry = byAccount.get(l.accountId) ?? { counts: emptyCounts(), firstDate: null, lastDate: null };
      entry.counts[status.state] += 1;
      if (entry.firstDate === null || l.date < entry.firstDate) entry.firstDate = l.date;
      if (entry.lastDate === null || l.date > entry.lastDate) entry.lastDate = l.date;
      byAccount.set(l.accountId, entry);
      if (l.excludedAt || status.own) doneByImport.add(l.importId);
    }
    const cashIds = new Set(new CashStore(ctx.store).cashAccountIds());
    const lastImport = statements.lastImportAt();
    // The card's 差: the last day 残高照合 compares (reconcile.ts), so the card and the list never disagree.
    const accountLines = linesByAccount(lines);
    const startOf = bookStarts(ledger);
    const accounts: StatementAccountView[] = ctx.store
      .accounts()
      .filter((a) => a.money === 1 && (a.active === 1 || byAccount.has(a.id)))
      .map((a) => {
        const entry = byAccount.get(a.id);
        return {
          accountId: a.id,
          name: accountTitle(a),
          active: a.active === 1,
          counts: entry?.counts ?? emptyCounts(),
          firstDate: entry?.firstDate ?? null,
          lastDate: entry?.lastDate ?? null,
          lastImportAt: lastImport.get(a.id) ?? null,
          cash: cashIds.has(a.id),
          statementBalance: accountLines.has(a.id) ? ctx.checked(() => reconcileAccount({ ledger, accountId: a.id, lines: accountLines.get(a.id)!, statuses, start: startOf(a.id) }).last) : null,
        };
      });
    const imports: StatementImportView[] = statements.imports(STATEMENT_LIMITS.imports).map((i) => ({
      id: i.id,
      accountId: i.accountId,
      accountName: nameOfAccount(i.accountId),
      at: i.at,
      actorName: ctx.nameOf(i.actorId),
      label: i.label,
      added: i.added,
      removed: i.removedAt !== null,
      removable: i.removedAt === null && !doneByImport.has(i.id),
    }));
    return { accounts, imports };
  });

  app.get('/api/books/ledger/statements/lines', async (request): Promise<StatementLinesResponse> => {
    const { ledger } = open(request, 'viewer');
    const q = deps.parse(linesQuery, request.query);
    moneyAccount(q.accountId, false);
    const all = statements.linesOf(q.accountId);
    const statuses = lineStatuses(ledger, statements, all);
    const counts = emptyCounts();
    const matched: StatementLineRow[] = [];
    for (const l of all) {
      const state = statuses.get(l.id)!.state;
      counts[state] += 1;
      if (q.state !== 'all' && state !== q.state) continue;
      if ((q.from && l.date < q.from) || (q.to && l.date > q.to)) continue;
      matched.push(l);
    }
    const shown = matched.length > STATEMENT_LIMITS.shown ? matched.slice(-STATEMENT_LIMITS.shown) : matched;
    return { accountId: q.accountId, counts, lines: shown.map((l) => lineView(ledger, l, statuses.get(l.id)!)), truncated: shown.length < matched.length };
  });

  // ---- the import (the preview with dryRun, then the same rows with the plan token)

  app.post('/api/books/ledger/statements/import', { bodyLimit: 2 * 1024 * 1024 }, async (request): Promise<StatementImportResponse> => {
    const { user, ledger } = open(request, 'editor');
    const body = deps.parse(importBody, request.body);
    const account = moneyAccount(body.accountId, true);
    const label = (body.label ?? '').replace(LABEL_CONTROL, '').trim().slice(0, STATEMENT_LIMITS.label) || '入出金明細';
    const run = () => {
      const p = plan(ledger, account.id, body.rows);
      const planToken = tokenOf(account.id, p.rows);
      let importId: string | null = null;
      if (!body.dryRun) {
        // Only the plan the person checked is written: a statement imported since, or a line booked since, stops it.
        if (body.planToken !== planToken) throw new DomainError('conflict', 'プレビューのあとに、この口座の明細か帳簿が変わりました。プレビューを作り直してから、もう一度取り込んでください。');
        if (p.lines.length > 0) {
          const now = deps.clock();
          importId = statements.addImport(account.id, label, p.lines, user.id, now);
          const dates = p.lines.map((l) => l.date).sort();
          ctx.store.addHistory('stmt_import', importId, user.id, now, 'statement_imported', {
            accountId: account.id,
            accountName: accountTitle(account),
            inCount: p.lines.filter((l) => l.direction === 'in').length,
            outCount: p.lines.filter((l) => l.direction === 'out').length,
            firstDate: dates[0] ?? '',
            lastDate: dates[dates.length - 1] ?? '',
          });
        }
      }
      return { dryRun: body.dryRun, accountId: account.id, counts: countsOf(p.rows), rows: p.rows, planToken, importId };
    };
    return body.dryRun ? run() : ctx.store.tx(run);
  });

  app.post('/api/books/ledger/statements/imports/:importId/remove', async (request): Promise<{ removed: true }> => {
    const { user, ledger } = open(request, 'editor');
    const { importId } = deps.parse(importParams, request.params);
    ctx.store.tx(() => {
      const imp = statements.import(importId);
      if (!imp) throw notFound();
      if (imp.removedAt) throw new DomainError('conflict', 'この取り込みは、もう取り消されています。再読み込みしてください。');
      const lines = statements.linesOfImport(importId);
      const statuses = lineStatuses(ledger, statements, lines);
      const done = lines.some((l) => l.excludedAt !== null || statuses.get(l.id)!.own);
      if (done) throw new DomainError('conflict', 'この取り込みの行に、登録したもの・帳簿に入れない行にしたものがあります。先にそれを未処理に戻してから取り消してください。');
      const now = deps.clock();
      statements.removeImport(importId, user.id, now);
      ctx.store.addHistory('stmt_import', importId, user.id, now, 'statement_import_removed', { accountId: imp.accountId, accountName: nameOfAccount(imp.accountId), added: imp.added });
    });
    return { removed: true };
  });

  // ---- 対象外 and back (one line or many, all or nothing)

  const linesOfBody = (body: z.infer<typeof linesBody>): StatementLineRow[] => {
    const ids = new Set<string>();
    for (const l of body.lines) {
      if (ids.has(l.id)) throw new DomainError('validation', '同じ行が 2 回あります。', { field: 'lines' });
      ids.add(l.id);
    }
    return body.lines.map((l) => {
      const row = statements.line(l.id);
      if (!row || row.removedAt) throw new DomainError('conflict', '選んだ行の一部が見つかりません（取り込みが取り消されたなど）。再読み込みしてください。');
      if (row.version !== l.expectedVersion) throw new DomainError('conflict', 'ほかの人が先に明細の行を変更しました。再読み込みしてから、もう一度操作してください。');
      return row;
    });
  };

  app.post('/api/books/ledger/statements/exclude', async (request): Promise<{ excluded: number }> => {
    const { user, ledger } = open(request, 'editor');
    const body = deps.parse(linesBody, request.body);
    const note = ctx.checked(() => oneLine(body.note ?? '', STATEMENT_LIMITS.note, 'メモ', 'note'));
    const excluded = ctx.store.tx(() => {
      const rows = linesOfBody(body);
      const statuses = lineStatuses(ledger, statements, rows);
      if (rows.some((r) => statuses.get(r.id)!.state === 'booked')) throw new DomainError('conflict', '帳簿に登録済みの行は「帳簿に入れない」にできません。再読み込みしてください。');
      if (rows.some((r) => r.excludedAt !== null)) throw new DomainError('conflict', '選んだ行の一部は、もう帳簿に入れない行です。再読み込みしてください。');
      const now = deps.clock();
      for (const r of rows) {
        statements.setExcluded(r.id, note, user.id, now);
        ctx.store.addHistory('stmt_line', r.id, user.id, now, 'statement_excluded', { note });
      }
      return rows.length;
    });
    return { excluded };
  });

  app.post('/api/books/ledger/statements/restore', async (request): Promise<{ restored: number }> => {
    const { user } = open(request, 'editor');
    const body = deps.parse(linesBody, request.body);
    const restored = ctx.store.tx(() => {
      const rows = linesOfBody(body);
      if (rows.some((r) => r.excludedAt === null)) throw new DomainError('conflict', '選んだ行の一部は、帳簿に入れない行ではありません。再読み込みしてください。');
      const now = deps.clock();
      for (const r of rows) {
        statements.clearExcluded(r.id);
        ctx.store.addHistory('stmt_line', r.id, user.id, now, 'statement_restored', null);
      }
      return rows.length;
    });
    return { restored };
  });
}
