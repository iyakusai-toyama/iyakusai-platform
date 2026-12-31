import type { BulletinInput } from './bulletin.js';

// AI からの確認待ち (2027-01-01, ../../docs/mcp.md §5.9): what an assistant prepared and only a person may finish. The
// chair's decision (2026-12-31): the last press stays on the screen. A proposal is a note of what would be done; making
// one does nothing. The member it was made for sees it on the home screen, reads what would happen, and presses. The
// press is their own browser's ordinary request to the route the screen always uses (proposalRequest), so the
// permissions, the confirmations and the versions are that route's, and the server never acts on a proposal by itself.

export const PROPOSAL_KINDS = ['board_post', 'mail_approve', 'mail_return'] as const;
export type McpProposalKind = (typeof PROPOSAL_KINDS)[number];

export const PROPOSAL_KIND_LABELS: Record<McpProposalKind, string> = { board_post: '掲示板への投稿', mail_approve: 'メールの承認', mail_return: 'メールの差し戻し' };

export type McpProposalBody =
  | { kind: 'board_post'; notice: BulletinInput }
  /** `sendAt`: the instant it would be sent at (ISO), or null: at once. */
  | { kind: 'mail_approve'; approvalId: string; expectedVersion: number; sendAt: string | null; comment: string }
  | { kind: 'mail_return'; approvalId: string; expectedVersion: number; comment: string };

/** How long one waits. After that it is as if it had never been made. */
export const PROPOSAL_HOURS = 24;
/** How many may wait for one member at a time. */
export const PROPOSALS_MAX = 20;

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
  }
}
