import { TRANSFER_FEE_MAX, yen } from '../../shared/payments.js';
import type { PaymentsStore } from './store.js';

// 記帳テストの指摘 N11 の残り (2026-12-20): a payment the payer took the bank's fee off (請求 5,000円・入金 4,560円),
// confirmed on 入金確認 with its shortfall accepted, was booked later as a 収入 of 4,560円 by 入金から記帳 and by a bank
// line's candidate 「確定済みで帳簿に無い入金」. This is the one place that says whether such a deposit's difference can
// be booked as 支払手数料, and how much: the list of 入金から記帳, the candidates and the writes all ask it.

/** What depositFee answers: the difference to book as 支払手数料, or why there is none. */
export type DepositFee = { feeYen: number; why: null } | { feeYen: null; why: string };

/**
 * The difference of a confirmed deposit that can be booked as 支払手数料, or null with the reason. Only when all hold:
 * the deposit is on an invoice (a deposit is on one at most: the store's partial unique index); that invoice has no
 * other live deposit (several deposits of one invoice, or one deposit of several invoices, are not split: which of
 * them was the fee taken off is not known); its shortfall was accepted; and the difference (the invoice's amount less
 * its deposits) is 1 to TRANSFER_FEE_MAX (a bank's fee, not a discount or money not paid). Read only.
 */
export function depositFee(store: PaymentsStore, depositId: string): DepositFee {
  const deposit = store.deposit(depositId);
  if (!deposit || deposit.removed_at !== null || deposit.invoice_id === null) return { feeYen: null, why: 'この入金は、請求に確定されていません。' };
  const invoice = store.invoice(deposit.invoice_id);
  if (!invoice || invoice.voided === 1) return { feeYen: null, why: 'この入金を充てた請求が見つかりません。' };
  const allocations = store.allocations(invoice.id);
  if (allocations.length !== 1 || allocations[0]!.deposit_id !== deposit.id) {
    return { feeYen: null, why: `請求 ${invoice.number} には入金が ${allocations.length} 件充ててあります。差額を支払手数料に分けられるのは、請求に入金が 1 件だけのときです。` };
  }
  if (invoice.short_accepted !== 1) return { feeYen: null, why: `請求 ${invoice.number} は、不足を認めて確定していません。` };
  const short = invoice.amount_yen - invoice.paid_yen;
  if (short < 1) return { feeYen: null, why: `請求 ${invoice.number} の額と入金の額に差額がありません。` };
  if (short > TRANSFER_FEE_MAX) return { feeYen: null, why: `差額（${yen(short)}）が振込手数料としては大きいため、支払手数料として記帳できません（${yen(TRANSFER_FEE_MAX)} まで）。` };
  return { feeYen: short, why: null };
}
