import { createHash } from 'node:crypto';
import { hasTable } from './numbering-reset.js';
import type { Actor, RentalStore } from './store.js';
import { canonical, itemCode, operationUuid, RentalError, utcNow } from './validate.js';

// Removing one issued item from the ledger, and putting it back (2026-12-22). No row is deleted: the item gets
// archived_at, as at a reset, so every list and screen leaves it out while its loans, photos, card history and
// number stay (a number is never used again). Each removal and restore is a row of issuer_management_events, the
// audit of the catalogue made by issuer-management.ts, so the database keeps its shape.

type Row = Record<string, unknown>;
type RemovalAction = 'remove_item' | 'restore_item';

interface Removal {
  server_at: string;
  actor_name: string;
}

const EVENTS = 'issuer_management_events';

/**
 * The items removed one at a time and not put back, by code. An item archived by a reset is not one of them, and a
 * removal made before the last reset no longer counts: that reset put the whole ledger of its time away.
 */
export function removals(store: RentalStore): Map<string, Removal> {
  const found = new Map<string, Removal>();
  if (!hasTable(store, EVENTS)) return found;
  const events = store.all(
    `SELECT action,server_at,after_json FROM ${EVENTS} WHERE action IN ('remove_item','restore_item')
     AND rowid>(SELECT COALESCE(MAX(rowid),0) FROM ${EVENTS} WHERE action IN ('reset','force_reset','force_reset_all')) ORDER BY rowid`,
  );
  for (const e of events) {
    const after = JSON.parse(String(e.after_json)) as { code: string; actor_name: string };
    if (e.action === 'remove_item') found.set(after.code, { server_at: String(e.server_at), actor_name: after.actor_name });
    else found.delete(after.code);
  }
  return found;
}

export class ItemRemoval {
  constructor(private readonly store: RentalStore) {}

  /** Removed items that can be put back, the latest first. */
  list() {
    const removed = removals(this.store);
    const items = this.store
      .all('SELECT code,name,card_kind,item_scope,item_owner,version FROM items WHERE archived_at IS NOT NULL')
      .filter((r) => removed.has(String(r.code)))
      .map((r) => {
        const event = removed.get(String(r.code))!;
        return { code: String(r.code), name: String(r.name), card_kind: String(r.card_kind), item_scope: r.item_scope ?? null, item_owner: r.item_owner ?? null, version: Number(r.version), removed_at: event.server_at, removed_by: event.actor_name };
      })
      .sort((a, b) => b.removed_at.localeCompare(a.removed_at) || a.code.localeCompare(b.code));
    return { items, ledger_generation: this.store.ledgerGeneration() };
  }

  remove(code: string, body: Row, actor: Actor) {
    return this.change('remove_item', code, body, actor);
  }

  restore(code: string, body: Row, actor: Actor) {
    return this.change('restore_item', code, body, actor);
  }

  private change(action: RemovalAction, rawCode: string, body: Row, actor: Actor) {
    const code = itemCode(rawCode);
    const allowed = new Set(['operation_id', 'expected_version', 'ledger_generation']);
    if (Object.keys(body).some((key) => !allowed.has(key))) throw new RentalError(400, '送信できない項目が含まれています。');
    const id = operationUuid(body.operation_id);
    const expected = body.expected_version;
    const generation = body.ledger_generation;
    if (typeof expected !== 'number' || !Number.isSafeInteger(expected) || expected < 0 || typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation < 0) {
      throw new RentalError(400, '表示中の物品と台帳の版を指定してください。');
    }
    const fingerprint = createHash('sha256').update(canonical({ action, code, ...body })).digest('hex');
    const store = this.store;
    return store.transaction(() => {
      store.checkLedgerGeneration(generation);
      const prior = store.get(`SELECT actor_id,after_json FROM ${EVENTS} WHERE id=?`, id);
      if (prior) {
        if (prior.actor_id !== actor.id || (JSON.parse(String(prior.after_json)) as Row).fingerprint !== fingerprint) throw new RentalError(409, '同じ操作の番号で異なる内容は送信できません。', 'conflict');
        return this.answer(code, true);
      }
      if (action === 'remove_item') store.item(code); // 404 for unknown, 410 for items already out of the ledger
      const row = store.get('SELECT * FROM items WHERE code=?', code);
      if (!row) throw new RentalError(404, 'この個体コードは未登録です。', 'not_found');
      if (action === 'restore_item' && (row.archived_at == null || !removals(store).has(code))) throw new RentalError(409, 'この物品は元に戻せません。すでに元に戻したか、台帳のリセットで保管された物品です。再読み込みして確認してください。', 'not_removed');
      if (action === 'remove_item') this.checkRemovable(row, code);
      if (Number(row.version) !== expected) throw new RentalError(409, '物品が先に更新されました。再読み込みしてから、もう一度操作してください。', 'version_conflict');
      const now = utcNow();
      // The planned group stays in the row, so an item put back is as it was.
      store.run('UPDATE items SET archived_at=?,version=version+1 WHERE code=? AND version=?', action === 'remove_item' ? now : null, code, expected);
      store.run(`INSERT INTO ${EVENTS}(id,action,actor_id,server_at,before_json,after_json) VALUES(?,?,?,?,?,?)`, id, action, actor.id, now, canonical([row]), canonical({ code, actor_name: actor.name, fingerprint }));
      return this.answer(code, false);
    });
  }

  /** The same rule as a reset: only an item that is on the shelf, and whose card is not being written. */
  private checkRemovable(row: Row, code: string): void {
    if (row.status === 'review') throw new RentalError(409, '要確認の物品は削除できません。「登録を訂正・取消」で要確認を解除してから削除してください。', 'state_conflict');
    if (row.status !== 'ready' || row.current_loan != null) throw new RentalError(409, '貸出中の物品は削除できません。返却を登録してから削除してください。', 'state_conflict');
    if (hasTable(this.store, 'card_history_locks') && this.store.get('SELECT key FROM card_history_locks WHERE key=?', `code:${code}`)) {
      throw new RentalError(409, 'この物品はカード発行中です。発行が完了してから削除してください。', 'card_busy');
    }
  }

  private answer(code: string, replayed: boolean) {
    const row = this.store.get('SELECT code,name,version,archived_at FROM items WHERE code=?', code)!;
    return { item: { code, name: String(row.name), version: Number(row.version) }, removed: row.archived_at != null, ledger_generation: this.store.ledgerGeneration(), replayed };
  }
}
