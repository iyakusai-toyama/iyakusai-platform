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
import { leftOver, monthChecks, type CloseCheckDeps } from './checks.js';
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
//   refusals of writes on or before it), with a reason the server writes: the months, what was left (残りあり) and the
//   checks it could not make. The server counts the checks again inside the write. The month must be over; what is left
//   does not stop it (2026-12-31: a month that could not be closed for one receipt stayed open for good).
// - Taking the last close back (解除) puts the 締めの日 back where that close found it (never further than now), with
//   the person's reason if any: months closed at once open again at once. Only the last close, so they open in reverse
//   order.
// - A month's sheet for the 役員会 (sheet.ts) is counted when asked for, before its close too.

const FEATURE = MONTH_CLOSE_FEATURE;
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const month = z.string().regex(MONTH);
/** The person's reason of a 解除: the 締めの日's reason keeps it after the month's words. */
const REOPEN_REASON = LEDGER_LIMITS.reason - 100;
/** What was left of one item in a close's record that would be too long: the seven items then fit in it. */
const LEFT_SHORT = 200;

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
      ready: ended,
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

  const isClosed = (m: string, through: string | null) => through !== null && monthRange(m).to <= through;

  /** The months whose sheet can be opened, newest first: today's (or the last one closed) back to the book's first. */
  const sheetMonths = (ledger: LedgerStore): MonthCloseView['sheetMonths'] => {
    const through = ledger.closedThrough();
    const start = bookStart(ledger);
    const now = monthOf(ctx.today());
    const last = through && monthOf(through) > now ? monthOf(through) : now;
    if (!start) return [];
    return monthsBetween(monthOf(start), last)
      .reverse()
      .map((m) => ({ month: m, label: monthLabel(m), closed: isClosed(m, through) }));
  };

  /** The screen: the close up to the month asked for (one of the choices), else up to the one offered. */
  const view = (ledger: LedgerStore, user: User, asked: string | null = null): MonthCloseView => {
    const p = plan(ledger);
    const m = asked !== null && p.choices.includes(asked) ? asked : p.offered;
    const reports = sheetMonths(ledger);
    return {
      today: ctx.today(),
      closedThrough: ledger.closedThrough(),
      target: target(ledger, p.first, m),
      last: last(ledger),
      closedMonths: reports.filter(({ closed }) => closed).map(({ month, label }) => ({ month, label })),
      sheetMonths: reports,
      choices: p.choices.map((x) => ({ month: x, label: monthLabel(x) })),
      defaultMonth: p.offered,
      canEdit: ctx.can(user, 'accounting.confirm'),
    };
  };

  /**
   * The reason the 締めの日 keeps for a close: the months, what was left (残りあり), and the checks for a person (手で確認).
   * What was left is named account by account; with so many accounts that the record would not hold it, each item says
   * where it was cut, so that a close is never refused for the length of its own record.
   */
  const closeReason = (t: MonthCloseTarget): string => {
    const full = closeWords(t, (left) => left);
    return full.length <= LEDGER_LIMITS.reason ? full : closeWords(t, (left) => (left.length > LEFT_SHORT ? `${left.slice(0, LEFT_SHORT)}…（以下は省略）` : left));
  };
  const closeWords = (t: MonthCloseTarget, words: (left: string) => string): string => {
    const left = leftOver(t.checks).map((c) => `${c.label}${c.left ? ` ${words(c.left)}` : ''}`);
    const unchecked = t.checks.filter((c) => c.state === 'unknown').map((c) => c.label);
    return [
      `${t.rangeLabel}の締め（やること・月の締め）`,
      ...(left.length > 0 ? [`残ったまま締めた項目：${left.join('、')}`] : []),
      ...(unchecked.length > 0 ? [`手で確認の項目：${unchecked.join('・')}`] : []),
    ].join('。');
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
        setClosedThrough(ledger, t.to, closeReason(t), { actor: user.id, now: deps.clock() });
      }),
    );
    ctx.changed();
    return ctx.checked(() => view(ledger, user));
  });

  app.post('/api/books/ledger/month-close/reopen', async (request): Promise<MonthCloseView> => {
    const { user, ledger } = open(request, 'editor');
    const body = deps.parse(z.strictObject({ month, expected: day.nullable(), reason: z.string().max(LEDGER_LIMITS.reason * 2).optional() }), request.body);
    const why = ctx.checked(() => oneLine(body.reason, REOPEN_REASON, '理由', 'reason'));
    ctx.checked(() =>
      ledger.run(() => {
        const through = ledger.closedThrough();
        if (through !== body.expected) throw new LedgerRefused('conflict');
        const l = last(ledger);
        if (!through || !l || l.month !== body.month) throw new DomainError('conflict', '解除できるのは、最後に締めた月だけです。再読み込みしてください。');
        // Back to where the close found the 締めの日 (reopenDay): months closed at once open at once.
        setClosedThrough(ledger, l.reopensTo, `${l.rangeLabel}の締めを解除${why ? `（${why}）` : ''}`, { actor: user.id, now: deps.clock() });
      }),
    );
    ctx.changed();
    return ctx.checked(() => view(ledger, user));
  });

  app.get('/api/books/ledger/month-close/sheet', async (request): Promise<MonthCloseSheet> => {
    const { ledger } = open(request, 'viewer');
    const q = deps.parse(z.strictObject({ month }), request.query);
    return ctx.checked(() => monthSheet({ store: ctx.store, ledger, today: ctx.today(), now: deps.clock(), featureOn: (key) => ctx.featureOn(key), nameOf: (id) => ctx.nameOf(id) }, q.month));
  });
}
