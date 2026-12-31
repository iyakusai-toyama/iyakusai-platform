import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ACCOUNT_ID, BOOKS_LIMITS, oneLine } from '../../../shared/books.js';
import type { InvoiceBookedResponse, InvoiceUnconfirmResponse } from '../../../shared/books-invoices.js';
import { LEDGER_LIMITS, validateReason } from '../../../shared/books-ledger.js';
import { depositKey, normalizePayerName, PAYMENT_LIMITS, validateNote } from '../../../shared/payments.js';
import { DomainError, notFound } from '../../domain/types.js';
import { confirmInvoicePayment, paymentsChecked, unconfirmInvoicePayment } from '../../payments/confirm.js';
import { stateOf } from '../../payments/store.js';
import type { BooksRouteContext } from '../context.js';
import { bookMode, createTx, LedgerRefused, LedgerStore, unlinkLine, voidTx, type LinkRow } from '../ledger/index.js';
import { depositLineRef } from '../ledger/payments-links.js';
import { StatementsStore } from '../statements/store.js';

// 請求管理からの現金直接受領 (v2 フロー統合, 2026-12-18):
// 銀行振込ではなく手渡し現金で受け取った協賛金・出展料を、請求詳細から 1 回の操作で
// (1) 入金確認（請求＝入金済み／一部入金＋団体ステータス更新）
// (2) 単式帳簿への現金収入記帳（depositLineRef で紐づけて二重計上防止）
// まで完結させる。

const bodySchema = z.strictObject({
  invoiceId: z.string().regex(/^iv_[0-9a-f]{16}$/),
  invoiceVersion: z.number().int().min(1),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  amountYen: z.number().int().min(1).max(BOOKS_LIMITS.amountMax),
  cashAccountId: z.string().regex(ACCOUNT_ID),
  categoryId: z.string().regex(ACCOUNT_ID),
  memo: z.string().max(BOOKS_LIMITS.memo * 2).optional(),
  /** Sent (even empty): what is short of the invoice is accepted, and the invoice is paid. */
  acceptShortNote: z.string().max(PAYMENT_LIMITS.note * 2).optional(),
});

const invoiceParams = z.strictObject({ invoiceId: z.string().regex(/^iv_[0-9a-f]{16}$/) });
const unconfirmBody = z.strictObject({
  invoiceId: z.string().regex(/^iv_[0-9a-f]{16}$/),
  expectedVersion: z.number().int().min(1),
  depositIds: z.array(z.string().regex(/^dp_[0-9a-f]{16}$/)).min(1).max(PAYMENT_LIMITS.confirmMax),
  /** Withdraw the transactions the books made from these deposits (and untie their statement lines). */
  voidBooked: z.boolean(),
  reason: z.string().max(LEDGER_LIMITS.reason * 2).optional(),
});

export const CASH_RECEIVE_LABEL = '請求から現金で直接受領';

/** 入金確認's 摘要 of cash received: a short name of the money (it is part of the line's key). The books keep the memo whole. */
const DESCRIPTION_MAX = 120;
const shortened = (text: string) => (text.length > DESCRIPTION_MAX ? `${text.slice(0, DESCRIPTION_MAX - 1)}…` : text);

export function registerInvoiceCashRoutes(app: FastifyInstance, ctx: BooksRouteContext): void {
  const { deps } = ctx;

  app.post('/api/books/ledger/invoices/receive-cash', async (request) => {
    const user = ctx.editor(request);
    const ledger = ctx.checked(() => {
      if (bookMode(ctx.store) !== 'ledger') throw new LedgerRefused('ledger_inactive');
      return LedgerStore.of(ctx.store);
    });
    const body = deps.parse(bodySchema, request.body);
    const payments = deps.payments;
    if (!payments) throw new DomainError('conflict', '入金確認が使えないため、請求の現金受領を登録できません。');

    const closed = ledger.closedThrough();
    if (closed && body.date <= closed) throw new DomainError('conflict', `${closed} まで締めてあるので、この日付では登録できません。`);

    const cashAcc = ctx.store.account(body.cashAccountId);
    if (!cashAcc || cashAcc.money !== 1 || cashAcc.active !== 1) {
      throw new DomainError('validation', '有効な現金口座を選んでください。', { field: 'cashAccountId' });
    }
    const opening = ledger.opening(cashAcc.id);
    if (opening && body.date < opening.onDate) {
      throw new DomainError('conflict', `この日付は、口座の期首（${opening.onDate}）より前です。`);
    }

    const category = ctx.store.account(body.categoryId);
    if (!category || category.money === 1 || category.kind !== 'income' || category.active !== 1) {
      throw new DomainError('validation', '有効な収入の科目を選んでください。', { field: 'categoryId' });
    }

    const invoice = payments.invoice(body.invoiceId);
    if (!invoice) throw notFound();
    if (invoice.version !== body.invoiceVersion) {
      throw new DomainError('conflict', 'ほかの人が先にこの請求を変更しました。再読み込みしてから、もう一度操作してください。');
    }
    const state = stateOf(invoice);
    if (state !== 'open' && state !== 'partial') {
      throw new DomainError('conflict', 'この請求は、もう入金済みか取り消されています。再読み込みしてください。');
    }
    const remaining = invoice.amount_yen - invoice.paid_yen;
    if (body.amountYen > remaining) {
      throw new DomainError('validation', `受領額（${body.amountYen.toLocaleString('ja-JP')}円）が請求の残額（${remaining.toLocaleString('ja-JP')}円）を超えています。`, { field: 'amountYen' });
    }

    const now = deps.clock();
    const shortNote = body.acceptShortNote === undefined ? null : paymentsChecked(() => validateNote(body.acceptShortNote, '差額のメモ'));
    const orgName = deps.organizations?.get(invoice.org_id)?.data.name ?? invoice.org_name;
    // Checked before 入金確認 is written: the books refuse a longer one.
    const memo = ctx.checked(() => oneLine(`現金受領 ${orgName}（請求 ${invoice.number}）${body.memo?.trim() ? `・${body.memo.trim()}` : ''}`, BOOKS_LIMITS.memo, '摘要', 'memo'));
    const memoText = body.memo?.trim() || `現金受領 ${invoice.number}`;
    const description = shortened(`現金受領 ${invoice.number} ${memoText}`);
    const fields = { bookedOn: body.date, description, amountYen: body.amountYen, balanceYen: null };
    const dupKey = depositKey(fields);
    const importId = payments.addImport(
      CASH_RECEIVE_LABEL,
      [{ line: 1, ...fields, payerKey: normalizePayerName(description), dupKey }],
      user.id,
      now,
    );
    const deposit = payments.deposits().find((d) => d.import_id === importId) ?? null;
    if (!deposit) throw new Error('cash deposit row is missing');

    const acceptShort = shortNote !== null && body.amountYen < remaining ? { note: shortNote } : null;
    const confirmed = paymentsChecked(() =>
      confirmInvoicePayment(payments, deps.organizations, {
        invoiceId: invoice.id,
        expectedVersion: body.invoiceVersion,
        depositIds: [deposit.id],
        acceptShort,
        actor: user.id,
        now,
      }),
    );
    if (!confirmed) throw notFound();

    const tx = ctx.checked(() =>
      ctx.store.tx(() =>
        createTx(
          ledger,
          {
            kind: 'income',
            date: body.date,
            accrualDate: body.date,
            amountYen: body.amountYen,
            accountId: cashAcc.id,
            toAccountId: null,
            categoryId: category.id,
            toCategoryId: null,
            counterparty: orgName,
            memo,
            department: '',
            source: 'payments',
            sourceRef: deposit.id,
          },
          { actor: user.id, now, by: 'payments', line: depositLineRef(payments, deposit) },
        ),
      ),
    );

    ctx.changed();
    return {
      txId: tx.id,
      number: tx.number,
      invoiceNumber: invoice.number,
      org: confirmed.org,
    };
  });

  // ---- 確定を解除 with the books (記帳テストの指摘 K4, 2026-12-20)
  // 入金確認's 確定を解除 left the 収入 booked from the deposit in the books (入金から記帳, a statement line, the cash
  // received here), and the deposit's line in the statements tied to it: the money stayed counted as that invoice's.
  // 請求管理 now asks whether to withdraw them too (the screen's default: yes). The order is match-invoice's
  // (settle-routes.ts): everything checked first (the invoice's version, a transaction of a closed period), then
  // 入金確認 (payments.sqlite3, the organization's stage), then the books (books.sqlite3) in one transaction: each
  // transaction's statement line untied, then the transaction withdrawn with the reason. Should the books fail after
  // 入金確認, the deposit is not confirmed and its 収入 stays: 入金から記帳 lists it under 「入金確認で確定を取り消した
  // 入金が、帳簿に残っています」, where it is withdrawn (nothing is counted twice: the deposit is on no invoice).

  const inLedger = () =>
    ctx.checked(() => {
      if (bookMode(ctx.store) !== 'ledger') throw new LedgerRefused('ledger_inactive');
      return LedgerStore.of(ctx.store);
    });
  const bookedOf = (ledger: LedgerStore, depositId: string) => ledger.txs("voided=0 AND source='payments' AND (source_ref=? OR substr(source_ref,1,?)=?)", depositId, depositId.length + 1, `${depositId}#`);
  /** The keys of the bank statements' lines (not taken back): a tie of one of them makes that line 登録済み (state.ts). */
  const statementKeys = () => new Set(new StatementsStore(ctx.store).liveLines().map((l) => l.lineKey));
  const isClosed = (ledger: LedgerStore, t: { date: string; accrualDate: string }) => {
    const through = ledger.closedThrough();
    return through !== null && (t.date <= through || t.accrualDate <= through);
  };

  app.get('/api/books/ledger/invoices/:invoiceId/booked', async (request): Promise<InvoiceBookedResponse> => {
    ctx.viewer(request);
    const ledger = inLedger();
    const { invoiceId } = deps.parse(invoiceParams, request.params);
    const payments = deps.payments;
    if (!payments) return { deposits: [] };
    if (!payments.invoice(invoiceId)) throw notFound();
    const keys = statementKeys();
    return {
      deposits: payments.allocations(invoiceId).map((a) => ({
        depositId: a.deposit_id,
        txs: bookedOf(ledger, a.deposit_id).map((t) => ({ id: t.id, number: t.number, date: t.date, amountYen: t.amountYen, kind: t.kind === 'expense' ? 'expense' : 'income', closed: isClosed(ledger, t), onLine: keys.has(ledger.liveLinkOfTx(t.id)?.lineKey ?? '') })),
      })),
    };
  });

  app.post('/api/books/ledger/invoices/unconfirm', async (request): Promise<InvoiceUnconfirmResponse> => {
    const user = ctx.editor(request);
    const ledger = inLedger();
    const body = deps.parse(unconfirmBody, request.body);
    if (new Set(body.depositIds).size !== body.depositIds.length) throw new DomainError('validation', '同じ入金が 2 回選ばれています。', { field: 'depositIds' });
    const payments = deps.payments;
    if (!payments) throw new DomainError('conflict', '入金確認が使えないため、確定を解除できません。');
    const invoice = payments.invoice(body.invoiceId);
    if (!invoice) throw notFound();
    if (invoice.version !== body.expectedVersion) throw new DomainError('conflict', 'ほかの人が先にこの請求を変更しました。再読み込みしてから、もう一度操作してください。');
    const allocated = new Set(payments.allocations(invoice.id).map((a) => a.deposit_id));
    if (body.depositIds.some((id) => !allocated.has(id))) throw new DomainError('conflict', 'その入金はこの請求に充てられていません。再読み込みしてください。');
    const txs = body.voidBooked ? body.depositIds.flatMap((id) => bookedOf(ledger, id)) : [];
    const reason = ctx.checked(() => validateReason(body.reason?.trim() || `請求 ${invoice.number} の入金の確定を解除したため`));
    // What the books would refuse for certain is refused before 入金確認 is written.
    const closed = txs.filter((t) => isClosed(ledger, t));
    if (closed.length > 0) {
      throw new DomainError('conflict', `${closed.map((t) => t.number).join('・')} は締めた期間（${ledger.closedThrough()} まで）の取引なので、取り消せません。帳簿はそのままにして確定だけを解除するときは、「帳簿の取引も取り消す」の印を外してください。`);
    }
    // (1) 入金確認: the one take-back (payments/confirm.ts).
    const now = deps.clock();
    const result = paymentsChecked(() => unconfirmInvoicePayment(payments, deps.organizations, { invoiceId: invoice.id, expectedVersion: body.expectedVersion, depositIds: body.depositIds, actor: user.id, now }));
    if (!result) throw notFound();
    // (2) The books: each line untied, then the transactions withdrawn, all or nothing.
    let reopened: number;
    try {
      reopened = ctx.checked(() =>
        ctx.store.tx(() => {
          const w = { actor: user.id, now };
          const keys = new Set(txs.map((t) => ledger.liveLinkOfTx(t.id)).filter((l): l is LinkRow => l !== null).map((l) => l.lineKey));
          for (const key of keys) unlinkLine(ledger, key, reason, w);
          for (const t of txs) voidTx(ledger, t.id, ledger.tx(t.id)!.version, reason, { ...w, by: 'payments' });
          // Only a key a bank statement's line has is a line put back to 未処理 (入金から記帳 and the cash received tie
          // 入金確認's deposit, which may have no statement line, or 銀行明細 may be off).
          const lines = statementKeys();
          return [...keys].filter((k) => lines.has(k)).length;
        }),
      );
    } catch (err) {
      const why = err instanceof DomainError ? err.message : '予期しないエラー';
      throw new DomainError('conflict', `入金の確定は解除しましたが、帳簿の取引（${txs.map((t) => t.number).join('・')}）は取り消せませんでした（${why}）。「未記帳の入金（移行回収）」の「入金確認で確定を取り消した入金が、帳簿に残っています」から取り消せます。`);
    }
    if (txs.length > 0) ctx.changed();
    return { org: result.org, voided: txs.map((t) => t.number), linesReopened: reopened };
  });
}
