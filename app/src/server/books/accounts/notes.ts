import type { BooksStore } from '../store.js';

// 科目の説明 (accounts/schema.ts): read with every account view, written by 会計の確定 with the account (設定 › 科目).

/** The notes by account id (accounts without one are not in the map). */
export function accountNotes(store: BooksStore): Map<string, string> {
  const rows = store.db.prepare('SELECT account_id, note FROM account_notes').all() as { account_id: string; note: string }[];
  return new Map(rows.map((r) => [r.account_id, r.note]));
}

/**
 * Sets an account's note (validateAccountNote first); empty removes it. False when it was already so (nothing written).
 * Inside the caller's transaction, which also moves the revision (the spreadsheet's 科目 tab shows the notes).
 */
export function setAccountNote(store: BooksStore, accountId: string, note: string, actor: string, now: string): boolean {
  const before = (store.db.prepare('SELECT note FROM account_notes WHERE account_id=?').get(accountId) as { note: string } | undefined)?.note ?? '';
  if (before === note) return false;
  if (note === '') store.db.prepare('DELETE FROM account_notes WHERE account_id=?').run(accountId);
  else
    store.db
      .prepare('INSERT INTO account_notes(account_id,note,updated_at,updated_by) VALUES(?,?,?,?) ON CONFLICT(account_id) DO UPDATE SET note=excluded.note, updated_at=excluded.updated_at, updated_by=excluded.updated_by')
      .run(accountId, note, now, actor);
  store.addHistory('account', accountId, actor, now, 'account_note_set', { note });
  return true;
}
