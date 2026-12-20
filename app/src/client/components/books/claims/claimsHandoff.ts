// 現金（金庫） opens 立替精算 with 代わりに登録 open and その場で返金した chosen (2026-12-20, 記帳テスト B-4: a receipt handed
// over and paid back in cash on the spot was first put in as a movement of the safe, which keeps neither the receipt nor
// the member). Through sessionStorage, as レポート opens 帳簿 (ledger/ledgerHandoff.ts): set before the section changes,
// read in 立替精算's first state and cleared after its first paint.

const KEY = 'books-claims-open';

export interface ClaimsHandoff {
  /** 代わりに登録 open (for 会計の確定). */
  onBehalf?: boolean;
  /** With その場で返金した chosen. */
  spot?: boolean;
}

export function openClaimsWith(handoff: ClaimsHandoff): void {
  try {
    sessionStorage.setItem(KEY, JSON.stringify(handoff));
  } catch {
    // a private window: 立替精算 opens as it is, nothing else changes
  }
}

export function readClaimsHandoff(): ClaimsHandoff {
  try {
    const raw = sessionStorage.getItem(KEY);
    if (!raw) return {};
    const v = JSON.parse(raw) as Record<string, unknown>;
    return { onBehalf: v.onBehalf === true, spot: v.spot === true };
  } catch {
    return {};
  }
}

export function clearClaimsHandoff(): void {
  try {
    sessionStorage.removeItem(KEY);
  } catch {
    // nothing kept
  }
}
