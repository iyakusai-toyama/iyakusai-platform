import type { BulletinInput } from './bulletin.js';

// AI からの確認待ち (2027-01-01, ../../docs/mcp.md §5.9): what an assistant prepared and only a person may finish. The
// chair's decision (2026-12-31): the last press stays on the screen. A proposal is a note of what would be done; making
// one does nothing. The member it was made for sees it on the home screen, reads what would happen, and presses. The
// press is their own browser's ordinary request to the route the screen always uses (proposalRequest), so the
// permissions, the confirmations and the versions are that route's, and the server never acts on a proposal by itself.

export const PROPOSAL_KINDS = ['board_post', 'mail_approve', 'mail_return', 'claim_approve', 'claim_reject', 'tx_void', 'month_close'] as const;
export type McpProposalKind = (typeof PROPOSAL_KINDS)[number];

export const PROPOSAL_KIND_LABELS: Record<McpProposalKind, string> = {
  board_post: '掲示板への投稿',
  mail_approve: 'メールの承認',
  mail_return: 'メールの差し戻し',
  claim_approve: '立替の承認',
  claim_reject: '立替の差し戻し',
  tx_void: '取引の取り消し',
  month_close: '月の締め',
};

export type McpProposalBody =
  | { kind: 'board_post'; notice: BulletinInput }
  /** `sendAt`: the instant it would be sent at (ISO), or null: at once. */
  | { kind: 'mail_approve'; approvalId: string; expectedVersion: number; sendAt: string | null; comment: string }
  | { kind: 'mail_return'; approvalId: string; expectedVersion: number; comment: string }
  /** `accountId`: the 科目 it is booked under. */
  | { kind: 'claim_approve'; claimId: string; expectedVersion: number; accountId: string }
  | { kind: 'claim_reject'; claimId: string; expectedVersion: number; note: string }
  | { kind: 'tx_void'; txId: string; expectedVersion: number; reason: string }
  /** `expected`: the 締めの日 it was prepared on (the route refuses another). */
  | { kind: 'month_close'; month: string; expected: string | null };

export type McpMailProposal = Extract<McpProposalBody, { kind: 'mail_approve' | 'mail_return' }>;
export type McpClaimProposal = Extract<McpProposalBody, { kind: 'claim_approve' | 'claim_reject' }>;
export type McpTxProposal = Extract<McpProposalBody, { kind: 'tx_void' }>;
export type McpMonthProposal = Extract<McpProposalBody, { kind: 'month_close' }>;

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

/** GET /api/mcp/proposals: the member's own, oldest first. */
export interface McpProposalsResponse {
  proposals: McpProposalView[];
}

export const PROPOSAL_OUTCOMES = ['done', 'dismissed'] as const;
export type McpProposalOutcome = (typeof PROPOSAL_OUTCOMES)[number];

/** The request the press sends: the screen's own route, with what was shown and nothing else. */
export function proposalRequest(p: Pick<McpProposalView, 'id' | 'body'>): { method: 'POST'; url: string; body: Record<string, unknown> } {
  const b = p.body;
  switch (b.kind) {
    case 'board_post':
      // The token is the proposal's own: pressed twice, it is one notice.
      return { method: 'POST', url: '/api/bulletin', body: { ...b.notice, clientToken: `mcp-confirm-${p.id.slice(3)}` } };
    case 'mail_approve':
      return { method: 'POST', url: `/api/mail/approvals/${encodeURIComponent(b.approvalId)}/approve`, body: { expectedVersion: b.expectedVersion, sendAt: b.sendAt, comment: b.comment } };
    case 'mail_return':
      return { method: 'POST', url: `/api/mail/approvals/${encodeURIComponent(b.approvalId)}/return`, body: { expectedVersion: b.expectedVersion, comment: b.comment } };
    case 'claim_approve':
      return { method: 'POST', url: `/api/books/claims/${encodeURIComponent(b.claimId)}/approve`, body: { expectedVersion: b.expectedVersion, accountId: b.accountId } };
    case 'claim_reject':
      return { method: 'POST', url: `/api/books/claims/${encodeURIComponent(b.claimId)}/reject`, body: { expectedVersion: b.expectedVersion, note: b.note } };
    case 'tx_void':
      return { method: 'POST', url: `/api/books/ledger/tx/${encodeURIComponent(b.txId)}/void`, body: { expectedVersion: b.expectedVersion, reason: b.reason } };
    case 'month_close':
      return { method: 'POST', url: '/api/books/ledger/month-close', body: { month: b.month, expected: b.expected } };
  }
}
