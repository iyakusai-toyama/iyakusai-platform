import { ORG_STAGES, statusAllowed, type OrgPaymentCause, type OrgPaymentDetail } from '../../shared/organizations.js';
import { normalizePayerName, PaymentValidationError, type ConfirmResponse, type RankInvoice } from '../../shared/payments.js';
import type { ContactsStore } from '../contacts/store.js';
import { DomainError } from '../domain/types.js';
import type { OrganizationsStore } from '../organizations/store.js';
import { PaymentRefused, stateOf, type InvoiceRow, type PaymentsStore, type WriteRefusal } from './store.js';

// 入金確認's confirmation of a payment, the one place it is done (2026-12-12, moved out of routes.ts unchanged for 口座's
// 請求への照合, A-2b): the deposits put on the invoice (payments.sqlite3), then the organization's stage put in line with
// its invoices (organizations.sqlite3, after the record of the payment). 入金確認's own route and 口座 both call it, so
// the two ways confirm the same way. Also the refusals' words, and the names an invoice's payer may use (the ranking).

const PAID_STAGE = '入金済み';

const REFUSALS: Record<WriteRefusal, { code: 'conflict' | 'validation'; message: string }> = {
  conflict: { code: 'conflict', message: 'ほかの人が先にこの請求を変更しました。再読み込みしてから、もう一度操作してください。' },
  void: { code: 'conflict', message: 'この請求は取り消されています。先に「取り消しを戻す」を押してください。' },
  not_void: { code: 'conflict', message: 'この請求は取り消されていません。再読み込みしてください。' },
  has_payments: { code: 'conflict', message: '確定した入金がある請求は取り消せません。先に入金の確定を解除してください。' },
  number_taken: { code: 'conflict', message: 'この請求番号は同じ年度にもうあります。別の番号にするか、空にして自動の番号にしてください。' },
  deposit_taken: { code: 'conflict', message: '選んだ入金は、ほかの請求に充てられています。' },
  // A conflict (409): someone set the deposit aside or took its import back since the screen was read; it reloads.
  deposit_unusable: { code: 'conflict', message: '選んだ入金は、ほかの人の操作で使えなくなりました。' },
  nothing_to_confirm: { code: 'validation', message: '確定する入金を選んでください。' },
  not_allocated: { code: 'conflict', message: 'その入金はこの請求に充てられていません。再読み込みしてください。' },
};

/** Input errors and refused writes of the payments as the API's answers. */
export function paymentsChecked<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if (err instanceof PaymentValidationError) throw new DomainError('validation', err.message, { field: err.field });
    if (err instanceof PaymentRefused) {
      const r = REFUSALS[err.reason];
      throw new DomainError(r.code, r.message);
    }
    throw err;
  }
}

/**
 * Puts the organization's stage in line with its invoices after any write to one of them: forward to 入金済み when
 * every invoice that is not withdrawn is paid (only for the kinds whose stages have it, 協賛・出展団体, and forward
 * only), back to where it was when that stops being so (only while it is still 入金済み: a stage someone moved on by
 * hand is left alone). A confirmation and a take-back always leave a line in the organization's history; a change of
 * an invoice (made, changed, withdrawn, restored) leaves one only when it moved the stage.
 */
export function syncOrgPayment(
  store: PaymentsStore,
  orgs: OrganizationsStore | null,
  invoice: InvoiceRow,
  actor: string,
  now: string,
  line: { action: 'payment_confirmed' | 'payment_unconfirmed'; detail: OrgPaymentDetail } | { cause: OrgPaymentCause },
): ConfirmResponse['org'] {
  if (!orgs) return 'failed';
  const all = store.invoicesOfOrg(invoice.org_id);
  const live = all.filter((i) => stateOf(i) !== 'void');
  const paid = live.length > 0 && live.every((i) => stateOf(i) === 'paid');
  // The invoice that moved the stage remembers where it was.
  const mover = all.find((i) => i.org_status_before !== null) ?? null;
  const recheck = 'cause' in line;
  const detail: OrgPaymentDetail = recheck ? { amountYen: 0, date: null, invoiceNumber: invoice.number, cause: line.cause, settled: paid } : line.detail;
  try {
    const result = orgs.recordPayment(
      invoice.org_id,
      actor,
      now,
      recheck ? 'payment_rechecked' : line.action,
      detail,
      (row) => {
        if (paid) {
          const stages = ORG_STAGES[row.data.kind];
          if (!stages) return null;
          const target = stages.indexOf(PAID_STAGE);
          const current = stages.indexOf(row.data.status);
          return target >= 0 && current >= 0 && current < target ? PAID_STAGE : null;
        }
        const back = mover?.org_status_before ?? null;
        return back && row.data.status === PAID_STAGE && statusAllowed(row.data.kind, back) ? back : null;
      },
      recheck,
    );
    if (!result || result.before === result.after) return 'unchanged';
    if (paid) {
      // One invoice keeps where the stage was: the latest move wins.
      for (const i of all) if (i.org_status_before !== null && i.id !== invoice.id) store.setOrgStatusBefore(i.id, null);
      store.setOrgStatusBefore(invoice.id, result.before);
      return 'advanced';
    }
    if (mover) store.setOrgStatusBefore(mover.id, null);
    return 'reverted';
  } catch {
    return 'failed';
  }
}

/**
 * この請求の入金: puts deposits on the invoice (one deposit, one invoice), then moves the organization to 入金済み when
 * every invoice of it is paid. The version stops a second confirmation from an older screen. null: no such invoice.
 * Refusals are thrown as the store throws them (paymentsChecked turns them into the API's answers).
 */
export function confirmInvoicePayment(
  store: PaymentsStore,
  orgs: OrganizationsStore | null,
  c: { invoiceId: string; expectedVersion: number; depositIds: string[]; acceptShort: { note: string } | null; actor: string; now: string },
): { after: InvoiceRow; org: ConfirmResponse['org'] } | null {
  const result = store.confirm(c.invoiceId, c.expectedVersion, c.depositIds, c.acceptShort, c.actor, c.now);
  if (!result) return null;
  const becamePaid = stateOf(result.before) !== 'paid' && stateOf(result.after) === 'paid';
  // A shortfall accepted with no deposit records what came in before it (not a payment of 0 yen).
  const detail: OrgPaymentDetail = {
    amountYen: result.amountYen,
    date: result.lastOn ?? result.after.last_paid_on,
    invoiceNumber: result.after.number,
    acceptShort: c.acceptShort !== null,
    paidYen: result.after.paid_yen,
  };
  const org = c.depositIds.length > 0 || becamePaid ? syncOrgPayment(store, orgs, result.after, c.actor, c.now, { action: 'payment_confirmed', detail }) : 'unchanged';
  return { after: result.after, org };
}

/**
 * 確定を解除: takes deposits off the invoice (none: the accepted shortfall only), then puts the organization's stage
 * back in line (a line in its history). Moved here from routes.ts unchanged (2026-12-20) for 請求管理's 確定を解除 with
 * its 収入 in the books (K4, books/ledger-screens/invoice-cash-routes.ts): 入金確認's own route and that one take the
 * same way. null: no such invoice. Refusals are thrown as the store throws them (paymentsChecked).
 */
export function unconfirmInvoicePayment(
  store: PaymentsStore,
  orgs: OrganizationsStore | null,
  c: { invoiceId: string; expectedVersion: number; depositIds: string[]; actor: string; now: string },
): { after: InvoiceRow; org: ConfirmResponse['org'] } | null {
  const result = store.unconfirm(c.invoiceId, c.expectedVersion, c.depositIds, c.actor, c.now);
  if (!result) return null;
  const detail: OrgPaymentDetail = { amountYen: result.amountYen, date: null, invoiceNumber: result.after.number, acceptShort: result.before.short_accepted === 1, paidYen: result.after.paid_yen };
  return { after: result.after, org: syncOrgPayment(store, orgs, result.after, c.actor, c.now, { action: 'payment_unconfirmed', detail }) };
}

/** The names a payer of an invoice may use, normalized: 振込名義, the organization, its contact, earlier payments. */
export function invoiceRanker(store: PaymentsStore, orgs: OrganizationsStore | null, contacts: ContactsStore | null): (r: InvoiceRow) => RankInvoice {
  const namesOf = (r: InvoiceRow): string[] => {
    const org = orgs?.get(r.org_id) ?? null;
    const contact = org?.data.contactId && contacts ? contacts.get(org.data.contactId) : null;
    const raw = [r.payer_kana, org?.data.name ?? r.org_name, contact?.data.nameKana ?? '', contact?.data.organization ?? '', ...store.learnedDescriptions(r.org_name_key)];
    return [...new Set(raw.map(normalizePayerName).filter(Boolean))];
  };
  return (r) => ({ id: r.id, amountYen: r.amount_yen, paidYen: r.paid_yen, issuedOn: r.issued_on, dueOn: r.due_on, names: namesOf(r) });
}
