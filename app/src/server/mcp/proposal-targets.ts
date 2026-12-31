import type { McpProposalBody } from '../../shared/mcpProposals.js';

// What an AI からの確認待ち acts on, with the version it was prepared on (2027-01-01, ../../../docs/mcp.md §5.9). The routes
// refuse a press on any other version, and a version never comes back: once one has moved on, the proposal can never be
// carried out, so it is not put before the member any more (proposals.ts).

export type ProposalTargetKind = 'mail' | 'claim' | 'tx' | 'invoice' | 'line';
/** The version it has now; null: it is not there any more; undefined: this server cannot tell (that part is off). */
export type VersionOf = (of: ProposalTargetKind, id: string) => number | null | undefined;

interface ProposalTarget {
  of: ProposalTargetKind;
  id: string;
  version: number;
}

function targetsOf(b: McpProposalBody): ProposalTarget[] {
  switch (b.kind) {
    case 'mail_approve':
    case 'mail_return':
      return [{ of: 'mail', id: b.approvalId, version: b.expectedVersion }];
    case 'claim_approve':
    case 'claim_reject':
    case 'claim_unapprove':
    case 'claim_unpay':
      return [{ of: 'claim', id: b.claimId, version: b.expectedVersion }];
    case 'claims_pay':
      return b.claims.map((c) => ({ of: 'claim', id: c.id, version: c.expectedVersion }));
    case 'tx_update':
    case 'tx_void':
      return [{ of: 'tx', id: b.txId, version: b.expectedVersion }];
    case 'invoice_update':
    case 'invoice_void':
    case 'invoice_restore':
    case 'invoice_unreceive':
      return [{ of: 'invoice', id: b.invoiceId, version: b.expectedVersion }];
    case 'line_invoice':
    case 'line_claims':
    case 'line_item':
    case 'line_planned':
    case 'line_deposit':
    case 'line_unlink': {
      const line: ProposalTarget = { of: 'line', id: b.line.lineId, version: b.line.expectedVersion };
      if (b.kind === 'line_invoice') return [line, { of: 'invoice', id: b.invoiceId, version: b.invoiceVersion }];
      if (b.kind === 'line_claims') return [line, ...b.claims.map((c): ProposalTarget => ({ of: 'claim', id: c.id, version: c.expectedVersion }))];
      if (b.kind === 'line_planned') return [line, { of: 'tx', id: b.txId, version: b.txVersion }];
      return [line];
    }
    // A notice or a new invoice acts on nothing that is there already; the others are told when they are opened.
    default:
      return [];
  }
}

export const movedOn = (body: McpProposalBody, versionOf: VersionOf): boolean =>
  targetsOf(body).some((t) => {
    const now = versionOf(t.of, t.id);
    return now !== undefined && now !== t.version;
  });
