import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { OperationCorrections } from '../../src/server/rental/corrections.js';
import { ItemEditor } from '../../src/server/rental/item-editor.js';
import { ACTOR, demoStore, metadata, statusOf } from './helpers.js';

// Undoing a registration made by mistake and clearing 要確認: the reason is optional, only the latest one can be undone,
// and the whole history of an item is read.

const CODE = 'IY-000123';
let ctx: ReturnType<typeof demoStore>;
let corrections: OperationCorrections;
const version = () => ctx.store.item(CODE).version;
const submit = (changes: Record<string, unknown>) => {
  const meta = metadata({ item_code: CODE, item_version: version(), ...changes });
  ctx.store.submit(meta, [], ACTOR);
  return String(meta.operation_id);
};
const request = (kind: string, target: string | null, extra: Record<string, unknown> = {}) => ({
  correction_id: randomUUID(), kind, target_operation_id: target, expected_version: version(), ledger_generation: ctx.store.ledgerGeneration(), ...extra,
});

beforeEach(() => {
  ctx = demoStore();
  corrections = new OperationCorrections(ctx.store);
});
afterEach(() => ctx.cleanup());

describe('corrections of a card', () => {
  it('undoes the latest registration without a reason, and not an older one', () => {
    const loan = submit({});
    const check = submit({ action: 'check', borrower: '' });
    expect(statusOf(() => corrections.apply(CODE, request('void', loan), ACTOR))).toBe(409);
    corrections.apply(CODE, request('void', check), ACTOR);
    const undone = corrections.apply(CODE, request('void', loan, { reason: '' }), ACTOR);
    expect(undone.item.status).toBe('ready');
    expect(undone.corrections).toMatchObject([{ kind: 'void', reason: '', actor_name: ACTOR.name }, { kind: 'void', reason: '' }]);
  });

  it('clears 要確認 with or without a note of what was checked', () => {
    submit({});
    submit({ action: 'return', borrower: '', condition: 'damage', note: '脚の傷' });
    expect(ctx.store.item(CODE).status).toBe('review');
    expect(corrections.apply(CODE, request('release', null), ACTOR).item.status).toBe('ready');
    submit({});
    submit({ action: 'return', borrower: '', condition: 'damage', note: '脚の傷' });
    expect(corrections.apply(CODE, request('release', null, { reason: '清掃済み' }), ACTOR).corrections[0]).toMatchObject({ kind: 'release', reason: '清掃済み' });
  });

  it('says that a reason is too long instead of cutting it', () => {
    const loan = submit({});
    expect(statusOf(() => corrections.apply(CODE, request('void', loan, { reason: 'あ'.repeat(10_001) }), ACTOR))).toBe(400);
    const long = 'あ'.repeat(10_000);
    expect(corrections.apply(CODE, request('void', loan, { reason: long }), ACTOR).corrections[0]!.reason).toBe(long);
  });

  it('reads every registration, correction and edit of an item', () => {
    for (let n = 0; n < 25; n += 1) corrections.apply(CODE, request('void', submit({})), ACTOR);
    const seen = corrections.snapshot(CODE);
    expect(seen.operations).toHaveLength(25);
    expect(seen.corrections).toHaveLength(25);
    const editor = new ItemEditor(ctx.store);
    for (let n = 0; n < 25; n += 1) editor.update(CODE, { operation_id: randomUUID(), expected_version: version(), ledger_generation: ctx.store.ledgerGeneration(), name: `試験 ${n}`, item_scope: '学内', item_owner: '' }, ACTOR);
    expect(editor.snapshot(CODE).history).toHaveLength(25);
  });
});
