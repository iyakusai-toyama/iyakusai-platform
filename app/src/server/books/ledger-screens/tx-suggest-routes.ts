import type { FastifyInstance } from 'fastify';
import { fiscalRange } from '../../../shared/books.js';
import { counterpartyKey, TX_SUGGESTIONS_MAX, type TxSuggestion, type TxSuggestionsResponse } from '../../../shared/books-tx-suggest.js';
import type { BooksRouteContext } from '../context.js';
import { bookMode, LedgerRefused, LedgerStore, txList } from '../ledger/index.js';

// 前回の相手先 for 帳簿's 記帳する (版 '2', 2026-12-11, R5): GET /api/books/ledger/tx/suggestions. The live 収入・支出
// whose money moved from the start of last fiscal year on (txList of ledger/read.ts, by 日付), newest first, one per
// 相手先 and kind, at most TX_SUGGESTIONS_MAX. 会計を見る reads (as the list); while the book is version '1' it answers
// 409 ledger_inactive, as the other routes of the book do. An account turned off since is not offered again.

export function registerTxSuggestRoutes(app: FastifyInstance, ctx: BooksRouteContext): void {
  const { store } = ctx;

  app.get('/api/books/ledger/tx/suggestions', async (request): Promise<TxSuggestionsResponse> => {
    ctx.viewer(request);
    ctx.checked(() => {
      if (bookMode(store) !== 'ledger') throw new LedgerRefused('ledger_inactive');
    });
    const from = fiscalRange(ctx.thisYear() - 1, store.fiscalStartMonth()).from;
    const active = new Set(store.accounts().filter((a) => a.active === 1).map((a) => a.id));
    const usable = (id: string | null) => (id !== null && active.has(id) ? id : null);
    const rows = txList(LedgerStore.of(store), { from });
    const seen = new Set<string>();
    const suggestions: TxSuggestion[] = [];
    for (let i = rows.length - 1; i >= 0 && suggestions.length < TX_SUGGESTIONS_MAX; i -= 1) {
      const t = rows[i]!;
      if (t.kind !== 'income' && t.kind !== 'expense') continue;
      const key = counterpartyKey(t.counterparty);
      if (key === '' || seen.has(`${t.kind}:${key}`)) continue;
      seen.add(`${t.kind}:${key}`);
      suggestions.push({ counterparty: t.counterparty, kind: t.kind, accountId: usable(t.accountId), categoryId: usable(t.categoryId), department: t.department, date: t.date, number: t.number });
    }
    return { suggestions };
  });
}
