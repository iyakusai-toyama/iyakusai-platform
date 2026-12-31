import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ACCOUNT_ID, accountTitle, oneLine } from '../../../shared/books.js';
import {
  STATEMENT_IMPORT_ID,
  STATEMENT_LIMITS,
  STATEMENT_LINE_ID,
  STATEMENT_LINE_STATES,
  type StatementAccountView,
  type StatementBankAvailability,
  type StatementBankImportResponse,
  type StatementImportResponse,
  type StatementImportView,
  type StatementLineState,
  type StatementLineView,
  type StatementLinesResponse,
  type StatementsOverview,
} from '../../../shared/books-statements.js';
import { PAYMENT_LIMITS } from '../../../shared/payments.js';
import { BankFlowError, type BankService } from '../../bank/service.js';
import { BANK_PERIOD_DAYS, bankAccountOf, bankAvailability, bankFlowAnswer, bankStatementRows, checkBankPeriod, requireBank, sameAccountNumber } from '../../bank/statement.js';
import { DomainError, notFound } from '../../domain/types.js';
import { HttpError } from '../../http/http-error.js';
import { accountNumbers } from '../accounts/numbers.js';
import { historyDetail, type BooksRouteContext } from '../context.js';
import { CashStore } from '../cash/store.js';
import { addDays, bookMode, LedgerStore } from '../ledger/index.js';
import type { AccountRow } from '../store.js';
import { openStatements, STATEMENTS_FEATURE } from './access.js';
import { statementImporter } from './import.js';
import { bookStarts, linesByAccount, reconcileAccount } from './reconcile.js';
import { lineStatuses, type LineStatus } from './state.js';
import { StatementsStore, type StatementLineRow } from './store.js';

// 口座：明細から記帳 (第 2 弾 A-1, 2026-12-12, 要件 C), after the switch to the single-entry book (版 '2'). The routes
// are under /api/books/ledger/statements and check, in this order: the part's switch (404 while 'statements' is off),
// the permission (403: 会計を見る reads, 会計の確定 imports and sets lines aside), the book's version (409 before the
// switch). This part writes no transaction yet (候補と登録・照合 is A-2).
// - A statement (a CSV mapped on the screen, the same cells as 入金確認's import) comes in per money account, money in
//   and money out. The preview and the import send the same rows; the import is written only when its plan is the one
//   previewed (planToken), in one SQLite transaction. A line already in the account (the same key) is not added again.
//   (import.ts.) The rows of the bank's API (2026-12-24) come in the same way, for an account with its 口座番号.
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
const bankQuery = z.strictObject({ accountId: z.string().regex(ACCOUNT_ID) });
const bankImportBody = z.strictObject({ accountId: importBody.shape.accountId, dryRun: z.boolean(), dateFrom: day, dateTo: day, planToken: importBody.shape.planToken });
/** The days before today a first reading starts from (AI の案). */
const BANK_FIRST_DAYS = 30;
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
/** STATEMENT_LIMITS.bulk lines of an id and a version are more than the app's own limit of a body (64 KB). */
const BULK_BODY = 1024 * 1024;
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

  const importRows = statementImporter(ctx, statements, nameOfAccount);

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
    const imports: StatementImportView[] = statements.imports().map((i) => ({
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
    return importRows({ user, ledger, account, rows: body.rows, label, dryRun: body.dryRun, planToken: body.planToken });
  });

  // ---- the same import with the rows read from the bank (2026-12-24, 要件 v5「GMO の API（照会）で全口座の入出金明細」):
  // one account at a time, the bank's account being the one with this account's 口座番号. The bank is read again on
  // 取り込む, so a line that came in after the preview stops it (planToken), as in 入金確認.

  /** Why this account cannot be read from the bank now; null when it can. */
  const bankRefusal = (accountId: string): string | null => {
    const numbers = accountNumbers(ctx.store);
    const number = numbers.get(accountId);
    if (number === undefined) return 'この口座の口座番号が未入力のため、銀行のどの口座か分かりません。会計設定の「科目」で口座番号を入力すると、銀行から読めるようになります。';
    // The same number on two accounts would bring one statement into both.
    const twin = [...numbers].find(([id, n]) => id !== accountId && ctx.store.account(id)?.active === 1 && sameAccountNumber(n, number));
    if (twin) return `「${nameOfAccount(twin[0])}」にも同じ口座番号が入力されているため、どちらの口座の明細か分かりません。会計設定の「科目」で口座番号を確かめてください。`;
    return bankAvailability(deps.bank).message;
  };

  app.get('/api/books/ledger/statements/bank', async (request): Promise<StatementBankAvailability> => {
    open(request, 'editor');
    const q = deps.parse(bankQuery, request.query);
    const account = moneyAccount(q.accountId, true);
    const message = bankRefusal(account.id);
    // From the account's last day (it may have been imported before the day was over: its lines are not added twice).
    const today = ctx.today();
    const last = statements.linesOf(account.id).reduce((d, l) => (l.date > d ? l.date : d), '');
    const from = last && last <= today ? last : addDays(today, -BANK_FIRST_DAYS);
    const end = addDays(from, BANK_PERIOD_DAYS);
    return { available: message === null, environmentLabel: bankAvailability(deps.bank).environmentLabel, message, dateFrom: from, dateTo: end < today ? end : today, today };
  });

  app.post('/api/books/ledger/statements/bank', async (request): Promise<StatementBankImportResponse> => {
    const reader = open(request, 'editor').user;
    const body = deps.parse(bankImportBody, request.body);
    const accountId = moneyAccount(body.accountId, true).id;
    const refusal = bankRefusal(accountId);
    if (refusal !== null) throw new HttpError(409, { error: 'bank_unavailable', message: refusal });
    checkBankPeriod(body.dateFrom, body.dateTo, ctx.today());
    const number = accountNumbers(ctx.store).get(accountId)!;
    let read: Awaited<ReturnType<BankService['statement']>>;
    try {
      read = await requireBank(deps.bank).statement(reader.id, body.dateFrom, body.dateTo, STATEMENT_LIMITS.rows, (accounts) => bankAccountOf(accounts, number));
    } catch (err) {
      if (err instanceof BankFlowError) throw bankFlowAnswer(err);
      throw err;
    }
    // The bank takes seconds to answer: the right, the part, the book and the account are looked at again before writing.
    const { user, ledger } = open(request, 'editor');
    const account = moneyAccount(accountId, true);
    if (accountNumbers(ctx.store).get(account.id) !== number) throw new DomainError('conflict', '銀行から読み込んでいる間に、この口座の口座番号が変わりました。もう一度プレビューを表示してください。');
    const done = importRows({ user, ledger, account, rows: bankStatementRows(read.transactions), label: `銀行 API ${body.dateFrom}〜${body.dateTo}`, dryRun: body.dryRun, planToken: body.planToken });
    return { ...done, bankAccount: read.account, dateFrom: body.dateFrom, dateTo: body.dateTo };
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

  app.post('/api/books/ledger/statements/exclude', { bodyLimit: BULK_BODY }, async (request): Promise<{ excluded: number }> => {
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

  app.post('/api/books/ledger/statements/restore', { bodyLimit: BULK_BODY }, async (request): Promise<{ restored: number }> => {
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
