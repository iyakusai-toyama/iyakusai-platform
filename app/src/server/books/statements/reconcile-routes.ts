import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ACCOUNT_ID, accountTitle } from '../../../shared/books.js';
import type { Tx } from '../../../shared/books-ledger.js';
import { STATEMENT_LINE_ID, type StatementReconcileResponse, type StatementUntiedResponse } from '../../../shared/books-statements.js';
import { DomainError, notFound } from '../../domain/types.js';
import type { BooksRouteContext } from '../context.js';
import { flowOn, txList } from '../ledger/index.js';
import { settlableTx } from '../ledger-screens/tx-routes.js';
import { openStatements } from './access.js';
import { balancesCloseCheck } from './close-check.js';
import { bookStarts, reconcileAccount } from './reconcile.js';
import { lineStatuses } from './state.js';
import { StatementsStore } from './store.js';

// 残高照合 (口座：明細から記帳 A-4a, 2026-12-12): one account's statement against its book, day by day
// (reconcile.ts), under /api/books/ledger/statements with the part's switch, permission and version (access.ts; 会計を
// 見る reads it). And 月の締め's 口座ごとに残高が一致 from it (close-check.ts, through ctx.addCloseCheck).
// untied (2026-12-28): the transactions a line can be tied to when none of its candidates is the one (UntiedPick.tsx).

const query = z.strictObject({ accountId: z.string().regex(ACCOUNT_ID) });
const untiedQuery = z.strictObject({ lineId: z.string().regex(STATEMENT_LINE_ID) });
const daysBetween = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);

export function registerStatementReconcileRoutes(app: FastifyInstance, ctx: BooksRouteContext): void {
  const statements = new StatementsStore(ctx.store);

  const titleOf = (id: string | null) => {
    const a = id ? ctx.store.account(id) : null;
    return a ? accountTitle(a) : '';
  };
  const titleOfTx = (t: Tx) => (t.kind === 'move' ? `${titleOf(t.accountId)} → ${titleOf(t.toAccountId)}` : titleOf(t.categoryId));

  ctx.addCloseCheck('balances', (month) => balancesCloseCheck({ store: ctx.store, featureOn: (key) => ctx.featureOn(key) }, month));

  app.get('/api/books/ledger/statements/reconcile', async (request): Promise<StatementReconcileResponse> => {
    const { ledger } = openStatements(ctx, request, 'viewer');
    const q = ctx.deps.parse(query, request.query);
    const account = ctx.store.account(q.accountId);
    if (!account || account.money !== 1) throw new DomainError('validation', '口座には「口座（現金・預金）」の印がある科目を選んでください。', { field: 'accountId' });
    return ctx.checked(() => {
      const lines = statements.linesOf(account.id);
      const statuses = lineStatuses(ledger, statements, lines);
      return { accountId: account.id, ...reconcileAccount({ ledger, accountId: account.id, lines, statuses, start: bookStarts(ledger)(account.id) }, titleOfTx) };
    });
  });

  app.get('/api/books/ledger/statements/untied', async (request): Promise<StatementUntiedResponse> => {
    const { ledger } = openStatements(ctx, request, 'viewer');
    const q = ctx.deps.parse(untiedQuery, request.query);
    const line = statements.line(q.lineId);
    if (!line || line.removedAt) throw notFound();
    return ctx.checked(() => {
      const txs = txList(ledger, { accountId: line.accountId })
        .filter((t) => {
          const flow = flowOn(t, line.accountId);
          return flow !== 0 && flow > 0 === (line.direction === 'in') && ledger.liveLinkOfTx(t.id) === null;
        })
        .map((t) => ({ id: t.id, number: t.number, date: t.date, days: daysBetween(line.date, t.date), amountYen: t.amountYen, title: titleOfTx(t), counterparty: t.counterparty, memo: t.memo, ahead: settlableTx(t, ctx.today()) }))
        .sort((a, b) => Number(b.amountYen === line.amountYen) - Number(a.amountYen === line.amountYen) || Math.abs(a.days) - Math.abs(b.days) || (a.number < b.number ? -1 : 1));
      return { lineId: line.id, txs };
    });
  });
}
