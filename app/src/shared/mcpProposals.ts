import type { TxInput } from './books-ledger.js';
import type { BulletinInput } from './bulletin.js';
import type { FeatureSettingsItem } from './feature-settings.js';
import { ACCOUNTING_PERMISSION_LABELS, type AccountingPermission, type InvoiceInput } from './payments.js';
import type { RentalAccessPermission } from './rental-access.js';

// AI からの確認待ち (2027-01-01, ../../docs/mcp.md §5.9): what an assistant prepared and only a person may finish. The
// chair's decision (2026-12-31): the last press stays on the screen. A proposal is a note of what would be done; making
// one does nothing. The member it was made for sees it on the home screen, reads what would happen, and presses. The
// press is their own browser's ordinary request to the route the screen always uses (proposalRequest), so the
// permissions, the confirmations and the versions are that route's, and the server never acts on a proposal by itself.

export const PROPOSAL_KINDS = ['board_post', 'mail_approve', 'mail_return', 'claim_approve', 'claim_reject', 'claims_pay', 'claim_unapprove', 'claim_unpay', 'tx_update', 'tx_void', 'month_close', 'month_reopen', 'invoice_create', 'invoice_update', 'invoice_void', 'invoice_restore', 'invoice_unreceive', 'line_invoice', 'line_claims', 'line_item', 'line_planned', 'line_deposit', 'line_unlink', 'org_assignment', 'feature_setting', 'permission_change'] as const;
export type McpProposalKind = (typeof PROPOSAL_KINDS)[number];

export const PROPOSAL_KIND_LABELS: Record<McpProposalKind, string> = {
  board_post: '掲示板への投稿',
  mail_approve: 'メールの承認',
  mail_return: 'メールの差し戻し',
  claim_approve: '立替の承認',
  claim_reject: '立替の差し戻し',
  claims_pay: '立替を返金済みにする',
  claim_unapprove: '立替の承認の取り消し',
  claim_unpay: '立替の返金の取り消し',
  tx_update: '取引の変更',
  tx_void: '取引の取り消し',
  month_close: '月の締め',
  month_reopen: '月の締めの解除',
  invoice_create: '請求の作成',
  invoice_update: '請求の変更',
  invoice_void: '請求の取り消し',
  invoice_restore: '取り消した請求を戻す',
  invoice_unreceive: '入金の確定の解除',
  line_invoice: '銀行の入金を、請求と結び付ける',
  line_claims: '銀行の出金を、立替の返金と結び付ける',
  line_item: '銀行の行で、未収・未払を清算する',
  line_planned: '銀行の行を、支払予定と結び付ける',
  line_deposit: '確定済みの入金を、帳簿に記帳する',
  line_unlink: '銀行明細の結び付けの解除',
  org_assignment: '委員の所属と役職の変更',
  feature_setting: '機能の設定の変更',
  permission_change: '権限の変更',
};

export type McpProposalBody =
  | { kind: 'board_post'; notice: BulletinInput }
  /** `sendAt`: the instant it would be sent at (ISO), or null: at once. */
  | { kind: 'mail_approve'; approvalId: string; expectedVersion: number; sendAt: string | null; comment: string }
  | { kind: 'mail_return'; approvalId: string; expectedVersion: number; comment: string }
  /** `accountId`: the 科目 it is booked under. */
  | { kind: 'claim_approve'; claimId: string; expectedVersion: number; accountId: string }
  | { kind: 'claim_reject'; claimId: string; expectedVersion: number; note: string }
  | { kind: 'claims_pay'; claims: { id: string; expectedVersion: number }[]; paidOn: string; moneyAccountId: string }
  | { kind: 'claim_unapprove'; claimId: string; expectedVersion: number; note: string }
  | { kind: 'claim_unpay'; claimId: string; expectedVersion: number; note: string }
  /** `tx`: the whole transaction as it would be (the route takes it whole). */
  | { kind: 'tx_update'; txId: string; expectedVersion: number; tx: McpTxDraft; reason: string }
  | { kind: 'tx_void'; txId: string; expectedVersion: number; reason: string }
  /** `expected`: the 締めの日 it was prepared on (the route refuses another). */
  | { kind: 'month_close'; month: string; expected: string | null }
  | { kind: 'month_reopen'; month: string; expected: string; reason: string }
  /** `another`: the organization had an invoice when it was prepared (the route wants that said). */
  | { kind: 'invoice_create'; invoice: InvoiceInput; another: boolean }
  /** `invoice`: the whole invoice as it would be. */
  | { kind: 'invoice_update'; invoiceId: string; expectedVersion: number; invoice: InvoiceInput }
  | { kind: 'invoice_void'; invoiceId: string; expectedVersion: number; note: string }
  | { kind: 'invoice_restore'; invoiceId: string; expectedVersion: number }
  /** One deposit taken off an invoice. `voidBooked`: what the books made of it is withdrawn too. */
  | { kind: 'invoice_unreceive'; invoiceId: string; expectedVersion: number; depositId: string; voidBooked: boolean; reason: string }
  /** `short`: how a deposit of less than what remains is taken; null: it is the amount. */
  | { kind: 'line_invoice'; line: McpLineRef; invoiceId: string; invoiceVersion: number; categoryId: string; short: null | { as: 'partial' } | { as: 'accepted'; note: string; fee: boolean } }
  | { kind: 'line_claims'; line: McpLineRef; claims: { id: string; expectedVersion: number }[] }
  | { kind: 'line_item'; line: McpLineRef; itemId: string; itemVersion: number }
  | { kind: 'line_planned'; line: McpLineRef; txId: string; txVersion: number }
  | { kind: 'line_deposit'; line: McpLineRef; depositId: string; categoryId: string; fee: boolean }
  | { kind: 'line_unlink'; line: McpLineRef; reason: string }
  /** One member's departments and posts, whole. */
  | { kind: 'org_assignment'; userId: string; unitIds: string[]; positionIds: string[]; expectedVersion: number }
  | { kind: 'feature_setting'; change: McpSettingChange; expectedVersion: number }
  | { kind: 'permission_change'; change: McpPermissionChange };

/** One value of 機能の設定. `value` null: back to the server's file. */
export type McpSettingChange =
  | { item: Extract<FeatureSettingsItem, 'lineMonthlyLimit' | 'minutesAudioRetentionDays'>; value: number | null }
  | { item: Extract<FeatureSettingsItem, 'lineGroupSending'>; stopped: boolean }
  | { item: Extract<FeatureSettingsItem, 'restrictedSenderDomains'>; domain: string; add: boolean };

/** Who has the permission: one member, or everyone of a department (now and later). */
export type McpHolder = { userId: string } | { department: string };

export const MAIL_GRANTS = ['edit', 'send', 'review', 'approval'] as const;
export type McpMailGrant = (typeof MAIL_GRANTS)[number];
export const MAIL_GRANT_LABELS: Record<McpMailGrant, string> = { edit: '編集', send: '送信', review: '校閲', approval: '承認必須' };

/**
 * One permission given or taken. 会計 and 物品 refuse a change made on an older state (`expectedRevision`); the mail's and
 * the official LINE's have no such number: the screen shows what is there now. Not here: who manages permissions, the
 * sign-in and 2 段階認証, and the roles read from Discord.
 */
export type McpPermissionChange =
  | { part: 'books'; holder: McpHolder; permission: AccountingPermission; on: boolean; expectedRevision: number }
  | { part: 'mail' | 'line'; holder: McpHolder; mailboxId: string; permission: McpMailGrant; on: boolean }
  | { part: 'items'; userId: string; permissions: RentalAccessPermission[]; expectedRevision: number };

/** 物品貸出's permissions as its settings name them (RentalAccessPanel.tsx). */
export const RENTAL_LEVELS = {
  none: { label: '利用なし', permissions: [] },
  loan: { label: '貸出・返却', permissions: ['rental.loan'] },
  issue: { label: '発行・台帳変更', permissions: ['rental.issue'] },
  operator: { label: '貸出・返却・発行', permissions: ['rental.issue', 'rental.loan'] },
  admin: { label: '物品管理者', permissions: ['rental.admin', 'rental.issue', 'rental.loan'] },
} as const satisfies Record<string, { label: string; permissions: RentalAccessPermission[] }>;
export type RentalLevel = keyof typeof RENTAL_LEVELS;
export const rentalLevelOf = (p: readonly RentalAccessPermission[]): RentalLevel => (p.includes('rental.admin') ? 'admin' : p.includes('rental.loan') ? (p.includes('rental.issue') ? 'operator' : 'loan') : p.includes('rental.issue') ? 'issue' : 'none');

export const permissionLabel = (c: Exclude<McpPermissionChange, { part: 'items' }>): string => (c.part === 'books' ? ACCOUNTING_PERMISSION_LABELS[c.permission] : MAIL_GRANT_LABELS[c.permission]);

/** A line of the bank's statement. `accountId` and `date` only find it again for the screen; they are not sent. */
export interface McpLineRef {
  lineId: string;
  expectedVersion: number;
  accountId: string;
  date: string;
}

/** Whether taking the line's tie back withdraws this transaction: the line made it (books/statements/book-routes.ts unlink). */
export const madeByLine = (t: { source: string; sourceRef: string | null; voided: unknown }, lineId: string): boolean => !t.voided && ((t.source === 'statement' && t.sourceRef === lineId) || t.source === 'payments');

/** What a person may change of a transaction. */
export type McpTxDraft = Omit<TxInput, 'source' | 'sourceRef'>;

/** Its fields in the form's order. `account`: an ID, shown by its name; `money`: fixed while a statement's line holds it. */
export const TX_FIELDS: readonly { key: Exclude<keyof McpTxDraft, 'kind'>; label: string; account?: true; money?: true }[] = [
  { key: 'date', label: '日付', money: true },
  { key: 'accrualDate', label: '発生日' },
  { key: 'amountYen', label: '金額', money: true },
  { key: 'accountId', label: '口座', account: true, money: true },
  { key: 'toAccountId', label: '移す先の口座', account: true, money: true },
  { key: 'categoryId', label: '科目', account: true },
  { key: 'toCategoryId', label: '先の科目', account: true },
  { key: 'counterparty', label: '相手先' },
  { key: 'memo', label: '摘要' },
  { key: 'department', label: '部局' },
];

export const txDraftOf = (t: McpTxDraft): McpTxDraft => ({
  kind: t.kind,
  date: t.date,
  accrualDate: t.accrualDate,
  amountYen: t.amountYen,
  accountId: t.accountId,
  toAccountId: t.toAccountId,
  categoryId: t.categoryId,
  toCategoryId: t.toCategoryId,
  counterparty: t.counterparty,
  memo: t.memo,
  department: t.department,
});

/** What a person may change of an invoice, in the form's order. */
export const INVOICE_FIELDS: readonly { key: Exclude<keyof InvoiceInput, 'orgId'>; label: string }[] = [
  { key: 'amountYen', label: '請求額' },
  { key: 'issuedOn', label: '請求日' },
  { key: 'dueOn', label: '支払の期限' },
  { key: 'payerKana', label: '振込名義' },
  { key: 'number', label: '請求番号' },
  { key: 'memo', label: 'メモ' },
];

export const invoiceDraftOf = (i: InvoiceInput): InvoiceInput => ({ orgId: i.orgId, number: i.number, amountYen: i.amountYen, issuedOn: i.issuedOn, dueOn: i.dueOn, payerKana: i.payerKana, memo: i.memo });

export type McpMailProposal = Extract<McpProposalBody, { kind: 'mail_approve' | 'mail_return' }>;
export type McpClaimProposal = Extract<McpProposalBody, { kind: 'claim_approve' | 'claim_reject' | 'claim_unapprove' | 'claim_unpay' }>;
export type McpPaybackProposal = Extract<McpProposalBody, { kind: 'claims_pay' }>;
export type McpTxProposal = Extract<McpProposalBody, { kind: 'tx_update' | 'tx_void' }>;
export type McpMonthProposal = Extract<McpProposalBody, { kind: 'month_close' | 'month_reopen' }>;
export type McpInvoiceProposal = Extract<McpProposalBody, { kind: 'invoice_update' | 'invoice_void' | 'invoice_restore' }>;
export type McpUnreceiveProposal = Extract<McpProposalBody, { kind: 'invoice_unreceive' }>;
export type McpAssignmentProposal = Extract<McpProposalBody, { kind: 'org_assignment' }>;
export type McpSettingProposal = Extract<McpProposalBody, { kind: 'feature_setting' }>;
export type McpPermissionProposal = Extract<McpProposalBody, { kind: 'permission_change' }>;
export type McpLineProposal = Extract<McpProposalBody, { line: McpLineRef }>;
export type McpNewInvoiceProposal = Extract<McpProposalBody, { kind: 'invoice_create' }>;

/** How long one waits. After that it is as if it had never been made. */
export const PROPOSAL_HOURS = 24;
/**
 * How many may wait for one member at a time: only against an assistant that goes round in circles (the file is written
 * whole each time). It was 20 for a few hours, and the New Year's mails (27 at once) did not fit.
 */
export const PROPOSALS_MAX = 500;

export const PROPOSAL_ID = /^mp_[0-9a-f]{32}$/;

export interface McpProposalView {
  id: string;
  body: McpProposalBody;
  /** The assistant's host (what this server checked of it), as the logs and the histories name it. */
  clientName: string;
  createdAt: string;
  expiresAt: string;
}

/** GET /api/mcp/proposals: the member's own, oldest first. Not those whose target was done or changed since. */
export interface McpProposalsResponse {
  proposals: McpProposalView[];
}

/** POST /api/mcp/proposals/dismiss ({ ids }): how many of them were put away. */
export interface McpProposalsDismissed {
  dismissed: number;
}

export const PROPOSAL_OUTCOMES = ['done', 'dismissed'] as const;
export type McpProposalOutcome = (typeof PROPOSAL_OUTCOMES)[number];

type PressRequest = { method: 'POST' | 'PUT'; url: string; body: Record<string, unknown> };
const LINES = '/api/books/ledger/statements';
const lineOf = (b: { line: McpLineRef }) => ({ lineId: b.line.lineId, expectedVersion: b.line.expectedVersion });

function settingRequest(c: McpSettingChange, expectedVersion: number): PressRequest {
  const url = '/api/feature-settings';
  switch (c.item) {
    case 'lineMonthlyLimit':
      return { method: 'PUT', url: `${url}/line-monthly-limit`, body: { value: c.value, expectedVersion } };
    case 'minutesAudioRetentionDays':
      return { method: 'PUT', url: `${url}/minutes-retention`, body: { value: c.value, expectedVersion } };
    case 'lineGroupSending':
      return { method: 'PUT', url: `${url}/line-groups`, body: { stopped: c.stopped, expectedVersion } };
    case 'restrictedSenderDomains':
      return { method: 'POST', url: `${url}/restricted-senders${c.add ? '' : '/remove'}`, body: { domain: c.domain, expectedVersion } };
  }
}

function permissionRequest(c: McpPermissionChange): PressRequest {
  switch (c.part) {
    case 'books':
      return { method: 'PUT', url: '/api/payments/admin/access', body: { expectedRevision: c.expectedRevision, ...c.holder, permission: c.permission, on: c.on } };
    case 'mail':
    case 'line':
      return { method: 'PUT', url: `/api/${c.part}/admin/access`, body: { ...c.holder, mailboxId: c.mailboxId, [c.permission]: c.on } };
    case 'items':
      return { method: 'PUT', url: '/api/rental/admin/access', body: { kind: 'account', userId: c.userId, permissions: c.permissions, expectedRevision: c.expectedRevision } };
  }
}

/** The request the press sends: the screen's own route, with what was shown and nothing else. */
export function proposalRequest(p: Pick<McpProposalView, 'id' | 'body'>): PressRequest {
  const b = p.body;
  // The proposal's own: pressed twice, it is one notice, one invoice.
  const clientToken = `mcp-confirm-${p.id.slice(3)}`;
  switch (b.kind) {
    case 'board_post':
      return { method: 'POST', url: '/api/bulletin', body: { ...b.notice, clientToken } };
    case 'mail_approve':
      return { method: 'POST', url: `/api/mail/approvals/${encodeURIComponent(b.approvalId)}/approve`, body: { expectedVersion: b.expectedVersion, sendAt: b.sendAt, comment: b.comment } };
    case 'mail_return':
      return { method: 'POST', url: `/api/mail/approvals/${encodeURIComponent(b.approvalId)}/return`, body: { expectedVersion: b.expectedVersion, comment: b.comment } };
    case 'claim_approve':
      return { method: 'POST', url: `/api/books/claims/${encodeURIComponent(b.claimId)}/approve`, body: { expectedVersion: b.expectedVersion, accountId: b.accountId } };
    case 'claim_reject':
      return { method: 'POST', url: `/api/books/claims/${encodeURIComponent(b.claimId)}/reject`, body: { expectedVersion: b.expectedVersion, note: b.note } };
    case 'claims_pay':
      return { method: 'POST', url: '/api/books/claims/pay', body: { paidOn: b.paidOn, moneyAccountId: b.moneyAccountId, claims: b.claims } };
    case 'claim_unapprove':
      return { method: 'POST', url: `/api/books/claims/${encodeURIComponent(b.claimId)}/unapprove`, body: { expectedVersion: b.expectedVersion, note: b.note } };
    case 'claim_unpay':
      return { method: 'POST', url: `/api/books/claims/${encodeURIComponent(b.claimId)}/unpay`, body: { expectedVersion: b.expectedVersion, note: b.note } };
    case 'tx_update':
      return { method: 'PUT', url: `/api/books/ledger/tx/${encodeURIComponent(b.txId)}`, body: { expectedVersion: b.expectedVersion, reason: b.reason, tx: b.tx } };
    case 'tx_void':
      return { method: 'POST', url: `/api/books/ledger/tx/${encodeURIComponent(b.txId)}/void`, body: { expectedVersion: b.expectedVersion, reason: b.reason } };
    case 'month_close':
      return { method: 'POST', url: '/api/books/ledger/month-close', body: { month: b.month, expected: b.expected } };
    case 'month_reopen':
      return { method: 'POST', url: '/api/books/ledger/month-close/reopen', body: { month: b.month, expected: b.expected, reason: b.reason } };
    case 'invoice_create':
      return { method: 'POST', url: '/api/payments/invoices', body: { clientToken, invoice: b.invoice, ...(b.another ? { allowAnother: true } : {}) } };
    case 'invoice_update':
      return { method: 'PUT', url: `/api/payments/invoices/${encodeURIComponent(b.invoiceId)}`, body: { expectedVersion: b.expectedVersion, invoice: b.invoice } };
    case 'invoice_void':
      return { method: 'POST', url: `/api/payments/invoices/${encodeURIComponent(b.invoiceId)}/void`, body: { expectedVersion: b.expectedVersion, note: b.note } };
    case 'invoice_restore':
      return { method: 'POST', url: `/api/payments/invoices/${encodeURIComponent(b.invoiceId)}/restore`, body: { expectedVersion: b.expectedVersion } };
    case 'invoice_unreceive':
      return { method: 'POST', url: '/api/books/ledger/invoices/unconfirm', body: { invoiceId: b.invoiceId, expectedVersion: b.expectedVersion, depositIds: [b.depositId], voidBooked: b.voidBooked, reason: b.reason } };
    case 'line_invoice':
      return {
        method: 'POST',
        url: `${LINES}/match-invoice`,
        body: { ...lineOf(b), invoiceId: b.invoiceId, invoiceVersion: b.invoiceVersion, categoryId: b.categoryId, ...(b.short?.as === 'partial' ? { allowPartial: true } : b.short?.as === 'accepted' ? { acceptShortNote: b.short.note, feeAsExpense: b.short.fee } : {}) },
      };
    case 'line_claims':
      return { method: 'POST', url: `${LINES}/match-claims`, body: { ...lineOf(b), claims: b.claims } };
    case 'line_item':
      return { method: 'POST', url: `${LINES}/match-item`, body: { ...lineOf(b), itemId: b.itemId, itemVersion: b.itemVersion } };
    case 'line_planned':
      return { method: 'POST', url: `${LINES}/match-planned`, body: { ...lineOf(b), txId: b.txId, txVersion: b.txVersion } };
    case 'line_deposit':
      return { method: 'POST', url: `${LINES}/match-deposit`, body: { ...lineOf(b), depositId: b.depositId, categoryId: b.categoryId, ...(b.fee ? { feeAsExpense: true } : {}) } };
    case 'line_unlink':
      return { method: 'POST', url: `${LINES}/unlink`, body: { ...lineOf(b), reason: b.reason } };
    case 'org_assignment':
      return { method: 'PUT', url: `/api/assignments/people/${encodeURIComponent(b.userId)}`, body: { unitIds: b.unitIds, positionIds: b.positionIds, expectedVersion: b.expectedVersion } };
    case 'feature_setting':
      return settingRequest(b.change, b.expectedVersion);
    case 'permission_change':
      return permissionRequest(b.change);
  }
}
