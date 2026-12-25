import type { OrganizationsStore } from '../../organizations/store.js';
import type { PaymentsStore } from '../../payments/store.js';
import type { BooksStore } from '../store.js';

// The invoices that wait for their money (入金確認), for the backup of 会計帳簿 (2026-12-25): their money is no part of the
// books until it comes in, and while the app is down it comes in on 「記帳」 under the invoice's number. Read only.

export interface WaitingInvoice {
  id: string;
  number: string;
  orgName: string;
  memo: string;
  issuedOn: string | null;
  dueOn: string | null;
  amountYen: number;
  paidYen: number;
  /** The 収入の科目 set for the organization's kind (設定 › 記帳の決まり), when it can be used. */
  categoryId: string | null;
}

export function waitingInvoices(store: BooksStore, payments: PaymentsStore, organizations: Pick<OrganizationsStore, 'get'> | null): WaitingInvoice[] {
  const byKind = store.setting<Record<string, string | null>>('depositAccountByKind', {});
  return payments.openInvoices().map((i) => {
    const org = organizations?.get(i.org_id) ?? null;
    const suggested = store.account(byKind[org?.data.kind ?? 'other'] ?? '');
    return {
      id: i.id,
      number: i.number,
      orgName: org?.data.name ?? i.org_name,
      memo: i.memo,
      issuedOn: i.issued_on,
      dueOn: i.due_on,
      amountYen: i.amount_yen,
      paidYen: i.paid_yen,
      categoryId: suggested && suggested.active === 1 && suggested.money !== 1 && suggested.kind === 'income' ? suggested.id : null,
    };
  });
}
