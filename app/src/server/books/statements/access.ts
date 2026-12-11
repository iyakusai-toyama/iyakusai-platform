import type { FastifyRequest } from 'fastify';
import type { User } from '../../domain/types.js';
import type { BooksRouteContext } from '../context.js';
import { bookMode, LedgerRefused, LedgerStore } from '../ledger/index.js';

// Who may use 口座：明細から記帳 and on which book: the part's switch (404 while 'statements' is off), the permission
// (403: 会計を見る reads, 会計の確定 writes), the book's version (409 before the switch), in that order.

export const STATEMENTS_FEATURE = 'statements';

export function openStatements(ctx: BooksRouteContext, request: FastifyRequest, who: 'viewer' | 'editor'): { user: User; ledger: LedgerStore } {
  ctx.requireFeature(STATEMENTS_FEATURE);
  const user = who === 'editor' ? ctx.editor(request) : ctx.viewer(request);
  const ledger = ctx.checked(() => {
    if (bookMode(ctx.store) !== 'ledger') throw new LedgerRefused('ledger_inactive');
    return LedgerStore.of(ctx.store);
  });
  return { user, ledger };
}
