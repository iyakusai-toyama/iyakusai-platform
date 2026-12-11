import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { oneLine } from '../../../shared/books.js';
import { LEDGER_LIMITS } from '../../../shared/books-ledger.js';
import {
  MONTH,
  MONTH_CLOSE_FEATURE,
  monthLabel,
  monthOf,
  monthRange,
  monthShortLabel,
  nextMonth,
  type MonthCloseLast,
  type MonthCloseSheet,
  type MonthCloseTarget,
  type MonthCloseView,
} from '../../../shared/books-month-close.js';
import { DomainError, type User } from '../../domain/types.js';
import type { BooksRouteContext } from '../context.js';
import { addDays, bookMode, LedgerRefused, LedgerStore, setClosedThrough } from '../ledger/index.js';
import { blocking, monthChecks, type CloseCheckDeps } from './checks.js';
import { closingRevision, monthSheet } from './sheet.js';

// 月の締め (第 3 弾 R8, 担当 D, 2026-12-12; 見直し_v1.md §5.3 (e)): /api/books/ledger/month-close. The checks, in this
// order: the part's switch (404 while 'month-close' is off), the permission (403: 会計を見る reads, 会計の確定 closes and
// takes a close back), the book's version (409 before the switch to the single-entry book).
// - The month to close is always the one after the 締めの日 (ledger.closedThrough): months close in order, and a
//   締めの日 set by hand in 設定 › 期首と締め (any day, or none) is where the next close starts. Before any close, the
//   first month is the book's first: its earliest 期首, else its first transaction (AI の案).
// - Closing is setClosedThrough to the month's last day (the same 締めの日, so the same record and the same refusals of
//   writes on or before it), with a reason the server writes (the month, and the checks it could not make). The server
//   counts the checks again inside the write: a month is closed only when it is over and nothing is left (checks.ts).
// - Taking the last close back (解除) puts the 締めの日 back where that close found it (never further than now), with
//   the person's reason. Only the last closed month, so months open again in the reverse order.
// - A closed month's sheet for the 役員会 (sheet.ts) is counted when asked for.

const FEATURE = MONTH_CLOSE_FEATURE;
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const month = z.string().regex(MONTH);
/** The person's reason of a 解除, inside the 締めの日's reason (LEDGER_LIMITS.reason with the month's words). */
const REOPEN_REASON = 150;
/** The closed months whose sheet the screen offers. */
const SHEET_MONTHS = 12;

export function registerMonthCloseRoutes(app: FastifyInstance, ctx: BooksRouteContext): void {
  const { deps } = ctx;

  /** The part is on, the person may, and the books are after the switch: the book. */
  const open = (request: FastifyRequest, who: 'viewer' | 'editor'): { user: User; ledger: LedgerStore } => {
    ctx.requireFeature(FEATURE);
    const user = who === 'editor' ? ctx.editor(request) : ctx.viewer(request);
    const ledger = ctx.checked(() => {
      if (bookMode(ctx.store) !== 'ledger') throw new LedgerRefused('ledger_inactive');
      return LedgerStore.of(ctx.store);
    });
    return { user, ledger };
  };

  const checkDeps = (ledger: LedgerStore): CloseCheckDeps => ({
    store: ctx.store,
    ledger,
    today: ctx.today(),
    featureOn: (key) => ctx.featureOn(key),
    own: (key) => ctx.closeCheck(key),
  });

  /** The book's first day: its earliest 期首, else its first live transaction. */
  const bookStart = (ledger: LedgerStore): string | null => {
    const openings = ledger.openings().map((o) => o.onDate).sort();
    return openings[0] ?? ledger.liveTxs()[0]?.date ?? null;
  };

  const target = (ledger: LedgerStore): MonthCloseTarget => {
    const today = ctx.today();
    const through = ledger.closedThrough();
    const start = through ? null : bookStart(ledger);
    // Before any close and without a book yet: the month that ended last.
    const m = through ? monthOf(addDays(through, 1)) : start ? monthOf(start) : nextMonth(monthOf(today), -1);
    const { from, to } = monthRange(m);
    const checks = monthChecks(checkDeps(ledger), { from, to });
    const ended = today > to;
    return { month: m, label: monthLabel(m), shortLabel: monthShortLabel(m), from, to, ended, closableFrom: addDays(to, 1), first: through === null, checks, ready: ended && blocking(checks).length === 0 };
  };

  /** The last closed month: the 締めの日 is a month's last day (a day in a month set by hand is none). */
  const last = (ledger: LedgerStore): MonthCloseLast | null => {
    const through = ledger.closedThrough();
    if (!through) return null;
    const m = monthOf(through);
    if (monthRange(m).to !== through) return null;
    const r = closingRevision(ledger, through);
    return { month: m, label: monthLabel(m), shortLabel: monthShortLabel(m), closedAt: r?.at ?? null, closedByName: r ? ctx.nameOf(r.actorId) : null, reason: r?.reason ?? '' };
  };

  /** The closed months whose sheet can be opened: up to a year back from the last whole month closed, not before the book. */
  const closedMonths = (ledger: LedgerStore): { month: string; label: string }[] => {
    const through = ledger.closedThrough();
    if (!through) return [];
    const m = monthOf(through);
    const lastWhole = monthRange(m).to === through ? m : nextMonth(m, -1);
    const start = bookStart(ledger);
    const out: { month: string; label: string }[] = [];
    for (let i = 0; i < SHEET_MONTHS; i += 1) {
      const x = nextMonth(lastWhole, -i);
      if (start && monthRange(x).to < start) break;
      out.push({ month: x, label: monthLabel(x) });
    }
    return out;
  };

  const view = (ledger: LedgerStore, user: User): MonthCloseView => ({
    today: ctx.today(),
    closedThrough: ledger.closedThrough(),
    target: target(ledger),
    last: last(ledger),
    closedMonths: closedMonths(ledger),
    canEdit: ctx.can(user, 'accounting.confirm'),
  });

  /**
   * The reason the 締めの日 keeps for a close: the month, and the checks left to the person (手で確認: what the app
   * cannot check, and what is left to 弥生, which does not stop it). A label's target (「 0」) is left out (AI の案).
   */
  const closeReason = (t: MonthCloseTarget): string => {
    const unchecked = t.checks.filter((c) => c.state === 'unknown').map((c) => c.label.replace(/ 0(?=（|$)/, ''));
    const text = `${t.label}の締め（やること・月の締め）${unchecked.length > 0 ? `。手で確認の項目：${unchecked.join('・')}` : ''}`;
    return text.slice(0, LEDGER_LIMITS.reason);
  };

  app.get('/api/books/ledger/month-close', async (request): Promise<MonthCloseView> => {
    const { user, ledger } = open(request, 'viewer');
    return ctx.checked(() => view(ledger, user));
  });

  app.post('/api/books/ledger/month-close', async (request): Promise<MonthCloseView> => {
    const { user, ledger } = open(request, 'editor');
    // `expected` is the 締めの日 the person saw: a change in between (a close, or 設定) is a conflict.
    const body = deps.parse(z.strictObject({ month, expected: day.nullable() }), request.body);
    ctx.checked(() =>
      ledger.run(() => {
        if (ledger.closedThrough() !== body.expected) throw new LedgerRefused('conflict');
        const t = target(ledger);
        if (t.month !== body.month) throw new DomainError('conflict', `締められるのは${t.label}です（前の月から順に締めます）。再読み込みしてください。`);
        if (!t.ended) throw new DomainError('validation', `${t.label}はまだ終わっていません。${t.closableFrom} から締められます。`);
        const left = blocking(t.checks);
        if (left.length > 0) throw new DomainError('conflict', `「${left.map((c) => c.label).join('」「')}」が済んでいないため、${t.label}は締められません。`);
        setClosedThrough(ledger, t.to, closeReason(t), { actor: user.id, now: deps.clock() });
      }),
    );
    ctx.changed();
    return ctx.checked(() => view(ledger, user));
  });

  app.post('/api/books/ledger/month-close/reopen', async (request): Promise<MonthCloseView> => {
    const { user, ledger } = open(request, 'editor');
    const body = deps.parse(z.strictObject({ month, expected: day.nullable(), reason: z.string().max(REOPEN_REASON * 2) }), request.body);
    const why = ctx.checked(() => oneLine(body.reason, REOPEN_REASON, '理由', 'reason'));
    if (!why) throw new DomainError('validation', '解除する理由を書いてください（締めの日の変更の記録に残ります）。', { field: 'reason' });
    ctx.checked(() =>
      ledger.run(() => {
        const through = ledger.closedThrough();
        if (through !== body.expected) throw new LedgerRefused('conflict');
        const l = last(ledger);
        if (!through || !l || l.month !== body.month) throw new DomainError('conflict', '解除できるのは、最後に締めた月だけです。再読み込みしてください。');
        // Back to where the close found the 締めの日 (none, or an earlier day); never further than now (a record that
        // does not say: the day before the month).
        const r = closingRevision(ledger, through);
        const before = r && r.before && typeof r.before.closedThrough === 'string' ? r.before.closedThrough : null;
        const back = r && (before === null || before < through) ? before : addDays(monthRange(l.month).from, -1);
        setClosedThrough(ledger, back, `${l.label}の締めを解除（${why}）`, { actor: user.id, now: deps.clock() });
      }),
    );
    ctx.changed();
    return ctx.checked(() => view(ledger, user));
  });

  app.get('/api/books/ledger/month-close/sheet', async (request): Promise<MonthCloseSheet> => {
    const { ledger } = open(request, 'viewer');
    const q = deps.parse(z.strictObject({ month }), request.query);
    const through = ledger.closedThrough();
    if (!through || monthRange(q.month).to > through) throw new DomainError('conflict', `${monthLabel(q.month)}はまだ締めていません。締めた月の報告だけを出します。`);
    return ctx.checked(() => monthSheet({ store: ctx.store, ledger, today: ctx.today(), now: deps.clock(), featureOn: (key) => ctx.featureOn(key), nameOf: (id) => ctx.nameOf(id) }, q.month, through));
  });
}
