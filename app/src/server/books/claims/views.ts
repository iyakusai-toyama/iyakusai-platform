import { accountTitle, CLAIM_STATE_LABELS, type ClaimView } from '../../../shared/books.js';
import type { AccountRow, BooksStore, NewJournal, ReceiptRow } from '../store.js';
import { line, receiptView, type Books } from '../views.js';
import { claimMemo, claimNumber, claimsStore, type ClaimImportRow, type ClaimRecordRow, type ClaimRow } from './store.js';

// The claims as the screens see them, and the two journals a claim makes in the books of version '1' (approval and
// payment back). Moved here from views.ts unchanged (2026-12-03, P0a).

/** A claim approved: the spending against the claim account (立替金 or 未払金), the member's name as 取引先. */
export function claimAccrualJournal(c: ClaimRow, spending: AccountRow, owed: AccountRow, fiscalYear: number): NewJournal {
  return {
    date: c.spent_on,
    fiscalYear,
    form: 'journal',
    entry: null,
    counterparty: c.claimant_name,
    memo: claimMemo(c),
    department: c.department,
    source: 'claim',
    sourceRef: `${c.id}:accrual`,
    claimId: c.id,
    yayoiNo: '',
    yayoiKey: null,
    sticky: 0,
    lines: [line('debit', spending, c.amount_yen, c.payee), line('credit', owed, c.amount_yen, c.claimant_name)],
  };
}

/** A claim paid back: the claim account against the money account it was paid from. */
export function claimPaymentJournal(c: ClaimRow, owed: AccountRow, money: AccountRow, paidOn: string, fiscalYear: number): NewJournal {
  return {
    date: paidOn,
    fiscalYear,
    form: 'journal',
    entry: null,
    counterparty: c.claimant_name,
    memo: `立替精算の返金 ${claimNumber(c.fiscal_year, c.seq)} ${c.claimant_name}`,
    department: c.department,
    source: 'claim',
    sourceRef: `${c.id}:payment`,
    claimId: c.id,
    yayoiNo: '',
    yayoiKey: null,
    sticky: 0,
    lines: [line('debit', owed, c.amount_yen, c.claimant_name), line('credit', money, c.amount_yen)],
  };
}

export function claimView(b: Books, c: ClaimRow, receipts: ReceiptRow[], viewerId: string, imported: ClaimImportRow | null = null, record: ClaimRecordRow | null = null): ClaimView {
  const recorder = record?.recorded_by ?? null;
  const account = c.account_id ? b.accounts.get(c.account_id) : undefined;
  const from = c.paid_from ? b.accounts.get(c.paid_from) : undefined;
  // When 会計課 last looked at its receipts: the approval, or the later one of a claim paid back on the spot.
  const lookedAt = record?.checked_at ?? c.approved_at;
  const late = (r: ReceiptRow) => lookedAt !== null && r.uploaded_by === c.claimant_id && r.uploaded_at > lookedAt;
  return {
    id: c.id,
    number: claimNumber(c.fiscal_year, c.seq),
    fiscalYear: c.fiscal_year,
    claimantId: c.claimant_id,
    claimantName: c.claimant_name,
    mine: c.claimant_id === viewerId,
    spentOn: c.spent_on,
    amountYen: c.amount_yen,
    payee: c.payee,
    purpose: c.purpose,
    department: c.department,
    accountId: c.account_id,
    accountTitle: account ? accountTitle(account) : null,
    preapproval: c.preapproval,
    state: c.state,
    stateLabel: CLAIM_STATE_LABELS[c.state],
    note: c.note,
    approvedAt: c.approved_at,
    approvedByName: c.approved_by ? b.nameOf(c.approved_by) : null,
    paidOn: c.paid_on,
    paidFromTitle: from ? accountTitle(from) : null,
    receipts: receipts.map((r) => (late(r) ? { ...receiptView(r), addedAfterApproval: true } : receiptView(r))),
    version: c.version,
    submittedAt: c.created_at,
    updatedAt: c.updated_at,
    imported: imported ? { accrualRef: imported.accrual_ref, paymentRef: imported.payment_ref, at: imported.imported_at } : null,
    recordedByName: recorder ? b.nameOf(recorder) : null,
    recordedByMe: recorder !== null && recorder === viewerId,
    paidOnTheSpot: record?.paid_on_spot ?? false,
    spotCheck: record?.paid_on_spot ? (record.checked_by ? { byName: b.nameOf(record.checked_by), at: record.checked_at! } : null) : null,
  };
}

export function claimViews(store: BooksStore, b: Books, rows: ClaimRow[], viewerId: string): ClaimView[] {
  const receipts = store.receiptsOf('claim', rows.map((r) => r.id));
  const imports = claimsStore(store).importsOf(rows.map((r) => r.id));
  const records = claimsStore(store).recordsOf(rows.map((r) => r.id));
  return rows.map((r) => claimView(b, r, receipts.get(r.id) ?? [], viewerId, imports.get(r.id) ?? null, records.get(r.id) ?? null));
}
