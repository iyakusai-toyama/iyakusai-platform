import type { RefundSummary } from '../../../../shared/books-claims.js';

// 返金待ち: whose claims the person may mark paid back (2026-12-20, 記帳テスト B-3). One's own claims, and those of a
// member whose 返金先 one saved for them (代わりに登録, while 返金先と総合振込 is on: `refunds`), are paid back by another
// member with 会計の確定 (the server refuses them; the committee's rule, kept by the chair). The person found out after
// pressing and paid back in two goes with another person's login: the list now says it first, in one line, counted
// from the same reason that keeps a member's checkboxes off (one rule for both).

/** Why this person does not pay back a member's claims: their own, or 返金先 saved for that member; null: they may. */
export function payBackBlocked(c: { mine: boolean }, refund: RefundSummary | undefined): 'own' | 'proxied' | null {
  if (c.mine) return 'own';
  if (refund?.setByYou === true) return 'proxied';
  return null;
}

/** A member's claims waiting to be paid back, with the reason this person does not pay them back (null: they may). */
export interface PayBackGroup {
  claims: number;
  blocked: 'own' | 'proxied' | null;
}

/**
 * The line above 返金待ち: how many members' claims (and how many claims) this person may mark paid back, and who pays
 * back the rest. Null when there is nothing waiting.
 */
export function payBackReachText(groups: readonly PayBackGroup[]): string | null {
  if (groups.length === 0) return null;
  const free = groups.filter((g) => g.blocked === null);
  const claims = free.reduce((s, g) => s + g.claims, 0);
  const own = groups.some((g) => g.blocked === 'own');
  const proxied = groups.some((g) => g.blocked === 'proxied');
  if (!own && !proxied) return `返金待ちの ${free.length} 人分（${claims} 件）は、すべてあなたが返金済みにできます。`;
  const others = own && proxied ? 'ご自身の申請と、あなたが返金先を代わりに登録した人の分' : own ? 'ご自身の申請' : 'あなたが返金先を代わりに登録した人の分';
  return `あなたが返金済みにできるのは ${free.length} 人分（${claims} 件）です。${others}は、ほかの「会計の確定」の人が返金済みにします。`;
}
