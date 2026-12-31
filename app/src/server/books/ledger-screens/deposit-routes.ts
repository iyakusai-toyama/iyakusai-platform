import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ACCOUNT_ID, overAtOnce, yen, type DepositsBookResponse, type DepositToBook } from '../../../shared/books.js';
import { ORG_KIND_LABELS } from '../../../shared/organizations.js';
import { LEDGER_LIMITS, validateReason, type LineRef, type Tx } from '../../../shared/books-ledger.js';
import { STATEMENT_FEE_ACCOUNT_NAME } from '../../../shared/books-statements.js';
import { DomainError } from '../../domain/types.js';
import { depositFee } from '../../payments/fee.js';
import type { PaymentsStore } from '../../payments/store.js';
import type { BooksRouteContext } from '../context.js';
import { bookMode, createTx, LedgerRefused, LedgerStore, linkLine, unlinkLine, voidTx, type LinkRow, type WriteOptions } from '../ledger/index.js';
import { depositLineRef } from '../ledger/payments-links.js';
import { bookDepositPair, depositIncomeInput, feeAccountOf, type DepositOfInvoice } from '../statements/line-writes.js';
import type { BooksStore } from '../store.js';

// 入金から記帳、切り替えのあと (版 '2', P1-6, 2026-12-04): the deposits the payments screen confirmed against an invoice
// go into the single-entry book as 収入 (source 'payments', the deposit's id), tied to the deposit's statement line in
// the same write, so the same bank line cannot be booked twice (by the statements of C either). A deposit already in
// the books some other way is tied to nothing with a note. Taking a booking back unties the line and withdraws the
// transaction together. The answers have the shape of the old screen's (DepositsPane): `journalId`/`journalNumber`
// carry the transaction's id and number (T-2026-000123).
// Not yet: invoices as 未収 (syncItems('payments')) — 要件 §9 の 11 で決めた数え方は次の PR。
// N11 (2026-12-20): a deposit confirmed with its shortfall accepted (請求 5,000円・入金 4,560円) can be booked as its 収入
// of the invoice's amount and a 支払手数料 of the difference, both tied to the deposit's line (`feeAsExpense` on an item;
// without it, one 収入 of the deposit's amount as before). Which deposits can is said once, in payments/fee.ts.

const DEPOSIT_ID = /^dp_[0-9a-f]{16}$/;
const MARK_NOTE = '別に記帳済み（弥生など）';
/** まとめて記帳: LEDGER_LIMITS.settleMax deposits with their accounts (about 140 bytes each), with room to say how many when more are sent. */
const BOOK_BODY = 512 * 1024;

/** The live transactions the books made from a deposit: its 収入, and a 支払手数料 booked with it (the id and its #…). */
export const bookedOfDeposit = (ledger: LedgerStore, depositId: string): Tx[] =>
  ledger.txs("voided=0 AND source='payments' AND (source_ref=? OR substr(source_ref,1,?)=?)", depositId, depositId.length + 1, `${depositId}#`);

/**
 * The numbers of the 支払手数料 the single-entry book has booked from the deposits of an invoice (N11): while one is
 * there, 入金確認's 「不足の承認を取り消す」 is refused (the invoice would ask for the difference the books say was a fee).
 * A 支出 of the deposit's id (or its #…) is a fee: the switch numbers a deposit's parts #1, #2… too, and its only 支出
 * part is a fee taken off as well. Empty on the double-entry book.
 */
export function heldDepositFees(books: BooksStore, payments: PaymentsStore, invoiceId: string): string[] {
  if (bookMode(books) !== 'ledger') return [];
  const ledger = LedgerStore.of(books);
  return payments.allocations(invoiceId).flatMap((a) => bookedOfDeposit(ledger, a.deposit_id).filter((t) => t.kind === 'expense').map((t) => t.number));
}

/**
 * 入金から記帳's write of one confirmed deposit, and 請求管理's 確定して帳簿に記帳する (invoice-book-routes.ts, 2026-12-20):
 * its 収入 on the deposit's day and the chosen money account, tied to `line` (the deposit's line, depositLineRef); with
 * `fee`, the 収入 of the deposit and the difference and a 支払手数料 of the difference, tied to it together (net, N11).
 * Runs inside the caller's write.
 */
export function bookConfirmedDeposit(
  ledger: LedgerStore,
  line: LineRef,
  d: DepositOfInvoice & { bookedOn: string; amountYen: number },
  moneyAccountId: string,
  accountId: string,
  fee: { categoryId: string; amountYen: number } | null,
  w: WriteOptions,
): { income: Tx; fee: Tx | null } {
  const on = { date: d.bookedOn, accountId: moneyAccountId, amountYen: d.amountYen };
  if (fee) return bookDepositPair(ledger, on, line, d, accountId, fee, w);
  return { income: createTx(ledger, depositIncomeInput(on, d, accountId, d.amountYen), { ...w, by: 'payments', line }), fee: null };
}

interface Confirmed {
  deposit_id: string;
  booked_on: string;
  description: string;
  amount_yen: number;
  number: string;
  org_id: string;
  org_name: string;
}

export interface LedgerDeposits {
  toBook: DepositToBook[];
  booked: (DepositToBook & { journalNumber: string })[];
  markedElsewhere: (DepositToBook & { note: string })[];
  takenBack: (DepositToBook & { journalNumber: string })[];
}

/** Each confirmed deposit (once) with the live links of its statement line (either import's), and the bookings whose confirmation was taken back. */
export function ledgerDeposits(books: BooksStore, payments: PaymentsStore, orgKind: (orgId: string) => { name: string | null; kind: string }, suggested: (kind: string) => string | null): LedgerDeposits {
  const ledger = LedgerStore.of(books);
  const seen = new Set<string>();
  const out: LedgerDeposits = { toBook: [], booked: [], markedElsewhere: [], takenBack: [] };
  const view = (c: Confirmed): DepositToBook => {
    const org = orgKind(c.org_id);
    return {
      depositId: c.deposit_id,
      bookedOn: c.booked_on,
      description: c.description,
      amountYen: c.amount_yen,
      invoiceNumber: c.number,
      orgName: org.name ?? c.org_name,
      orgKind: org.kind,
      orgKindLabel: ORG_KIND_LABELS[org.kind as keyof typeof ORG_KIND_LABELS] ?? org.kind,
      suggestedAccountId: suggested(org.kind),
      journalId: null,
      unconfirmedSince: false,
      feeYen: null,
    };
  };
  for (const c of payments.confirmedDeposits() as Confirmed[]) {
    if (seen.has(c.deposit_id)) continue;
    seen.add(c.deposit_id);
    const d = payments.deposit(c.deposit_id);
    if (!d) continue;
    const links = ledger.liveLinksOfKey(depositLineRef(payments, d).key);
    // The 収入 of the deposit (its own id) before a 支払手数料 tied with it (N11), whatever the order of the ties.
    const tied = links.find((l) => l.txId !== null && ledger.tx(l.txId)?.sourceRef === d.id) ?? links.find((l) => l.txId !== null);
    // Booked from a statement line of another day (口座 K4, 2026-12-20): its 収入 is tied to that line, not to this
    // deposit's own key, and is found by its source (the deposit's id) instead.
    const elsewhere = tied ? null : ledger.txBySource('payments', d.id);
    if (tied) {
      const tx = ledger.tx(tied.txId!);
      out.booked.push({ ...view(c), journalId: tied.txId, journalNumber: tx?.number ?? '' });
    } else if (elsewhere) out.booked.push({ ...view(c), journalId: elsewhere.id, journalNumber: elsewhere.number });
    else if (links.length > 0) out.markedElsewhere.push({ ...view(c), note: links[0]!.note });
    else out.toBook.push({ ...view(c), feeYen: depositFee(payments, d.id).feeYen });
  }
  // A booking whose deposit is no longer confirmed (the payments screen took it back): it needs a look.
  // A deposit's 収入 and the 支払手数料 booked with it (its id and #2, 口座 N11) are listed once: 取り消す withdraws both.
  for (const tx of ledger.txs("voided=0 AND source='payments'")) {
    const depositId = (tx.sourceRef ?? '').split('#')[0]!;
    if (seen.has(depositId)) continue;
    seen.add(depositId);
    out.takenBack.push({
      depositId,
      bookedOn: tx.date,
      description: tx.memo,
      amountYen: tx.amountYen,
      invoiceNumber: '',
      orgName: tx.counterparty,
      orgKind: '',
      orgKindLabel: '',
      suggestedAccountId: null,
      journalId: tx.id,
      unconfirmedSince: true,
      feeYen: null,
      journalNumber: tx.number,
    });
  }
  return out;
}

export function registerLedgerDepositRoutes(app: FastifyInstance, ctx: BooksRouteContext): void {
  const { store, deps } = ctx;
  const inLedger = () =>
    ctx.checked(() => {
      if (bookMode(store) !== 'ledger') throw new LedgerRefused('ledger_inactive');
    });
  const payments = (): PaymentsStore => {
    if (!deps.payments) throw new DomainError('conflict', '入金確認が使えないので、入金を記帳できません。');
    return deps.payments;
  };
  const settings = () => ({
    depositMoneyAccountId: store.setting<string | null>('depositMoneyAccountId', null),
    depositAccountByKind: store.setting<Record<string, string | null>>('depositAccountByKind', {}),
  });
  const state = () => {
    const byKind = settings().depositAccountByKind;
    return ledgerDeposits(
      store,
      payments(),
      (orgId) => {
        const org = deps.organizations?.get(orgId) ?? null;
        return { name: org?.data.name ?? null, kind: org?.data.kind ?? 'other' };
      },
      (kind) => byKind[kind] ?? null,
    );
  };
  const lineOf = (depositId: string) => {
    const p = payments();
    const d = p.deposit(depositId);
    if (!d) throw new DomainError('conflict', '入金確認にこの入金がありません。再読み込みしてください。');
    return depositLineRef(p, d);
  };
  const w = (actor: string) => ({ actor, now: deps.clock() });
  const depositBody = z.strictObject({ depositId: z.string().regex(DEPOSIT_ID) });
  // The count on the section's switch (版 '2' only): confirmed deposits not in the books yet.
  ctx.addSummaryCount('deposits', () => (bookMode(store) === 'ledger' && deps.payments ? state().toBook.length : 0));

  app.get('/api/books/ledger/deposits', async (request) => {
    ctx.viewer(request);
    inLedger();
    const s = state();
    const views = ctx.accountViews();
    return {
      paymentsAvailable: deps.payments !== null,
      ...s,
      settings: settings(),
      moneyAccounts: views.filter((a) => a.active && a.money),
      incomeAccounts: views.filter((a) => a.active && a.kind === 'income'),
      /** The 支払手数料 a difference is booked to (N11), or null: the screen then says the 収入 stays what came in. */
      feeAccountId: feeAccountOf(ctx),
    };
  });

  app.post('/api/books/ledger/deposits/book', { bodyLimit: BOOK_BODY }, async (request): Promise<DepositsBookResponse> => {
    const user = ctx.editor(request);
    inLedger();
    const body = deps.parse(
      z.strictObject({
        items: z
          .array(
            z.strictObject({
              depositId: z.string().regex(DEPOSIT_ID),
              moneyAccountId: z.string().regex(ACCOUNT_ID),
              accountId: z.string().regex(ACCOUNT_ID),
              /** N11: book the difference of an accepted shortfall as 支払手数料 (the 収入 is then the invoice's amount). */
              feeAsExpense: z.boolean().optional(),
            }),
          )
          .min(1),
      }),
      request.body,
    );
    if (body.items.length > LEDGER_LIMITS.settleMax) throw new DomainError('validation', overAtOnce('帳簿に登録できる', LEDGER_LIMITS.settleMax, body.items.length));
    const toBook = new Map(state().toBook.map((d) => [d.depositId, d]));
    const conflictOf = () => new DomainError('conflict', '記帳できない入金があります（確定されていない・もう帳簿にある）。再読み込みしてください。');
    // Everything refused for certain is refused before the books are written: a deposit not waiting, then a fee that
    // cannot be split (payments/fee.ts: the same reading the list gave, made again now).
    const asked = body.items.filter((i) => i.feeAsExpense === true);
    for (const item of body.items) if (!toBook.has(item.depositId)) throw conflictOf();
    const fees = new Map<string, number>();
    for (const item of asked) {
      const fee = depositFee(payments(), item.depositId);
      const d = toBook.get(item.depositId)!;
      if (fee.feeYen === null) throw new DomainError('validation', `${d.orgName} の入金（${yen(d.amountYen)}）：${fee.why}差額を分けずに記帳するときは、印を外してください。`, { field: 'feeAsExpense' });
      fees.set(item.depositId, fee.feeYen);
    }
    // Without an active 支払手数料 the deposits are booked as before (one 収入 each), and the answer says why.
    const feeCategory = asked.length > 0 ? feeAccountOf(ctx) : null;
    const feeNote = asked.length > 0 && !feeCategory ? `科目に「${STATEMENT_FEE_ACCOUNT_NAME}」（有効なもの）が無いので、差額は分けずに、入金の額のまま収入として記帳しました。` : null;
    const ledger = LedgerStore.of(store);
    const made = ctx.checked(() =>
      ledger.run(() => {
        const out: NonNullable<DepositsBookResponse['fees']> = [];
        for (const item of body.items) {
          const d = toBook.get(item.depositId);
          if (!d) throw conflictOf();
          const feeYen = feeCategory ? fees.get(item.depositId) : undefined;
          // The 収入 (deposit + difference) and the 支払手数料, then the two tied to the deposit's line together (net).
          const made = bookConfirmedDeposit(ledger, lineOf(d.depositId), d, item.moneyAccountId, item.accountId, feeCategory && feeYen !== undefined ? { categoryId: feeCategory, amountYen: feeYen } : null, w(user.id));
          if (made.fee) out.push({ depositId: d.depositId, number: made.fee.number, amountYen: made.fee.amountYen });
        }
        return out;
      }),
    );
    ctx.changed();
    return { booked: body.items.length, ...(asked.length > 0 ? { fees: made, feeNote } : {}) };
  });

  app.post('/api/books/ledger/deposits/mark', async (request) => {
    const user = ctx.editor(request);
    inLedger();
    const body = deps.parse(z.strictObject({ depositId: z.string().regex(DEPOSIT_ID), note: z.string().max(LEDGER_LIMITS.note * 2) }), request.body);
    if (!state().toBook.some((d) => d.depositId === body.depositId)) throw new DomainError('conflict', '印を付けられない入金です（確定されていない・もう帳簿にある）。再読み込みしてください。');
    ctx.checked(() => linkLine(LedgerStore.of(store), lineOf(body.depositId), [], body.note.trim() || MARK_NOTE, w(user.id)));
    ctx.changed();
    return { marked: true };
  });

  app.post('/api/books/ledger/deposits/unmark', async (request) => {
    const user = ctx.editor(request);
    inLedger();
    const body = deps.parse(depositBody, request.body);
    const ledger = LedgerStore.of(store);
    const line = lineOf(body.depositId);
    const links = ledger.liveLinksOfKey(line.key);
    if (links.length === 0 || links.some((l) => l.txId !== null) || links.some((l) => l.lineKind !== 'payments_deposit')) {
      throw new DomainError('conflict', 'この入金に、入金確認で付けた「別に記帳済み」の印はありません。再読み込みしてください。');
    }
    ctx.checked(() => unlinkLine(ledger, line.key, '「別に記帳済み」の印を外した', w(user.id)));
    ctx.changed();
    return { unmarked: true };
  });

  /** Takes a booking back: the line is untied and the transaction withdrawn, with the reason (both kept in the history). */
  app.post('/api/books/ledger/deposits/unbook', async (request) => {
    const user = ctx.editor(request);
    inLedger();
    const body = deps.parse(z.strictObject({ depositId: z.string().regex(DEPOSIT_ID), reason: z.string().max(LEDGER_LIMITS.reason * 2) }), request.body);
    const reason = ctx.checked(() => validateReason(body.reason));
    const ledger = LedgerStore.of(store);
    const txs = bookedOfDeposit(ledger, body.depositId);
    if (txs.length === 0) throw new DomainError('conflict', 'この入金から記帳した取引はありません。再読み込みしてください。');
    ctx.checked(() =>
      ledger.run(() => {
        const keys = new Set(txs.map((t) => ledger.liveLinkOfTx(t.id)).filter((l): l is LinkRow => l !== null).map((l) => l.lineKey));
        for (const key of keys) unlinkLine(ledger, key, reason, w(user.id));
        for (const t of txs) voidTx(ledger, t.id, ledger.tx(t.id)!.version, reason, { ...w(user.id), by: 'payments' });
      }),
    );
    ctx.changed();
    return { unbooked: txs.length };
  });
}
