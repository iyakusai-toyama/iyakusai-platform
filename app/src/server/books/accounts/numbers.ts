import type { BooksStore } from '../store.js';

// 口座番号 (accounts/schema.ts): read with every account view (a money account's only), written by 会計の確定 with the
// account (設定 › 科目).

/** The numbers by account id (accounts without one are not in the map). */
export function accountNumbers(store: BooksStore): Map<string, string> {
  const rows = store.db.prepare('SELECT account_id, number FROM account_numbers').all() as { account_id: string; number: string }[];
  return new Map(rows.map((r) => [r.account_id, r.number]));
}

/**
 * Sets an account's number (validateAccountNumber first); empty removes it. False when it was already so (nothing
 * written). Inside the caller's transaction.
 */
export function setAccountNumber(store: BooksStore, accountId: string, number: string, actor: string, now: string): boolean {
  const before = (store.db.prepare('SELECT number FROM account_numbers WHERE account_id=?').get(accountId) as { number: string } | undefined)?.number ?? '';
  if (before === number) return false;
  if (number === '') store.db.prepare('DELETE FROM account_numbers WHERE account_id=?').run(accountId);
  else
    store.db
      .prepare('INSERT INTO account_numbers(account_id,number,updated_at,updated_by) VALUES(?,?,?,?) ON CONFLICT(account_id) DO UPDATE SET number=excluded.number, updated_at=excluded.updated_at, updated_by=excluded.updated_by')
      .run(accountId, number, now, actor);
  store.addHistory('account', accountId, actor, now, 'account_number_set', { number });
  return true;
}
