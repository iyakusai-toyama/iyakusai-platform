import type { FastifyInstance } from 'fastify';
import type { HomeBooks, HomeBooksSection } from '../../shared/books-home.js';
import { BACKUP_IMPORT_SECTION } from '../../shared/books-backup.js';
import { claimsStore } from './claims/store.js';
import type { BooksRouteContext } from './context.js';
import { bookMode } from './ledger/mode.js';

// 会計 on the app's home (2026-12-26). The counts are the ones on 会計's own switches (ctx.addSummaryCount), so the home and
// 会計 never disagree. Left out: 弥生会計連携 (it grows until the next export, nothing is late) and 設定 (a file still to be
// chosen has its own line on the home: master/routes.ts).

/** Which screen of 会計 shows a count, and the key the part counts it under. */
const LEDGER_WORK: readonly [HomeBooksSection, string][] = [
  ['statements', 'statements'],
  ['filebox', 'filebox'],
  ['deposits', 'deposits'],
  ['cash', 'cash'],
  ['backup-import', BACKUP_IMPORT_SECTION],
];

export function registerBooksHomeRoutes(app: FastifyInstance, ctx: BooksRouteContext): void {
  const claims = claimsStore(ctx.store);

  // Not under /api/books: the home is open without the confirmation of the 会計 tab, and the answer is counts only.
  app.get('/api/home/books', async (request): Promise<HomeBooks> => {
    const user = ctx.member(request);
    const ledger = bookMode(ctx.store) === 'ledger';
    const views = ctx.can(user, 'accounting.view');
    const works = ledger ? ctx.can(user, 'accounting.confirm') : views;
    const count = (key: string) => ctx.summaryCount(key)?.(ctx.thisYear(), user) ?? 0;
    const waiting: HomeBooks['waiting'] = [];
    if (works) {
      waiting.push({ section: ledger ? 'claims-review' : 'claims', n: claims.waitingCount() + count('claimsSpot') });
      if (ledger) for (const [section, key] of LEDGER_WORK) waiting.push({ section, n: count(key) });
      else waiting.push({ section: 'filebox', n: count('filebox') });
    } else if (views) {
      waiting.push({ section: 'cash-witness', n: count('cashWitness') });
    }
    return { works, waiting: waiting.filter((w) => w.n > 0), claims: claims.openCountsOf(user.id) };
  });
}
