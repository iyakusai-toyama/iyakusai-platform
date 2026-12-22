import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { staffRouteAllowed } from '../../src/server/discord-auth/temporary-staff.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp, SESSION_COOKIE } from '../../src/server/http/app.js';
import { CardHistory } from '../../src/server/rental/card-history.js';
import { IssuerManagement } from '../../src/server/rental/issuer-management.js';
import { ItemRemoval } from '../../src/server/rental/item-removal.js';
import { seedRentalDemo } from '../../src/server/rental/seed.js';
import { RentalStore } from '../../src/server/rental/store.js';
import { SupplyStore } from '../../src/server/rental/supplies/store.js';
import { RentalError } from '../../src/server/rental/validate.js';
import { EDITOR_A, EDITOR_C, seedState, TEST_HOST, TEST_PORT, VIEWER_B } from '../helpers.js';
import { ACTOR, metadata } from './helpers.js';

// Removing one item from the ledger and putting it back. Synthetic items and groups only.

const ORIGIN = 'https://app.example.test';
const CODE = 'IY-100001';
const OTHER = 'IY-100002';
const GROUP = '試用 模擬店A';
const COLLEAGUE = { id: 'other', name: '別のスタッフ' };

let dir: string;
let store: RentalStore;
let issuer: IssuerManagement;
let removal: ItemRemoval;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iy-removal-'));
  store = new RentalStore(dir, { demo: true });
  issuer = new IssuerManagement(store, ORIGIN);
  removal = new ItemRemoval(store);
  const group = store.createBorrower(GROUP).borrower;
  store.preassign([CODE, OTHER].map((code) => ({ code, name: `試験用の机 ${code}`, url: `${ORIGIN}/i/${code}`, borrower_id: group.id, borrower_name: GROUP, item_scope: '学内' })), ACTOR, ORIGIN);
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const row = (code = CODE) => store.db.prepare('SELECT * FROM items WHERE code=?').get(code)!;
const events = () => store.db.prepare('SELECT * FROM issuer_management_events ORDER BY rowid').all();
const request = (code = CODE, changes: Record<string, unknown> = {}) => ({ operation_id: randomUUID(), expected_version: Number(row(code).version), ledger_generation: store.ledgerGeneration(), ...changes });
function refused(fn: () => unknown): { status: number; code: string | undefined; message: string } {
  try {
    fn();
  } catch (err) {
    if (err instanceof RentalError) return { status: err.status, code: err.code, message: err.message };
    throw err;
  }
  throw new Error('expected a RentalError');
}
const lend = (code = CODE) => store.submit(metadata({ item_code: code, item_version: Number(row(code).version), borrower: GROUP, photo_skip: true }), [], ACTOR);

describe('removing one item', () => {
  it('takes only that item out of the lists and counts, keeps every record, and says what happened when it is read', () => {
    lend();
    store.submit(metadata({ action: 'return', item_code: CODE, item_version: Number(row().version), borrower: '' }), [], ACTOR);
    const before = row();
    const answer = removal.remove(CODE, request(), ACTOR);
    expect(answer).toMatchObject({ item: { code: CODE, version: Number(before.version) + 1 }, removed: true, replayed: false });

    expect(store.overview().items.map((i) => i.code)).toEqual([OTHER]);
    expect(store.summary().total).toBe(1);
    expect(store.item(OTHER)).toMatchObject({ code: OTHER, status: 'ready' });
    const read = refused(() => store.item(CODE));
    expect(read).toMatchObject({ status: 410, code: 'archived_item' });
    expect(read.message).toContain('削除されています');
    expect(refused(() => store.issuance(CODE)).message).toContain('削除されています');
    expect(refused(() => lend()).message).toContain('削除されています');
    // The loan, the return and the label URL are still there, and the row is only marked.
    expect(store.db.prepare('SELECT count(*) AS n FROM operations WHERE item_code=?').get(CODE)!.n).toBe(2);
    expect(store.db.prepare('SELECT url FROM issuance WHERE code=?').get(CODE)!.url).toBe(`${ORIGIN}/i/${CODE}`);
    expect(row()).toMatchObject({ ...before, version: Number(before.version) + 1, archived_at: expect.any(String) });
  });

  it('records who removed it and what it was, in the same transaction', () => {
    const before = row();
    removal.remove(CODE, request(), ACTOR);
    expect(events()).toHaveLength(1);
    const event = events()[0]!;
    expect(event).toMatchObject({ action: 'remove_item', actor_id: ACTOR.id });
    expect(JSON.parse(String(event.before_json))).toEqual([{ ...before }]);
    expect(JSON.parse(String(event.after_json))).toMatchObject({ code: CODE, actor_name: ACTOR.name });

    store.db.exec("CREATE TRIGGER reject_removal_audit BEFORE INSERT ON issuer_management_events BEGIN SELECT RAISE(FAIL,'test-audit'); END;");
    expect(() => removal.remove(OTHER, request(OTHER), ACTOR)).toThrow();
    expect(store.item(OTHER)).toMatchObject({ code: OTHER });
  });

  it('refuses an item that is out, needs a check, or whose card is being written', () => {
    lend();
    expect(refused(() => removal.remove(CODE, request(), ACTOR))).toMatchObject({ status: 409, code: 'state_conflict', message: expect.stringContaining('返却を登録') });
    store.submit(metadata({ action: 'return', item_code: CODE, item_version: Number(row().version), borrower: '', condition: 'damage', note: '脚の傷' }), [], ACTOR);
    expect(row().status).toBe('review');
    expect(refused(() => removal.remove(CODE, request(), ACTOR))).toMatchObject({ status: 409, code: 'state_conflict', message: expect.stringContaining('要確認') });

    new CardHistory(store);
    store.db.prepare('INSERT INTO card_history_locks(key,operation) VALUES(?,?)').run(`code:${OTHER}`, randomUUID());
    expect(refused(() => removal.remove(OTHER, request(OTHER), ACTOR))).toMatchObject({ status: 409, code: 'card_busy' });
    expect(store.overview().items).toHaveLength(2);
    expect(events()).toHaveLength(0);
  });

  it('refuses a stale version, another ledger, an unknown item and a malformed request', () => {
    expect(refused(() => removal.remove(CODE, request(CODE, { expected_version: Number(row().version) - 1 }), ACTOR))).toMatchObject({ status: 409, code: 'version_conflict' });
    expect(refused(() => removal.remove(CODE, request(CODE, { ledger_generation: store.ledgerGeneration() + 1 }), ACTOR))).toMatchObject({ status: 409, code: 'ledger_reset' });
    expect(refused(() => removal.remove('IY-999999', { ...request(), expected_version: 0 }, ACTOR)).status).toBe(404);
    for (const bad of [{ operation_id: 'x' }, { expected_version: '0' }, { expected_version: -1 }, { ledger_generation: null }, { archived_at: 'now' }]) {
      expect(refused(() => removal.remove(CODE, request(CODE, bad), ACTOR)).status).toBe(400);
    }
    expect(events()).toHaveLength(0);
  });

  it('answers the same request again once, and refuses its number for something else', () => {
    const body = request();
    removal.remove(CODE, body, ACTOR);
    expect(removal.remove(CODE, body, ACTOR)).toMatchObject({ removed: true, replayed: true });
    expect(events()).toHaveLength(1);
    expect(refused(() => removal.remove(CODE, body, COLLEAGUE))).toMatchObject({ status: 409, code: 'conflict' });
    expect(refused(() => removal.remove(OTHER, { ...body, expected_version: Number(row(OTHER).version) }, ACTOR))).toMatchObject({ status: 409, code: 'conflict' });
    // A second removal with a new number finds the item already gone.
    expect(refused(() => removal.remove(CODE, request(), ACTOR)).status).toBe(410);
  });

  it('never gives the number to another item', () => {
    removal.remove(OTHER, request(OTHER), ACTOR);
    expect(issuer.snapshot().reserved_through).toBe(100002);
    const group = store.borrowerGroups()[0]!;
    expect(refused(() => issuer.preview({ mode: 'overwrite', items: [{ code: OTHER, name: '別の物品', url: `${ORIGIN}/i/${OTHER}`, borrower_name: GROUP }] }, ACTOR, true))).toMatchObject({ status: 409, code: 'archived_code' });
    expect(refused(() => store.preassign([{ code: OTHER, name: '別の物品', url: `${ORIGIN}/i/${OTHER}`, borrower_id: group.id, borrower_name: GROUP }], ACTOR, ORIGIN)).status).toBeGreaterThanOrEqual(400);
    expect(row(OTHER).archived_at).not.toBeNull();
  });
});

describe('putting a removed item back', () => {
  it('lists the removed items and restores one as it was, with its planned group', () => {
    const before = row();
    removal.remove(CODE, request(), ACTOR);
    expect(removal.list()).toMatchObject({ ledger_generation: 0, items: [{ code: CODE, name: before.name, item_scope: '学内', removed_by: ACTOR.name, version: Number(before.version) + 1 }] });
    const body = request();
    expect(removal.restore(CODE, body, COLLEAGUE)).toMatchObject({ removed: false, replayed: false });
    expect(removal.restore(CODE, body, COLLEAGUE)).toMatchObject({ removed: false, replayed: true });
    expect(row()).toEqual({ ...before, version: Number(before.version) + 2 });
    expect(store.item(CODE)).toMatchObject({ planned_borrower_name: GROUP, planned_state: 'pending' });
    expect(removal.list().items).toEqual([]);
    expect(events().map((e) => e.action)).toEqual(['remove_item', 'restore_item']);
    // It can be lent again, and removed again.
    lend();
    expect(row().status).toBe('loaned');
  });

  it('reopens an existing ledger with its removed items', () => {
    removal.remove(CODE, request(), ACTOR);
    const reopened = new RentalStore(dir, { demo: true });
    try {
      expect(new ItemRemoval(reopened).list().items.map((i) => i.code)).toEqual([CODE]);
      expect(refused(() => reopened.item(CODE)).message).toContain('削除されています');
    } finally {
      reopened.close();
    }
  });

  it('refuses an item that is in the ledger, and every item put away by a reset', () => {
    expect(refused(() => removal.restore(CODE, request(), ACTOR))).toMatchObject({ status: 409, code: 'not_removed' });
    removal.remove(CODE, request(), ACTOR);
    const preview = issuer.preview({ mode: 'reset' }, ACTOR, true);
    issuer.apply({ token: preview.token, confirmation: '物品台帳をリセット' }, ACTOR, true);
    expect(removal.list().items).toEqual([]);
    for (const code of [CODE, OTHER]) {
      expect(refused(() => removal.restore(code, request(code), ACTOR))).toMatchObject({ status: 409, code: 'not_removed' });
      expect(refused(() => store.item(code)).message).toContain('リセット前の台帳');
    }
  });
});

describe('counted supplies', () => {
  let supplies: SupplyStore;
  beforeEach(() => { supplies = new SupplyStore(store); });
  const item = (name: string, stock = 0) => supplies.createItem({ name, unit: '個', kind: 'lend', initial_on_hand: stock }, ACTOR);
  const version = (id: string) => Number(store.db.prepare('SELECT version FROM supply_items WHERE id=?').get(id)!.version);

  it('removes an empty item, lists it as removed, and puts it back', () => {
    const cone = item('試験 コーン');
    expect(refused(() => supplies.updateItem(item('試験 在庫あり', 2).id, { archived: true, expected_version: 1 }, ACTOR))).toMatchObject({ status: 409, code: 'not_empty', message: expect.stringContaining('在庫を補正') });
    supplies.updateItem(cone.id, { archived: true, expected_version: version(cone.id) }, ACTOR);
    expect(supplies.snapshot().items.some((i) => i.id === cone.id)).toBe(false);
    expect(supplies.snapshot().archived_items).toEqual([expect.objectContaining({ id: cone.id, name: '試験 コーン', archived_by: ACTOR.name })]);
    expect(refused(() => supplies.updateItem(cone.id, { name: '試験 別名', expected_version: version(cone.id) }, ACTOR)).status).toBe(404);
    expect(refused(() => supplies.updateItem(cone.id, { archived: false, expected_version: version(cone.id) - 1 }, ACTOR))).toMatchObject({ status: 409, code: 'version_conflict' });
    supplies.updateItem(cone.id, { archived: false, expected_version: version(cone.id) }, COLLEAGUE);
    expect(supplies.snapshot().items.some((i) => i.id === cone.id)).toBe(true);
    expect(supplies.snapshot().archived_items).toEqual([]);
  });

  it('refuses to put an item back while another one has its name, unless it comes back under a new name', () => {
    const cone = item('試験 コーン');
    supplies.updateItem(cone.id, { archived: true, expected_version: version(cone.id) }, ACTOR);
    item('試験 コーン');
    expect(refused(() => supplies.updateItem(cone.id, { archived: false, expected_version: version(cone.id) }, ACTOR))).toMatchObject({ status: 409, code: 'duplicate_name' });
    expect(supplies.updateItem(cone.id, { archived: false, name: '試験 コーン（旧）', expected_version: version(cone.id) }, ACTOR).name).toBe('試験 コーン（旧）');
  });

  it('leaves removed cards and items out of the list of missing attachments', () => {
    const attachment = supplies.createAttachment({ owner_kind: 'card', owner_key: CODE, name: '試験 脚カバー', expected: 4 }, ACTOR);
    supplies.recordCheck({ id: randomUUID(), owner_kind: 'card', owner_key: CODE, phase: 'check', units: 1, lines: [{ attachment_id: attachment.id, found: 3, note: '' }] }, ACTOR);
    expect(supplies.shortages()).toHaveLength(1);
    removal.remove(CODE, request(), ACTOR);
    expect(supplies.shortages()).toEqual([]);
    removal.restore(CODE, request(), ACTOR);
    expect(supplies.shortages()).toHaveLength(1);
  });
});

describe('over HTTP', () => {
  let app: FastifyInstance;
  let http: RentalStore;
  let httpDir: string;
  beforeEach(async () => {
    httpDir = mkdtempSync(path.join(tmpdir(), 'iy-removal-http-'));
    http = new RentalStore(httpDir, { demo: true });
    seedRentalDemo(http);
    app = await buildApp({ store: new StateStore(await seedState(), null), listenPort: TEST_PORT, rental: { store: http, itemOrigin: null, webDir: null } });
  });
  afterEach(async () => {
    await app.close();
    http.close();
    rmSync(httpDir, { recursive: true, force: true });
  });
  async function call(url: string, user: string | null, body?: unknown, origin = `http://${TEST_HOST}`) {
    const res = await app.inject({
      method: body === undefined ? 'GET' : 'POST',
      url: `/api/rental${url}`,
      headers: { host: TEST_HOST, ...(user ? { cookie: `${SESSION_COOKIE}=${user}` } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json', origin }) },
      ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { status: res.statusCode, json: res.json() as any };
  }
  const readyCode = () => String(http.db.prepare("SELECT code FROM items WHERE status='ready' AND current_loan IS NULL AND archived_at IS NULL ORDER BY code LIMIT 1").get()!.code);
  const body = (code: string) => ({ operation_id: randomUUID(), expected_version: Number(http.db.prepare('SELECT version FROM items WHERE code=?').get(code)!.version), ledger_generation: http.ledgerGeneration() });

  it('needs the permission that registers items, on the server', async () => {
    const code = readyCode();
    expect((await call('/me', EDITOR_A)).json).toMatchObject({ can_remove_items: true, capabilities: expect.arrayContaining(['item_removal_v1']) });
    expect((await call('/me', EDITOR_C)).json.can_remove_items).toBe(false);
    for (const [user, status] of [[EDITOR_C, 403], [VIEWER_B, 403], [null, 401]] as const) {
      expect((await call(`/items/${code}/removal`, user, body(code))).status).toBe(status);
      expect((await call(`/items/${code}/restore`, user, body(code))).status).toBe(status);
      expect((await call('/removed-items', user)).status).toBe(status);
    }
    expect((await call(`/items/${code}/removal`, EDITOR_A, body(code), 'https://evil.example.test')).status).toBe(403);
    expect(http.item(code)).toMatchObject({ code });
  });

  it('removes and restores an item, and lists it in between', async () => {
    const code = readyCode();
    expect(await call(`/items/${code}/removal`, EDITOR_A, body(code))).toMatchObject({ status: 200, json: { removed: true } });
    expect((await call('/overview', EDITOR_C)).json.items.some((i: { code: string }) => i.code === code)).toBe(false);
    expect((await call(`/items/${code}`, EDITOR_C))).toMatchObject({ status: 410, json: { code: 'archived_item' } });
    expect((await call('/removed-items', EDITOR_A)).json.items.map((i: { code: string }) => i.code)).toEqual([code]);
    expect(await call(`/items/${code}/restore`, EDITOR_A, body(code))).toMatchObject({ status: 200, json: { removed: false } });
    expect((await call(`/items/${code}`, EDITOR_C)).status).toBe(200);
  });

  it('is not on the list of routes temporary staff may call', () => {
    expect(staffRouteAllowed('GET', '/api/rental/removed-items')).toBe(false);
    expect(staffRouteAllowed('POST', '/api/rental/items/:code/removal')).toBe(false);
    expect(staffRouteAllowed('POST', '/api/rental/items/:code/restore')).toBe(false);
  });
});
