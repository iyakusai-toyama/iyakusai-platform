import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ACCOUNT_ID, accountTitle } from '../../../shared/books.js';
import type { StatementReconcileResponse } from '../../../shared/books-statements.js';
import { DomainError } from '../../domain/types.js';
import type { BooksRouteContext } from '../context.js';
import { openStatements } from './access.js';
import { balancesCloseCheck } from './close-check.js';
import { bookStarts, reconcileAccount } from './reconcile.js';
import { lineStatuses } from './state.js';
import { StatementsStore } from './store.js';

// 残高照合 (口座：明細から記帳 A-4a, 2026-12-12): one account's statement against its book, day by day
// (reconcile.ts), under /api/books/ledger/statements with the part's switch, permission and version (access.ts; 会計を
// 見る reads it). And 月の締め's 口座ごとに残高が一致 from it (close-check.ts, through ctx.addCloseCheck).

const query = z.strictObject({ accountId: z.string().regex(ACCOUNT_ID) });

export function registerStatementReconcileRoutes(app: FastifyInstance, ctx: BooksRouteContext): void {
  const statements = new StatementsStore(ctx.store);

  ctx.addCloseCheck('balances', (month) => balancesCloseCheck({ store: ctx.store, featureOn: (key) => ctx.featureOn(key) }, month));

  app.get('/api/books/ledger/statements/reconcile', async (request): Promise<StatementReconcileResponse> => {
    const { ledger } = openStatements(ctx, request, 'viewer');
    const q = ctx.deps.parse(query, request.query);
    const account = ctx.store.account(q.accountId);
    if (!account || account.money !== 1) throw new DomainError('validation', '口座には「口座（現金・預金）」の印がある科目を選んでください。', { field: 'accountId' });
    const titleOf = (id: string | null) => {
      const a = id ? ctx.store.account(id) : null;
      return a ? accountTitle(a) : '';
    };
    return ctx.checked(() => {
      const lines = statements.linesOf(account.id);
      const statuses = lineStatuses(ledger, statements, lines);
      return { accountId: account.id, ...reconcileAccount({ ledger, accountId: account.id, lines, statuses, start: bookStarts(ledger)(account.id) }, (t) => (t.kind === 'move' ? `${titleOf(t.accountId)} → ${titleOf(t.toAccountId)}` : titleOf(t.categoryId))) };
    });
  });
}
