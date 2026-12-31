import { describe, expect, it } from 'vitest';
import { carry, choose, decisionsOf, draftOf, missingOf, partsOf, type Draft } from '../../src/client/components/books/backup/choices.js';
import type { BackupPlan, BackupRowView, BackupTxView } from '../../src/shared/books-backup.js';

// What is chosen on 控えの取り込み (2026-12-26): what stays when the 控え is read again, and what is sent. Synthetic rows.

const tx = (number: string): BackupTxView => ({ id: `id-${number}`, number, date: '2026-12-09', amountYen: 1_200, title: '現金・雑費', counterparty: '', memo: '合成', sourceLabel: '手で記帳' });
const row = (number: string, over: Partial<BackupRowView> = {}): BackupRowView => ({
  number,
  sheetRow: 3,
  written: { date: '2026-12-10', way: '出金', account: '現金', category: '雑費', amount: 1_200, memo: '合成', counterparty: '', settles: '', accrualDate: '', receipt: '', writer: '合成 記帳' },
  state: 'ready',
  selected: (over.state ?? 'ready') === 'ready',
  what: '新しい取引として登録します。',
  message: null,
  notes: [],
  go: null,
  choices: ['import', 'same', 'skip'],
  similar: [],
  witness: 'none',
  done: null,
  ...over,
});
const plan = (...rows: BackupRowView[]): BackupPlan => ({ fiscalYear: 2026, url: '', readAt: '', token: '', rows, notes: [], people: [], checkYen: 100_000 });
const draft = (choice: Draft['choice'], over: Partial<Draft> = {}): Draft => ({ choice, tx: '', witnessId: '', reason: '', ...over });
const similar = (...numbers: string[]) => row('H-001', { state: 'similar', message: '近い取引があります', similar: numbers.map(tx) });

describe('the 控え read again', () => {
  it('keeps what was chosen for a row that is as it was', () => {
    const d = { 'H-001': draft('skip', { reason: '合成の理由' }), 'H-002': draft('import', { witnessId: 'u-1' }) };
    const p = plan(row('H-001'), row('H-002', { witness: 'optional' }));
    expect(carry(p, d, structuredClone(p))).toEqual(d);
  });

  it('has a row looked at again when another transaction came near it', () => {
    const next = carry(plan(similar('T-1')), { 'H-001': draft('import') }, plan(similar('T-1', 'T-2')));
    expect(draftOf(next, similar('T-1', 'T-2')).choice).toBe('');
    // And one that fits now is not put in in place of what was chosen for it.
    expect(draftOf(carry(plan(similar('T-1')), { 'H-001': draft('same', { tx: 'T-1' }) }, plan(row('H-001'))), row('H-001')).choice).toBe('');
  });

  it('leaves for later what was left for later, though it fits now', () => {
    const before = plan(similar('T-1'));
    expect(draftOf(carry(before, { 'H-001': draft('') }, plan(row('H-001'))), row('H-001')).choice).toBe('');
  });

  it('starts afresh with a row that was put right on the sheet, and with one that is new', () => {
    const wrong = row('H-001', { state: 'fix', choices: ['same', 'skip'], written: { ...row('H-001').written, category: '' } });
    const next = plan(row('H-001'), row('H-002'));
    const d = carry(plan(wrong), { 'H-001': draft('skip', { reason: '合成の理由' }) }, next);
    expect(next.rows.map((r) => draftOf(d, r).choice)).toEqual(['import', 'import']);
  });
});

describe('what is sent', () => {
  it('is only what the row has as a choice', () => {
    const closed = row('H-001', { state: 'fix', selected: false, choices: ['same', 'skip'] });
    const twice = row('H-002', { state: 'fix', selected: false, choices: [] });
    const p = plan(closed, twice, twice);
    const d = { 'H-001': draft('import'), 'H-002': draft('skip', { reason: '合成の理由' }) };
    expect(decisionsOf(p, d)).toEqual([]);
    expect(missingOf(p, d)).toEqual([]);
    expect(draftOf(d, closed).choice).toBe('');
  });

  it('carries what the choice needs, and nothing of the others', () => {
    const p = plan(row('H-001', { witness: 'optional' }), row('H-002'), row('H-003'), row('H-004', { state: 'changed', selected: false, choices: ['keep'] }), row('H-005', { state: 'similar', selected: false }));
    const all = { tx: ' T-9 ', witnessId: 'u-1', reason: ' 合成の理由 ' };
    expect(decisionsOf(p, { 'H-001': draft('import', all), 'H-002': draft('same', all), 'H-003': draft('skip', all), 'H-004': draft('keep', all) })).toEqual([
      { number: 'H-001', choice: 'import', witnessId: 'u-1' },
      { number: 'H-002', choice: 'same', tx: 'T-9' },
      { number: 'H-003', choice: 'skip', reason: '合成の理由' },
      { number: 'H-004', choice: 'keep' },
    ]);
  });

  it('says what a choice still needs', () => {
    const p = plan(row('H-001', { witness: 'optional' }), row('H-002'), row('H-003'));
    const d = { 'H-002': draft('same'), 'H-003': draft('skip', { reason: ' ' }) };
    expect(missingOf(p, d).map((m) => [m.number, m.field])).toEqual([['H-002', 'tx']]);
    // The one who watched and the reason are optional: sent as they are, empty or not at all.
    expect(decisionsOf(p, { ...d, 'H-002': draft('same', { tx: 'T-1' }) })).toEqual([{ number: 'H-001', choice: 'import' }, { number: 'H-002', choice: 'same', tx: 'T-1' }, { number: 'H-003', choice: 'skip', reason: '' }]);
  });
});

it('offers the one transaction it may be at once, and never picks of two', () => {
  expect(choose(draft(''), similar('T-1'), 'same').tx).toBe('T-1');
  expect(choose(draft(''), similar('T-1', 'T-2'), 'same').tx).toBe('');
});

it('puts first what a person looks at', () => {
  const parts = partsOf(plan(row('H-001'), row('H-002', { state: 'taken' }), similar('T-1'), row('H-004', { state: 'skipped' })));
  expect([parts.look, parts.ready, parts.done].map((p) => p.map((r) => r.state))).toEqual([['similar'], ['ready'], ['taken', 'skipped']]);
});
