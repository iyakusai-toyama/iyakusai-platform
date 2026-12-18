import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ACCOUNT_ID, BOOKS_LIMITS } from '../../../shared/books.js';
import { depositKey, normalizePayerName } from '../../../shared/payments.js';
import { DomainError, notFound } from '../../domain/types.js';
import { confirmInvoicePayment, paymentsChecked } from '../../payments/confirm.js';
import { stateOf } from '../../payments/store.js';
import type { BooksRouteContext } from '../context.js';
import { bookMode, createTx, LedgerRefused, LedgerStore } from '../ledger/index.js';
import { depositLineRef } from '../ledger/payments-links.js';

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
  memo: z.string().max(150).optional(),
  acceptShortNote: z.string().max(200).optional(),
});

export const CASH_RECEIVE_LABEL = '請求から現金で直接受領';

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
    const shortNote = body.acceptShortNote?.trim() ?? '';
    const memoText = body.memo?.trim() || `現金受領 ${invoice.number}`;
    const description = `現金受領 ${invoice.number} ${memoText}`.slice(0, 120);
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

    const acceptShort = shortNote.length > 0 && body.amountYen < remaining ? { note: shortNote } : null;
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

    const orgName = deps.organizations?.get(invoice.org_id)?.data.name ?? invoice.org_name;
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
            memo: `現金受領 ${orgName}（請求 ${invoice.number}）${body.memo?.trim() ? `・${body.memo.trim()}` : ''}`.slice(0, 200),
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
}
