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
  monthRangeLabel,
  monthRangeShortLabel,
  monthsBetween,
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
// - A close starts at the month after the 締めの日 (ledger.closedThrough): months close in order, and a 締めの日 set by
//   hand in 会計設定 › 期首残高と締め (any day, or none) is where the next close starts. Before any close, the first month is
//   the book's first: its earliest 期首, else its first transaction (AI の案).
// - Up to which month is the person's choice (K3, 2026-12-20; GET ?month=): any month from that first one to the last
//   month over, and the months up to it close at once. Offered first: the month before today's on the first close
//   (the book usually starts months before anyone closes it), else the first one (AI の案). The checks are the chosen
//   month's: each counts what is dated up to its last day (checks.ts), so what is left of the months before it is in
//   them too.
// - Closing is setClosedThrough to the chosen month's last day (the same 締めの日, so the same record and the same
//   refusals of writes on or before it), with a reason the server writes (the months, and the checks it could not
//   make). The server counts the checks again inside the write: closed only when the month is over and nothing is left.
// - Taking the last close back (解除) puts the 締めの日 back where that close found it (never further than now), with
//   the person's reason: months closed at once open again at once. Only the last close, so they open in reverse order.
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

  /** The months a close can take in now: the first (after the 締めの日), the ones it may go up to, the one offered. */
  const plan = (ledger: LedgerStore): { first: string; choices: string[]; offered: string } => {
    const today = ctx.today();
    const through = ledger.closedThrough();
    const start = through ? null : bookStart(ledger);
    const lastOver = nextMonth(monthOf(today), -1);
    // Before any close and without a book yet: the month that ended last.
    const first = through ? monthOf(addDays(through, 1)) : start ? monthOf(start) : lastOver;
    const over = monthsBetween(first, lastOver);
    const choices = over.length > 0 ? over : [first];
    return { first, choices, offered: through === null ? choices[choices.length - 1]! : choices[0]! };
  };

  /** The close up to a month (one of plan's choices). */
  const target = (ledger: LedgerStore, first: string, m: string): MonthCloseTarget => {
    const today = ctx.today();
    const { to } = monthRange(m);
    const checks = monthChecks(checkDeps(ledger), monthRange(m));
    const ended = today > to;
    return {
      month: m,
      label: monthLabel(m),
      shortLabel: monthShortLabel(m),
      firstMonth: first,
      rangeLabel: monthRangeLabel(first, m),
      rangeShortLabel: monthRangeShortLabel(first, m),
      months: monthsBetween(first, m).length,
      from: monthRange(first).from,
      to,
      ended,
      closableFrom: addDays(to, 1),
      first: ledger.closedThrough() === null,
      checks,
      ready: ended && blocking(checks).length === 0,
    };
  };

  /** The last closed month: the 締めの日 is a month's last day (a day in a month set by hand is none). */
  const last = (ledger: LedgerStore): MonthCloseLast | null => {
    const through = ledger.closedThrough();
    if (!through) return null;
    const m = monthOf(through);
    if (monthRange(m).to !== through) return null;
    const r = closingRevision(ledger, through);
    const back = reopenDay(ledger, through, m);
    // The first month that close took in: the one after where it found the 締めの日 (the book's first month when
    // nothing was closed), never after the month itself.
    const start = bookStart(ledger);
    const from = back !== null ? monthOf(addDays(back, 1)) : start ? monthOf(start) : m;
    const firstMonth = from < m ? from : m;
    return {
      month: m,
      label: monthLabel(m),
      shortLabel: monthShortLabel(m),
      firstMonth,
      rangeLabel: monthRangeLabel(firstMonth, m),
      rangeShortLabel: monthRangeShortLabel(firstMonth, m),
      reopensTo: back,
      closedAt: r?.at ?? null,
      closedByName: r ? ctx.nameOf(r.actorId) : null,
      reason: r?.reason ?? '',
    };
  };

  /**
   * Where a 解除 of the close to a month's end puts the 締めの日: where that close found it (none, or an earlier day);
   * never further than now (a record that does not say: the day before the month).
   */
  const reopenDay = (ledger: LedgerStore, through: string, m: string): string | null => {
    const r = closingRevision(ledger, through);
    const before = r && r.before && typeof r.before.closedThrough === 'string' ? r.before.closedThrough : null;
    return r && (before === null || before < through) ? before : addDays(monthRange(m).from, -1);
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

  /** The screen: the close up to the month asked for (one of the choices), else up to the one offered. */
  const view = (ledger: LedgerStore, user: User, asked: string | null = null): MonthCloseView => {
    const p = plan(ledger);
    const m = asked !== null && p.choices.includes(asked) ? asked : p.offered;
    return {
      today: ctx.today(),
      closedThrough: ledger.closedThrough(),
      target: target(ledger, p.first, m),
      last: last(ledger),
      closedMonths: closedMonths(ledger),
      choices: p.choices.map((x) => ({ month: x, label: monthLabel(x) })),
      defaultMonth: p.offered,
      canEdit: ctx.can(user, 'accounting.confirm'),
    };
  };

  /**
   * The reason the 締めの日 keeps for a close: the months, and the checks left to the person (手で確認: what the app
   * cannot check, and what is left to 弥生, which does not stop it). A label is the item's name (2026-12-20); the target an older one carried (「 0」, then 「なし」) is left out all the same (AI の案).
   */
  const closeReason = (t: MonthCloseTarget): string => {
    const unchecked = t.checks.filter((c) => c.state === 'unknown').map((c) => c.label.replace(/(なし| 0)(?=（|$)/, ''));
    const text = `${t.rangeLabel}の締め（やること・月の締め）${unchecked.length > 0 ? `。手で確認の項目：${unchecked.join('・')}` : ''}`;
    return text.slice(0, LEDGER_LIMITS.reason);
  };

  app.get('/api/books/ledger/month-close', async (request): Promise<MonthCloseView> => {
    const { user, ledger } = open(request, 'viewer');
    // ?month= up to which month (one of the choices; another is answered with the one offered).
    const q = deps.parse(z.strictObject({ month: month.optional() }), request.query);
    return ctx.checked(() => view(ledger, user, q.month ?? null));
  });

  app.post('/api/books/ledger/month-close', async (request): Promise<MonthCloseView> => {
    const { user, ledger } = open(request, 'editor');
    // `month`: up to which month. `expected` is the 締めの日 the person saw: a change in between (a close, or 設定) is a
    // conflict.
    const body = deps.parse(z.strictObject({ month, expected: day.nullable() }), request.body);
    ctx.checked(() =>
      ledger.run(() => {
        if (ledger.closedThrough() !== body.expected) throw new LedgerRefused('conflict');
        const p = plan(ledger);
        if (body.month < p.first) throw new DomainError('conflict', `${monthLabel(body.month)}はもう締めています。締められるのは${monthLabel(p.first)}からです。再読み込みしてください。`);
        const t = target(ledger, p.first, body.month);
        if (!t.ended) throw new DomainError('validation', `${t.label}はまだ終わっていません。${t.closableFrom} から締められます。`);
        const left = blocking(t.checks);
        if (left.length > 0) throw new DomainError('conflict', `「${left.map((c) => c.label).join('」「')}」が済んでいないため、${t.rangeLabel}は締められません。`);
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
        // Back to where the close found the 締めの日 (reopenDay): months closed at once open at once.
        setClosedThrough(ledger, l.reopensTo, `${l.rangeLabel}の締めを解除（${why}）`, { actor: user.id, now: deps.clock() });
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
