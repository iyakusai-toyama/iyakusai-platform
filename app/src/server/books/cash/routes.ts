import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { ACCOUNT_ID, accountTitle, BOOKS_LIMITS, BooksValidationError, fiscalRange, oneLine, yen } from '../../../shared/books.js';
import {
  CASH_COUNT_ID,
  CASH_ENTRY_ID,
  CASH_LIMITS,
  CASH_STATE_LABELS,
  validateCashCount,
  validateCashEntry,
  validateCashSettings,
  type CashAccountView,
  type CashBalance,
  type CashCountView,
  type CashEntryInput,
  type CashEntryState,
  type CashEntryView,
  type CashHeldRow,
  type CashPerson,
  type CashScreen,
} from '../../../shared/books-cash.js';
import { isAdvanceAccount, isHeldAccount, isSuspenseAccount, type TxInput } from '../../../shared/books-ledger.js';
import { DomainError, notFound, type User } from '../../domain/types.js';
import type { BooksRouteContext } from '../context.js';
import { bookMode, createTx, heldFlow, LedgerRefused, LedgerStore, moneyBalance, voidTx } from '../ledger/index.js';
import { requireNotSelf } from '../not-self.js';
import type { AccountRow } from '../store.js';
import { CashStore, newCashEntryId, type CashCountRow, type CashEntryRow } from './store.js';

// 現金出納帳・金庫 (担当 B, 2026-12-04), after the switch to the single-entry book (版 '2'). The routes are under
// /api/books/ledger/cash and check, in this order: the part's switch (404 while 'cash' is off), the permission (403),
// the book's version (409 ledger_inactive before the switch).
// - A movement of cash is written as a transaction of the book at once (createTx, source 'cash', source_ref = the
//   row's id), in the same SQLite transaction as its row here. The cash has left or entered the safe in front of the
//   person who watched, so the book's balance (read.ts) follows the safe from that moment and a count compares with
//   moneyBalance alone. One of the line (cash.checkYen, 100,000 yen unless set) or more is marked 確認待ち until the
//   person named as the one who watched checks it in the app (someone other than the person who put it in: not-self.ts).
//   That person may send it back instead: the transaction is withdrawn (voidTx, with the reason). The check itself
//   writes nothing in the book, so it is never refused by the book's state (a closed period, an account turned off).
// - 会計の確定 puts movements in and withdraws them (voidTx, with a reason); the person who watched needs 会計を見る.
// - A count (実査) keeps the pieces, the book's balance of that day (moneyBalance) and the reason of a difference.
// - The difference of a count is put in the book through the same movement (N5, 2026-12-20): POST entries with the
//   count's id (countId), the movement tied to the count (cash_count_entries). What is left of the difference is the
//   count's own (counted − the book's balance kept with it) less what its tied movements still in the book moved, so
//   a movement put in otherwise (even of the same day, after the count) never changes it, and a withdrawn one gives
//   its part back. Inside the write the server counts what is left again and takes only that, on that day, on that
//   account, the right way (less cash: 出金, more: 入金), only for the newest count of the account; booked already,
//   or booked by another person meanwhile, it is a conflict (409).
// - 預かっているお金 (N8, 2026-12-20): each 預り金・仮受金 added up by 相手先 (heldFlow, as the balance sheet counts 預り).

const token = z.string().regex(/^[A-Za-z0-9_-]{16,64}$/);
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const fiscalYear = z.coerce.number().int().min(BOOKS_LIMITS.fiscalYearMin).max(BOOKS_LIMITS.fiscalYearMax);
const entryParams = z.strictObject({ entryId: z.string().regex(CASH_ENTRY_ID) });
const versionBody = z.strictObject({ expectedVersion: z.number().int().min(1) });
const reasonBody = z.strictObject({ expectedVersion: z.number().int().min(1), reason: z.string().max(CASH_LIMITS.reason * 2) });

const FEATURE = 'cash';

export function registerCashRoutes(app: FastifyInstance, ctx: BooksRouteContext): void {
  const { deps } = ctx;
  const cash = new CashStore(ctx.store);

  // 現金の立ち会い確認 (申請, 2026-12-21, the chair): what waits for the asking member's own check, so a member who only
  // reads 会計 sees it on ホーム and on the switch (the count above is everyone's).
  ctx.addSummaryCount('cashWitness', (_year, member) => {
    try {
      return ctx.featureOn(FEATURE) && bookMode(ctx.store) === 'ledger' ? cash.waitingFor(member.id) : 0;
    } catch {
      return 0;
    }
  });

  ctx.addSummaryCount('cash', () => {
    // Counted for the switch of the section: 0 while the part is off or before the switch (never an error).
    try {
      return ctx.featureOn(FEATURE) && bookMode(ctx.store) === 'ledger' ? cash.waitingCount() : 0;
    } catch {
      return 0;
    }
  });

  ctx.addHistoryText((h) => {
    if (h.subject !== 'cash') return null;
    const d = h.detail ?? {};
    const amount = typeof d.amountYen === 'number' ? yen(d.amountYen) : '';
    const reason = typeof d.reason === 'string' && d.reason ? `（${d.reason}）` : '';
    switch (h.action) {
      case 'cash_entered': {
        const what = typeof d.countId === 'string' ? '実査の差を記帳しました' : '現金の出し入れを登録しました';
        return d.needsCheck === true ? `${what}（${amount}・確認待ち）` : `${what}（${amount}）`;
      }
      case 'cash_confirmed':
        return `立ち会った人として確認しました（${amount}）`;
      case 'cash_returned':
        return `立ち会った人が差し戻しました${reason}`;
      case 'cash_voided':
        return `現金の出し入れを取り消しました${reason}`;
      case 'cash_counted':
        return `実査を記録しました（数えた額 ${typeof d.countedYen === 'number' ? yen(d.countedYen) : ''}・帳簿 ${typeof d.bookYen === 'number' ? yen(d.bookYen) : ''}）`;
      case 'cash_settings': {
        const rule = d.closeRule === 'manual' ? '・締めで実査が無いときは手で確認' : d.closeRule === 'stop' ? '・締めで実査が無いときは止める' : '';
        return `現金の設定を変えました（確認が要る額 ${typeof d.checkYen === 'number' ? yen(d.checkYen) : ''} 以上${rule}）`;
      }
      default:
        return null;
    }
  });

  /** The part is on, the person may, and the books are after the switch: the book to read and write. */
  const open = (request: FastifyRequest, who: 'viewer' | 'editor'): { user: User; ledger: LedgerStore } => {
    ctx.requireFeature(FEATURE);
    const user = who === 'editor' ? ctx.editor(request) : ctx.viewer(request);
    const ledger = ctx.checked(() => {
      if (bookMode(ctx.store) !== 'ledger') throw new LedgerRefused('ledger_inactive');
      return LedgerStore.of(ctx.store);
    });
    return { user, ledger };
  };

  const invalid = (field: string | null, message: string): never => {
    throw new DomainError('validation', message, field ? { field } : undefined);
  };

  /** Who may be named as the person who watched: the members with 会計を見る (they see this section). */
  const witnesses = (): CashPerson[] =>
    deps.people
      .list()
      .filter((u) => !u.disabled && deps.discordUserIdOf(u.id) !== null && ctx.can(u, 'accounting.view'))
      .map((u) => ({ id: u.id, name: u.displayName }))
      .sort((a, b) => a.name.localeCompare(b.name, 'ja'));

  const checkWitness = (user: User, witnessId: string | null): void => {
    if (witnessId === null) return;
    if (witnessId === user.id) invalid('witnessId', '立ち会った人に自分は選べません。ほかの人を選んでください。');
    if (!witnesses().some((p) => p.id === witnessId)) invalid('witnessId', '立ち会った人には「会計を見る」の権限がある委員を選んでください。');
  };

  const reasonOf = (value: string, message: string): string => {
    const r = ctx.checked(() => oneLine(value, CASH_LIMITS.reason, '理由', 'reason'));
    if (!r) invalid('reason', message);
    return r;
  };

  const accountsById = () => new Map(ctx.store.accounts().map((a) => [a.id, a]));
  const titleOf = (accounts: Map<string, AccountRow>, id: string | null) => {
    if (!id) return '';
    const a = accounts.get(id);
    return a ? accountTitle(a) : '（不明な科目）';
  };

  const stateOf = (e: CashEntryRow): CashEntryState => {
    if (e.voided) return e.voidKind === 'returned' ? 'returned' : 'voided';
    if (e.needsCheck) return e.checkedAt ? 'confirmed' : 'pending';
    return 'recorded';
  };

  const entryView = (ledger: LedgerStore, accounts: Map<string, AccountRow>, e: CashEntryRow, viewer: User): CashEntryView => {
    const t = ledger.tx(e.txId);
    const state = stateOf(e);
    return {
      id: e.id,
      txId: e.txId,
      number: t?.number ?? '',
      kind: t && t.kind !== 'reclass' ? t.kind : 'move',
      date: t?.date ?? e.date,
      amountYen: t?.amountYen ?? 0,
      accountId: t?.accountId ?? null,
      accountTitle: titleOf(accounts, t?.accountId ?? null),
      toAccountId: t?.toAccountId ?? null,
      toAccountTitle: titleOf(accounts, t?.toAccountId ?? null),
      categoryId: t?.categoryId ?? null,
      categoryTitle: titleOf(accounts, t?.categoryId ?? null),
      counterparty: t?.counterparty ?? '',
      memo: t?.memo ?? '',
      department: t?.department ?? '',
      enteredById: e.enteredBy,
      enteredByName: ctx.nameOf(e.enteredBy),
      enteredAt: e.enteredAt,
      witnessId: e.witnessId,
      witnessName: e.witnessId ? ctx.nameOf(e.witnessId) : '',
      needsCheck: e.needsCheck,
      checkYen: e.checkYen,
      state,
      checkedAt: e.checkedAt,
      checkedByName: e.checkedBy ? ctx.nameOf(e.checkedBy) : '',
      voidReason: e.voidReason,
      voidedAt: e.voidedAt,
      voidedByName: e.voidedBy ? ctx.nameOf(e.voidedBy) : '',
      version: e.version,
      canConfirm: state === 'pending' && e.witnessId === viewer.id && e.enteredBy !== viewer.id,
      canVoid: (state === 'pending' || state === 'confirmed' || state === 'recorded') && ctx.can(viewer, 'accounting.confirm'),
    };
  };

  /** The movements booked from a count, still in the book, with what they moved on its account (+ in, − out). */
  const bookedOf = (ledger: LedgerStore, accounts: Map<string, AccountRow>, c: CashCountRow) =>
    cash.countEntries(c.id).flatMap((e) => {
      const t = ledger.tx(e.txId);
      if (!t || t.voided || (t.kind !== 'income' && t.kind !== 'expense')) return [];
      return [{ entryId: e.id, number: t.number, kind: t.kind, amountYen: t.amountYen, categoryTitle: titleOf(accounts, t.categoryId), flow: t.kind === 'income' ? t.amountYen : -t.amountYen }];
    });

  /** What is left of a count's difference to book: its own difference less what its booked movements moved. */
  const unbookedOf = (booked: { flow: number }[], c: CashCountRow) => c.countedYen - c.bookYen - booked.reduce((n, b) => n + b.flow, 0);

  const countView = (ledger: LedgerStore, accounts: Map<string, AccountRow>, c: CashCountRow, latest: Set<string> = cash.latestCountIds()): CashCountView => {
    const booked = bookedOf(ledger, accounts, c);
    return {
      id: c.id,
      accountId: c.accountId,
      accountTitle: titleOf(accounts, c.accountId),
      countedOn: c.countedOn,
      countedYen: c.countedYen,
      denominations: c.denominations,
      bookYen: c.bookYen,
      differenceYen: c.countedYen - c.bookYen,
      unbookedYen: unbookedOf(booked, c),
      booked: booked.map(({ flow: _flow, ...b }) => b),
      latest: latest.has(c.id),
      reason: c.reason,
      countedByName: ctx.nameOf(c.countedBy),
      witnessId: c.witnessId,
      witnessName: c.witnessId ? ctx.nameOf(c.witnessId) : '',
      createdAt: c.createdAt,
    };
  };

  /**
   * 預かっているお金: each 預り金・仮受金 account's transactions up to today added up by 相手先 (heldFlow), those not back to
   * 0. The 相手先 is matched without its spaces and with full-width letters folded (AI の案: 「合成 太郎」 and 「合成太郎」
   * are one), shown as first written.
   */
  const heldNow = (ledger: LedgerStore, accounts: Map<string, AccountRow>, today: string): CashHeldRow[] => {
    const held = new Set([...accounts.values()].filter((a) => isHeldAccount(a)).map((a) => a.id));
    if (held.size === 0) return [];
    const rows = new Map<string, CashHeldRow>();
    for (const t of ledger.liveTxs()) {
      if (t.date > today) continue;
      for (const [id, n] of heldFlow(t, held)) {
        const who = t.counterparty.trim();
        const key = `${id}\n${who.normalize('NFKC').replace(/\s+/g, '')}`;
        const row = rows.get(key) ?? { accountId: id, accountTitle: titleOf(accounts, id), counterparty: who, balanceYen: 0, lastDate: t.date };
        row.balanceYen += n;
        if (t.date > row.lastDate) row.lastDate = t.date;
        rows.set(key, row);
      }
    }
    return [...rows.values()].filter((r) => r.balanceYen !== 0).sort((a, b) => b.balanceYen - a.balanceYen || a.counterparty.localeCompare(b.counterparty, 'ja'));
  };

  const entryOr404 = (id: string): CashEntryRow => {
    const e = cash.entry(id);
    if (!e) throw notFound();
    return e;
  };

  const stale = () => new DomainError('conflict', 'ほかの人が先に変更しました。再読み込みしてください。');

  const settingsView = () => ({ checkYen: cash.checkYen(), accountIds: cash.savedAccountIds(), closeRule: cash.closeRule(), version: cash.settingsVersion() });

  // ---- the section

  app.get('/api/books/ledger/cash', async (request): Promise<CashScreen> => {
    const { user, ledger } = open(request, 'viewer');
    const q = deps.parse(z.strictObject({ fiscalYear: fiscalYear.optional() }), request.query);
    const year = q.fiscalYear ?? ctx.thisYear();
    const { from, to } = fiscalRange(year, ledger.startMonth());
    const today = ctx.today();
    const accounts = accountsById();
    const cashIds = cash.cashAccountIds();
    const cashAccounts: CashAccountView[] = cashIds.map((id) => ({ accountId: id, title: titleOf(accounts, id), active: accounts.get(id)?.active === 1, balanceYen: moneyBalance(ledger, id, today) }));
    const all = ctx.store.accounts();
    return {
      fiscalYear: year,
      today,
      me: { id: user.id, canEdit: ctx.can(user, 'accounting.confirm') },
      settings: settingsView(),
      cashAccounts,
      moneyAccounts: all.filter((a) => a.money === 1 && a.active === 1).map((a) => ({ accountId: a.id, title: accountTitle(a) })),
      categories: all
        .filter((a) => a.money !== 1 && a.active === 1 && (a.kind === 'income' || a.kind === 'expense' || isSuspenseAccount(a)))
        .map((a) => ({
          id: a.id,
          title: accountTitle(a),
          kind: isSuspenseAccount(a) ? ('held' as const) : (a.kind as 'income' | 'expense'),
          suspense: isHeldAccount(a) ? ('held' as const) : isAdvanceAccount(a) ? ('advance' as const) : null,
        })),
      held: heldNow(ledger, accounts, today),
      witnesses: witnesses(),
      pending: cash.waiting().map((e) => entryView(ledger, accounts, e, user)),
      entries: cash.entriesBetween(from, to).map((e) => entryView(ledger, accounts, e, user)),
      counts: (() => {
        const latest = cash.latestCountIds();
        return cash.countsBetween(from, to).map((c) => countView(ledger, accounts, c, latest));
      })(),
      closedThrough: ledger.closedThrough(),
    };
  });

  // ---- a movement of cash

  app.post('/api/books/ledger/cash/entries', async (request, reply) => {
    const { user, ledger } = open(request, 'editor');
    // countId: the movement puts a count's difference in the book (実査の差を記帳する, N5).
    const body = deps.parse(z.strictObject({ clientToken: token, entry: z.unknown(), countId: z.string().regex(CASH_COUNT_ID).optional() }), request.body);
    const again = cash.entryByToken(body.clientToken);
    if (again) return { entry: entryView(ledger, accountsById(), again, user) };
    const input = ctx.checked(() => validateCashEntry(body.entry));
    if (input.date > ctx.today()) invalid('date', '日付に、まだ来ていない日は選べません。');
    const cashIds = cash.cashAccountIds();
    if (input.kind === 'move') {
      if (!cashIds.includes(input.accountId) && !cashIds.includes(input.toAccountId!)) invalid('toAccountId', '移す元か先の、どちらかに現金の口座を選んでください。');
    } else if (!cashIds.includes(input.accountId)) {
      invalid('accountId', '現金の口座を選んでください（現金の口座は「設定」で選べます）。');
    }
    const count = body.countId === undefined ? null : cash.count(body.countId);
    if (body.countId !== undefined && !count) throw notFound();
    if (count) {
      if (input.kind === 'move') invalid('kind', '実査の差は、入金か出金で記帳します。');
      if (input.accountId !== count.accountId) invalid('accountId', '実査の差は、数えた口座で記帳します。');
      if (input.date !== count.countedOn) invalid('date', `実査の差は、数えた日（${count.countedOn}）の日付で記帳します。`);
    }
    checkWitness(user, input.witnessId);
    const checkYen = cash.checkYen();
    const needsCheck = input.amountYen >= checkYen;
    if (needsCheck && input.witnessId === null) invalid('witnessId', `${yen(checkYen)}以上の出し入れは、立ち会った人を選んでください。`);
    const now = deps.clock();
    const row = ctx.checked(() =>
      ctx.store.tx(() => {
        const twice = cash.entryByToken(body.clientToken);
        if (twice) return twice;
        if (count) settlesCount(ledger, count, input);
        const id = newCashEntryId();
        const tx: TxInput = {
          kind: input.kind,
          date: input.date,
          accrualDate: input.date,
          amountYen: input.amountYen,
          accountId: input.accountId,
          toAccountId: input.kind === 'move' ? input.toAccountId : null,
          categoryId: input.kind === 'move' ? null : input.categoryId,
          toCategoryId: null,
          counterparty: input.counterparty,
          memo: input.memo,
          department: input.department,
          source: 'cash',
          sourceRef: id,
        };
        const made = createTx(ledger, tx, { by: 'cash', actor: user.id, now });
        const e = cash.insertEntry({ id, clientToken: body.clientToken, txId: made.id, date: made.date, enteredBy: user.id, enteredAt: now, witnessId: input.witnessId, needsCheck, checkYen });
        if (count) cash.linkCountEntry(count.id, id);
        ctx.store.addHistory('cash', id, user.id, now, 'cash_entered', { amountYen: input.amountYen, needsCheck, ...(count ? { countId: count.id } : {}) });
        return e;
      }),
    );
    ctx.changed();
    return reply.code(201).send({ entry: entryView(ledger, accountsById(), row, user) });
  });

  /**
   * Inside the write: something is left of the count's difference (its own, less what the movements booked from it
   * moved: never the book of the day now, which also holds what was put in after the count), the count is the
   * account's newest, and the movement takes exactly what is left, the right way. Else a conflict: another person
   * booked it first, or the screen is older than the book.
   */
  function settlesCount(ledger: LedgerStore, count: CashCountRow, input: CashEntryInput): void {
    if (cash.latestCount(count.accountId)?.id !== count.id) throw new DomainError('conflict', 'この口座には、あとから数えた実査があります。新しい実査の差を記帳してください（再読み込みしてください）。');
    const left = unbookedOf(bookedOf(ledger, accountsById(), count), count);
    if (left === 0) throw new DomainError('conflict', 'この実査の差は、もう帳簿に記帳しています。再読み込みしてください。');
    const kind = left < 0 ? 'expense' : 'income';
    if (input.kind !== kind || input.amountYen !== Math.abs(left)) {
      throw new DomainError('conflict', `この実査のまだ記帳していない差は「現金が帳簿より ${yen(Math.abs(left))} ${left < 0 ? '少ない' : '多い'}」です。再読み込みしてください。`);
    }
  }

  /** The person who watched checks a movement of the line or more (本人以外の確認). Nothing is written in the book. */
  app.post('/api/books/ledger/cash/entries/:entryId/confirm', async (request) => {
    const { user, ledger } = open(request, 'viewer');
    const { entryId } = deps.parse(entryParams, request.params);
    const body = deps.parse(versionBody, request.body);
    const e = entryOr404(entryId);
    requireNotSelf(user.id, e.enteredBy, '自分で登録した出し入れは、自分で確認できません。立ち会った人が確認します。');
    if (e.witnessId !== user.id) throw new DomainError('forbidden', '確認できるのは、立ち会った人として選ばれた人だけです。');
    const now = deps.clock();
    ctx.store.tx(() => {
      const current = cash.entry(entryId)!;
      if (current.version !== body.expectedVersion) throw stale();
      const state = stateOf(current);
      if (state !== 'pending') throw new DomainError('conflict', `この出し入れは「${CASH_STATE_LABELS[state]}」です。再読み込みしてください。`);
      cash.markChecked(entryId, user.id, now);
      ctx.store.addHistory('cash', entryId, user.id, now, 'cash_confirmed', { amountYen: ledger.tx(current.txId)?.amountYen ?? 0 });
    });
    return { entry: entryView(ledger, accountsById(), cash.entry(entryId)!, user) };
  });

  /** The person who watched sends a movement back: its transaction is withdrawn, with the reason. */
  app.post('/api/books/ledger/cash/entries/:entryId/return', async (request) => {
    const { user, ledger } = open(request, 'viewer');
    const { entryId } = deps.parse(entryParams, request.params);
    const body = deps.parse(reasonBody, request.body);
    const e = entryOr404(entryId);
    requireNotSelf(user.id, e.enteredBy, '自分で登録した出し入れは、自分で差し戻せません。取り消すときは「取り消す」を使います。');
    if (e.witnessId !== user.id) throw new DomainError('forbidden', '差し戻せるのは、立ち会った人として選ばれた人だけです。');
    const reason = reasonOf(body.reason, '差し戻す理由を書いてください（例：金額が違う）。');
    withdraw(ledger, user, entryId, body.expectedVersion, 'returned', reason, ['pending']);
    return { entry: entryView(ledger, accountsById(), cash.entry(entryId)!, user) };
  });

  /** 会計の確定 withdraws a movement (its transaction stays in the book, marked 取り消し, with the reason). */
  app.post('/api/books/ledger/cash/entries/:entryId/void', async (request) => {
    const { user, ledger } = open(request, 'editor');
    const { entryId } = deps.parse(entryParams, request.params);
    const body = deps.parse(reasonBody, request.body);
    entryOr404(entryId);
    const reason = reasonOf(body.reason, '取り消す理由を書いてください（例：金額の打ち間違い）。');
    withdraw(ledger, user, entryId, body.expectedVersion, 'voided', reason, ['pending', 'confirmed', 'recorded']);
    return { entry: entryView(ledger, accountsById(), cash.entry(entryId)!, user) };
  });

  function withdraw(ledger: LedgerStore, user: User, entryId: string, expectedVersion: number, kind: 'returned' | 'voided', reason: string, from: CashEntryState[]): void {
    const now = deps.clock();
    ctx.checked(() =>
      ctx.store.tx(() => {
        const current = cash.entry(entryId)!;
        if (current.version !== expectedVersion) throw stale();
        const state = stateOf(current);
        if (!from.includes(state)) throw new DomainError('conflict', `この出し入れは「${CASH_STATE_LABELS[state]}」です。再読み込みしてください。`);
        const t = ledger.tx(current.txId);
        if (!t) throw notFound();
        if (!t.voided) voidTx(ledger, t.id, t.version, reason, { by: 'cash', actor: user.id, now });
        cash.markVoided(entryId, kind, reason, user.id, now);
        ctx.store.addHistory('cash', entryId, user.id, now, kind === 'returned' ? 'cash_returned' : 'cash_voided', { amountYen: t.amountYen, reason });
      }),
    );
    ctx.changed();
  }

  // ---- counting the safe (実査)

  app.get('/api/books/ledger/cash/balance', async (request): Promise<CashBalance> => {
    const { ledger } = open(request, 'viewer');
    const q = deps.parse(z.strictObject({ accountId: z.string().regex(ACCOUNT_ID), date: day }), request.query);
    return ctx.checked(() => {
      if (!cash.cashAccountIds().includes(q.accountId)) throw new BooksValidationError('accountId', '現金の口座を選んでください。');
      const bookYen = moneyBalance(ledger, q.accountId, q.date);
      const pendingCount = cash.waiting().filter((e) => {
        const t = ledger.tx(e.txId);
        return t !== null && t.date <= q.date && (t.accountId === q.accountId || t.toAccountId === q.accountId);
      }).length;
      return { accountId: q.accountId, date: q.date, bookYen, pendingCount };
    });
  });

  app.post('/api/books/ledger/cash/counts', async (request, reply) => {
    const { user, ledger } = open(request, 'editor');
    const body = deps.parse(z.strictObject({ clientToken: token, count: z.unknown() }), request.body);
    const again = cash.countByToken(body.clientToken);
    if (again) return { count: countView(ledger, accountsById(), again) };
    const input = ctx.checked(() => validateCashCount(body.count));
    if (input.countedOn > ctx.today()) invalid('countedOn', '数えた日に、まだ来ていない日は選べません。');
    if (!cash.cashAccountIds().includes(input.accountId)) invalid('accountId', '数えた口座には現金の口座を選んでください。');
    checkWitness(user, input.witnessId);
    const now = deps.clock();
    const row = ctx.checked(() =>
      ctx.store.tx(() => {
        const twice = cash.countByToken(body.clientToken);
        if (twice) return twice;
        // The book's balance of that day as it is now: the same figure as the 出納帳 and 残高と予算 (ledger/read.ts).
        const bookYen = moneyBalance(ledger, input.accountId, input.countedOn);
        const difference = input.countedYen - bookYen;
        if (difference !== 0 && !input.reason) {
          throw new BooksValidationError('reason', `数えた額が帳簿の残高（${yen(bookYen)}）と ${yen(Math.abs(difference))} 違います。差の理由を書いてください。`);
        }
        const c = cash.addCount(input, bookYen, body.clientToken, user.id, now);
        ctx.store.addHistory('cash', c.id, user.id, now, 'cash_counted', { countedYen: c.countedYen, bookYen });
        return c;
      }),
    );
    ctx.changed();
    return reply.code(201).send({ count: countView(ledger, accountsById(), row) });
  });

  // ---- settings: the line of the second person's check, the cash accounts, and 月の締め without a count (K3)

  app.put('/api/books/ledger/cash/settings', async (request) => {
    const { user } = open(request, 'editor');
    const body = deps.parse(z.strictObject({ expectedVersion: z.number().int().min(1), settings: z.unknown() }), request.body);
    const input = ctx.checked(() => validateCashSettings(body.settings));
    const money = new Set(ctx.store.accounts().filter((a) => a.money === 1).map((a) => a.id));
    if (input.accountIds.some((id) => !money.has(id))) invalid('accountIds', '現金の口座には、口座（現金・預金）の科目を選んでください。');
    const now = deps.clock();
    ctx.store.tx(() => {
      if (cash.settingsVersion() !== body.expectedVersion) throw stale();
      cash.saveSettings(input.checkYen, input.accountIds, input.closeRule);
      ctx.store.addHistory('cash', 'settings', user.id, now, 'cash_settings', { checkYen: input.checkYen, accounts: input.accountIds.length, closeRule: cash.closeRule() });
    });
    return { settings: settingsView() };
  });
}
