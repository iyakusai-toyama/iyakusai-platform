// Names taken from an operator's file into a configuration error (2026-12-11): the keys a file should not have, the
// scopes the bank does not allow. The error goes to the log and, for the optional features, to 設定 › 期限と見張り
// (ops/feature-status.ts), so a name is shown only when it looks like a key; anything else (a value pasted as a key,
// a token, an address) is never repeated.

const KEY_LIKE = /^[A-Za-z0-9_.:-]{1,40}$/;
const SHOWN = 5;

/** 「sendd, extra」, at most five names, each a short key-like name or 「（表示できない名前）」. */
export function listedKeys(names: readonly string[]): string {
  const shown = names.slice(0, SHOWN).map((n) => (KEY_LIKE.test(n) && !n.includes('@') ? n : '（表示できない名前）'));
  const more = names.length - shown.length;
  return more > 0 ? `${shown.join(', ')} ほか ${more} 件` : shown.join(', ');
}
