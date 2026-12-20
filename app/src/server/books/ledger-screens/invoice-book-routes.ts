import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ACCOUNT_ID } from '../../../shared/books.js';
import type { InvoiceBookPlan, InvoiceConfirmBookResponse } from '../../../shared/books-invoices.js';
import type { Tx } from '../../../shared/books-ledger.js';
import { STATEMENT_FEE_ACCOUNT_NAME } from '../../../shared/books-statements.js';
import { ORG_KIND_LABELS } from '../../../shared/organizations.js';
import { PAYMENT_LIMITS, TRANSFER_FEE_MAX, validateNote, yen } from '../../../shared/payments.js';
import { DomainError, notFound } from '../../domain/types.js';
import { confirmInvoicePayment, paymentsChecked } from '../../payments/confirm.js';
import { depositFee } from '../../payments/fee.js';
import { stateOf, type DepositRow, type PaymentsStore } from '../../payments/store.js';
import type { BooksRouteContext } from '../context.js';
import { bookMode, LedgerRefused, LedgerStore } from '../ledger/index.js';
import { depositLineRef } from '../ledger/payments-links.js';
import { feeAccountOf } from '../statements/line-writes.js';
import { looseKey } from '../statements/settle-sources.js';
import { StatementsStore } from '../statements/store.js';
import { bookConfirmedDeposit, bookedOfDeposit } from './deposit-routes.js';

// 請求管理: 確定して帳簿に記帳する (2026-12-20, 記帳テスト C-1). A sponsor's payment with the bank's fee taken off (請求
// 100,000円・入金 99,560円) took three screens: 請求の詳細's［選んだ入金で確定］(一部入金・残り 440円), then［不足を認めて
// 入金済みにする］, then 「未記帳の入金（移行回収）」 to book it — 「会計知識のない人は途中で止まる可能性が高い」. On the
// single-entry book (版 '2'), the deposits chosen on 請求の詳細 are now confirmed and booked in one press, as 銀行明細's
// 請求への照合 does for a bank line (statements/settle-routes.ts match-invoice), in its order:
// (1) everything checked first — the invoice's version and state, each deposit still a candidate of it (on no invoice,
//     not set aside) and not in the books already (a 収入 left by 「確定だけを解除」, a mark of 別に記帳済み), with 銀行明細
//     on only 入金確認's deposits no statement line has (the others are confirmed on their bank line), the money
//     account and the 科目, the closed period and the account's 期首 on each deposit's day, and whether the difference
//     can be split (the same terms as payments/fee.ts, read before the confirmation changes them);
// (2) 入金確認's one confirmation (payments/confirm.ts: payments.sqlite3, then the organization's stage), with the
//     shortfall accepted and its note when asked;
// (3) the books (books.sqlite3) in one transaction, written as 入金から記帳 writes (deposit-routes.ts
//     bookConfirmedDeposit): each deposit's 収入 on its day, tied to its line; split, the 収入 of the invoice's amount
//     and a 支払手数料 of the difference tied to the line together (net).
// The two files are written in this order: should (3) fail, the deposits stay confirmed and not booked — exactly what
// 「未記帳の入金（移行回収）」 books from — and the answer (409, details.confirmed) says so. 入金確認's own［選んだ入金で
// 確定］(no books) stays on the screen for a payment already booked elsewhere (弥生).

const DEPOSIT_ID = /^dp_[0-9a-f]{16}$/;
const INVOICE_ID = /^iv_[0-9a-f]{16}$/;
const invoiceParams = z.strictObject({ invoiceId: z.string().regex(INVOICE_ID) });
const confirmBookBody = z.strictObject({
  invoiceId: z.string().regex(INVOICE_ID),
  expectedVersion: z.number().int().min(1),
  depositIds: z.array(z.string().regex(DEPOSIT_ID)).min(1).max(PAYMENT_LIMITS.confirmMax),
  /** 完済として確定: the shortfall accepted with this note (empty or absent: 一部入金, or the full amount came). */
  acceptShortNote: z.string().max(400).optional(),
  moneyAccountId: z.string().regex(ACCOUNT_ID),
  categoryId: z.string().regex(ACCOUNT_ID),
  /** Split the accepted difference into 支払手数料 (the 収入 is then the invoice's amount). */
  feeAsExpense: z.boolean().optional(),
});

const conflict = (message: string): never => {
  throw new DomainError('conflict', message);
};

/** The deposits of 入金確認 a statement line has (its key, or the same day, 摘要 and amount): confirmed on their line. */
function onStatementLines(ctx: BooksRouteContext, payments: PaymentsStore): (d: DepositRow) => boolean {
  if (!ctx.featureOn('statements')) return () => false;
  const lines = new StatementsStore(ctx.store).liveLines();
  const keys = new Set(lines.map((l) => l.lineKey));
  const loose = new Set(lines.filter((l) => l.direction === 'in').map((l) => looseKey(l.date, l.description, l.amountYen)));
  return (d) => keys.has(depositLineRef(payments, d).key) || loose.has(looseKey(d.booked_on, d.description, d.amount_yen));
}

export function registerInvoiceBookRoutes(app: FastifyInstance, ctx: BooksRouteContext): void {
  const { store, deps } = ctx;
  const inLedger = () =>
    ctx.checked(() => {
      if (bookMode(store) !== 'ledger') throw new LedgerRefused('ledger_inactive');
      return LedgerStore.of(store);
    });

  // What 請求の詳細 asks with the deposits: the money accounts and the 収入's 科目, each with 入金から記帳's default
  // (設定 › 記帳の決まり: 入金確認の入金先, the 科目 of the organization's kind), and whether a 支払手数料 is there.
  app.get('/api/books/ledger/invoices/:invoiceId/book-plan', async (request): Promise<InvoiceBookPlan> => {
    ctx.viewer(request);
    const ledger = inLedger();
    const { invoiceId } = deps.parse(invoiceParams, request.params);
    const payments = deps.payments;
    if (!payments) throw new DomainError('conflict', '入金確認が使えないので、請求の入金を記帳できません。');
    const invoice = payments.invoice(invoiceId);
    if (!invoice) throw notFound();
    const kind = deps.organizations?.get(invoice.org_id)?.data.kind ?? 'other';
    const views = ctx.accountViews();
    const moneyAccounts = views.filter((a) => a.active && a.money);
    const incomeAccounts = views.filter((a) => a.active && !a.money && a.kind === 'income');
    const money = store.setting<string | null>('depositMoneyAccountId', null);
    const byKind = store.setting<Record<string, string | null>>('depositAccountByKind', {})[kind] ?? null;
    return {
      moneyAccounts,
      incomeAccounts,
      moneyAccountId: money && moneyAccounts.some((a) => a.id === money) ? money : null,
      accountId: byKind && incomeAccounts.some((a) => a.id === byKind) ? byKind : null,
      orgKindLabel: ORG_KIND_LABELS[kind as keyof typeof ORG_KIND_LABELS] ?? kind,
      feeAccountId: feeAccountOf(ctx),
      closedThrough: ledger.closedThrough(),
    };
  });

  app.post('/api/books/ledger/invoices/confirm-and-book', async (request): Promise<InvoiceConfirmBookResponse> => {
    const user = ctx.editor(request);
    const ledger = inLedger();
    const body = deps.parse(confirmBookBody, request.body);
    if (new Set(body.depositIds).size !== body.depositIds.length) throw new DomainError('validation', '同じ入金が 2 回選ばれています。', { field: 'depositIds' });
    const payments = deps.payments;
    if (!payments) throw new DomainError('conflict', '入金確認が使えないので、請求の入金を記帳できません。');
    ctx.checked(() => ledger.assertWritable());

    // (1) Everything that can be checked is checked before 入金確認 is written.
    const invoice = payments.invoice(body.invoiceId);
    if (!invoice) throw notFound();
    if (invoice.version !== body.expectedVersion) conflict('ほかの人が先にこの請求を変更しました。再読み込みしてから、もう一度操作してください。');
    const state = stateOf(invoice);
    if (state !== 'open' && state !== 'partial') conflict('この請求は、もう入金済みか取り消されています。再読み込みしてください。');
    const note = body.acceptShortNote === undefined ? '' : paymentsChecked(() => validateNote(body.acceptShortNote, '差額のメモ'));

    const onLines = onStatementLines(ctx, payments);
    const deposits = body.depositIds.map((id) => {
      const d = payments.deposit(id);
      if (!d || d.removed_at !== null || d.excluded === 1) return conflict('選んだ入金は、ほかの人の操作で使えなくなりました。再読み込みしてください。');
      if (d.invoice_id !== null) return conflict('選んだ入金は、ほかの請求に充てられています。再読み込みしてください。');
      const what = `${d.booked_on} ${yen(d.amount_yen)} の入金`;
      const txs = bookedOfDeposit(ledger, d.id);
      if (txs.length > 0) conflict(`${what}は、帳簿にもう取引があります（${txs.map((t) => t.number).join('・')}）。二重に記帳しないよう、［記帳せずに確定］で確定してください。`);
      if (ledger.liveLinksOfKey(depositLineRef(payments, d).key).length > 0) conflict(`${what}は、帳簿に記帳済みです（銀行明細で帳簿の記録と結び付けた・「別に記帳済み」の印がある）。［記帳せずに確定］で確定してください。`);
      if (onLines(d)) conflict(`${what}は、銀行明細にも取り込まれています。この請求の「取り込み済みの銀行入金と結び付ける」で、銀行明細の行として確定・記帳してください。`);
      return d;
    });

    const money = store.account(body.moneyAccountId);
    if (!money || money.money !== 1 || money.active !== 1) throw new DomainError('validation', '帳簿に記帳する口座（有効なもの）を選んでください。', { field: 'moneyAccountId' });
    const category = store.account(body.categoryId);
    if (!category || category.money === 1 || category.kind !== 'income' || category.active !== 1) throw new DomainError('validation', '収入の科目（有効なもの）を選んでください。', { field: 'categoryId' });
    const closed = ledger.closedThrough();
    const opening = ledger.opening(money.id);
    for (const d of deposits) {
      if (closed && d.booked_on <= closed) conflict(`${closed} まで締めてあるので、${d.booked_on} の入金は帳簿に記帳できません。記帳せずに確定するときは［記帳せずに確定］を使ってください。`);
      if (opening && d.booked_on < opening.onDate) conflict(`${d.booked_on} の入金は、口座の期首（${opening.onDate}）より前の日付なので、この口座には記帳できません。`);
    }

    const remaining = invoice.amount_yen - invoice.paid_yen;
    const sum = deposits.reduce((n, d) => n + d.amount_yen, 0);
    const acceptShort = note.length > 0 && sum < remaining ? { note } : null;
    const shortYen = acceptShort ? remaining - sum : 0;
    // The difference as 支払手数料 on the terms of payments/fee.ts (depositFee), read before the confirmation: one deposit,
    // the invoice's only one, the shortfall accepted, a bank's fee (1 to TRANSFER_FEE_MAX).
    if (body.feeAsExpense === true) {
      const why =
        deposits.length !== 1
          ? '差額を支払手数料に分けられるのは、入金が 1 件のときです。'
          : payments.allocations(invoice.id).length > 0
            ? `請求 ${invoice.number} には、もう入金が充ててあります。差額を支払手数料に分けられるのは、請求に入金が 1 件だけのときです。`
            : !acceptShort
              ? '差額を支払手数料に分けるのは、完済として確定するとき（差額のメモがあるとき）だけです。'
              : shortYen > TRANSFER_FEE_MAX
                ? `差額（${yen(shortYen)}）が振込手数料としては大きいため、支払手数料として記帳できません（${yen(TRANSFER_FEE_MAX)} まで）。`
                : null;
      if (why) throw new DomainError('validation', `${why}差額を分けずに記帳するときは、「分けない」を選んでください。`, { field: 'feeAsExpense' });
    }
    // Without an active 支払手数料 the deposit is booked as before (one 収入), and the answer says why (as match-invoice).
    const feeCategory = body.feeAsExpense === true ? feeAccountOf(ctx) : null;
    const feeNote = body.feeAsExpense === true && !feeCategory ? `科目に「${STATEMENT_FEE_ACCOUNT_NAME}」（有効なもの）が無いので、差額は分けずに、入金の額 ${yen(sum)} を収入として記帳しました。` : null;

    // (2) 入金確認: the one confirmation (payments.sqlite3, then the organization's stage).
    const now = deps.clock();
    const confirmed = paymentsChecked(() => confirmInvoicePayment(payments, deps.organizations, { invoiceId: invoice.id, expectedVersion: body.expectedVersion, depositIds: body.depositIds, acceptShort, actor: user.id, now }));
    if (!confirmed) throw notFound();

    // (3) The books, all or nothing. A failure leaves the deposits confirmed and not booked (see above).
    const orgName = deps.organizations?.get(invoice.org_id)?.data.name ?? invoice.org_name;
    let booked: InvoiceConfirmBookResponse['booked'];
    try {
      booked = ctx.checked(() =>
        store.tx(() =>
          deposits.map((d) => {
            const row = payments.deposit(d.id)!;
            let fee: { categoryId: string; amountYen: number } | null = null;
            if (feeCategory) {
              // The same reading 入金から記帳 makes, now that the deposit is on the invoice.
              const f = depositFee(payments, row.id);
              if (f.feeYen === null || f.feeYen !== shortYen) throw new DomainError('conflict', f.why ?? '差額が確定の前と違います。');
              fee = { categoryId: feeCategory, amountYen: f.feeYen };
            }
            const made = bookConfirmedDeposit(ledger, depositLineRef(payments, row), { depositId: row.id, orgName, invoiceNumber: invoice.number, bookedOn: row.booked_on, amountYen: row.amount_yen }, money.id, category.id, fee, { actor: user.id, now });
            const view = (t: Tx) => ({ txId: t.id, number: t.number, amountYen: t.amountYen });
            return { depositId: row.id, income: view(made.income), fee: made.fee ? view(made.fee) : null };
          }),
        ),
      );
    } catch (err) {
      const why = err instanceof DomainError ? err.message : '予期しないエラー';
      throw new DomainError(
        'conflict',
        `請求 ${invoice.number} の入金を確定しましたが、帳簿への記帳はできませんでした（${why}）。確定はできています。帳簿は「未記帳の入金（移行回収）」から記帳できます。`,
        { confirmed: true },
      );
    }
    ctx.changed();
    const after = confirmed.after;
    const paid = stateOf(after) === 'paid';
    return {
      invoiceNumber: invoice.number,
      state: paid ? 'paid' : 'partial',
      // An accepted shortfall is paid: nothing remains to ask.
      remainingYen: paid ? 0 : Math.max(0, after.amount_yen - after.paid_yen),
      org: confirmed.org,
      booked,
      feeNote,
    };
  });
}
