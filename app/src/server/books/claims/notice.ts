import type { BooksRouteContext } from '../context.js';
import type { ClaimRow } from './store.js';

// 立替の「差し戻し」「返金済み」を、申請した人の端末に知らせる (push notifications, 2026-12-26). Those two only: the member has
// something to do, or the money is back; 承認 changes nothing for them. A claim paid back on the spot (その場で返金) is not
// told: the member was there.

export interface ClaimNotice {
  kind: 'returned' | 'paid';
  claimantId: string;
  /** One claim, or several paid back together. Never empty. */
  claims: { id: string; purpose: string }[];
}
export type ClaimNotifier = (notice: ClaimNotice) => void;

/** After the write: one notice per member, not to the one who did it. */
export function tellClaimants(ctx: BooksRouteContext, kind: ClaimNotice['kind'], rows: readonly ClaimRow[], actorId: string): void {
  const notify = ctx.deps.claimNotifier;
  if (!notify) return;
  const byMember = new Map<string, ClaimNotice['claims']>();
  for (const row of rows) byMember.set(row.claimant_id, [...(byMember.get(row.claimant_id) ?? []), { id: row.id, purpose: row.purpose }]);
  for (const [claimantId, claims] of byMember) {
    const claimant = ctx.deps.people.lookup(claimantId);
    if (claimantId !== actorId && claimant && !claimant.disabled) notify({ kind, claimantId, claims });
  }
}
