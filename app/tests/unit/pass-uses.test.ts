import { describe, expect, it } from 'vitest';
import { initialValues, type FillValues } from '../../src/client/components/print/fill.js';
import { EMPTY_ROW, maxRows, reportsLeft, reportsProblem, undoRows, withReports, withRows } from '../../src/client/components/print/fillRows.js';
import { choose, chosenOf, inputOf, newUse, peopleOf, placeOf, typedOf } from '../../src/client/components/pass/passForm.js';
import { parseFill } from '../../src/server/print-forms/fill.js';
import { parsePassRoute, passHref, passRouteOfForm, passUseProblem, shiftMonth, type PassUse } from '../../src/shared/pass-uses.js';

// 白パス (2026-12-28, docs/pass-uses.md): the addresses, the user of a report, and the reports set on the form.

describe('the addresses', () => {
  it('say the month and whether its report is being made; anything else is this month', () => {
    for (const hash of ['#/pass', '#/pass/2026-12', '#/pass/2026-12/report', '#/pass/application']) expect(passHref(parsePassRoute(hash.split('/').slice(2)))).toBe(hash);
    expect(parsePassRoute(['2026-13', 'report'])).toEqual({ month: null, form: null });
    expect(parsePassRoute(['report'])).toEqual({ month: null, form: null });
    // Where 印刷 had the two forms: the application opens itself, the report opens the screen its month is chosen on.
    expect(passHref(passRouteOfForm('white-pass'))).toBe('#/pass/application');
    expect(passHref(passRouteOfForm('white-pass-report'))).toBe('#/pass');
    expect([shiftMonth('2026-12', 1), shiftMonth('2027-01', -1)]).toEqual(['2027-01', '2026-12']);
  });
});

const ME = { name: '合成 一郎', studentId: '10000001', departments: ['総務部'] };
const MEMBERS = [{ name: '合成 花子', studentId: '100A0003', departments: ['内務部'] }, ME, { name: '合成 未登録', studentId: null, departments: [] }];

describe('the user of a report', () => {
  it('is the person themselves to begin with, also when the list of members is not there', () => {
    expect(peopleOf(MEMBERS, ME)).toBe(MEMBERS);
    expect(peopleOf([], ME)).toEqual([ME]);
    const typed = newUse('2026-12-28', ME, 'token');
    expect(typed).toMatchObject({ date: '2026-12-28', number: '10000001', name: '合成 一郎', count: '1' });
    expect(chosenOf(MEMBERS, typed)).toBe(placeOf(MEMBERS, ME));
    expect(chosenOf(MEMBERS, newUse('2026-12-28', null, 'token'))).toBeNull();
  });

  it('can be another member, whose name goes when someone else is typed', () => {
    const mine = newUse('2026-12-28', ME, 'token');
    const hanako = { ...mine, ...choose(MEMBERS, mine, 0) };
    expect(hanako).toMatchObject({ number: '100A0003', name: '合成 花子', group: '' });
    const other = { ...hanako, ...choose(MEMBERS, hanako, 'other') };
    expect(other).toMatchObject({ number: '', name: '', other: true });
    // The entries stay open while what is typed happens to be a member's name.
    expect(chosenOf(MEMBERS, { ...other, name: '合成 未登録' })).toBe('other');
    expect(chosenOf(MEMBERS, { ...other, ...choose(MEMBERS, other, 2) })).toBe(2);
  });

  it('of a saved report is found again: a member, or someone with a 所属', () => {
    const use: PassUse = { id: 'pu_0123456789abcdef', version: 3, date: '2026-12-28', start: '09:00', end: '12:30', number: '100A0003', name: '合成 花子', group: '', purpose: '搬入', count: 2, reportedBy: '合成 一郎', edited: null };
    expect(chosenOf(MEMBERS, typedOf(use))).toBe(0);
    expect(chosenOf(MEMBERS, typedOf({ ...use, number: '', name: '合成 太郎', group: '見本音響' }))).toBe('other');
    expect(chosenOf(MEMBERS, typedOf({ ...use, number: '10000099', name: '合成 未登録' }))).toBe(2);
    expect(typedOf(use).version).toBe(3);
    expect(inputOf(typedOf(use))).toEqual({ date: '2026-12-28', start: '09:00', end: '12:30', number: '100A0003', name: '合成 花子', group: '', purpose: '搬入', count: 2 });
  });

  it('and the number of passes are asked for', () => {
    const typed = { ...newUse('2026-12-28', ME, 'token'), start: '09:00', end: '12:30', purpose: '搬入' };
    expect(passUseProblem(inputOf(typed), '2026-12-28')).toBeNull();
    for (const count of ['', '0', '1.5', '-1', '100', '二']) expect(passUseProblem(inputOf({ ...typed, count }), '2026-12-28')?.field).toBe('count');
    expect(passUseProblem(inputOf({ ...typed, number: ' ' }), '2026-12-28')?.field).toBe('number');
    expect(passUseProblem(inputOf({ ...typed, number: '', group: '見本音響' }), '2026-12-28')).toBeNull();
    expect(passUseProblem(inputOf(typed), '2026-12-27')?.field).toBe('date');
  });
});

describe('the reports on the form', () => {
  const box = [400, 10, 20, 14];
  const LIST = parseFill({ fields: [{ id: 'org', label: '団体名', type: 'text', page: 1, box: [100, 30, 100, 14] }], lines: { label: '使った記録', page: 1, top: 200, row: 20, rows: 3, reiwa: box, month: box, date: [50, 30], weekday: [80, 20], start: [100, 30], end: [140, 30], person: [180, 100], reason: [290, 100], count: [400, 30], total: box } })!;
  const blank = (): FillValues => initialValues(LIST, { today: '2026-12-28', me: '合成 一郎' });
  const use = (n: number, date: string, more: Partial<PassUse> = {}): PassUse => ({ id: `pu_${String(n).padStart(16, '0')}`, version: 1, date, start: '09:00', end: '12:30', number: '10000001', name: '合成 一郎', group: '', purpose: '搬入', count: 1, reportedBy: '合成 一郎', edited: null, ...more });
  const USES = [use(1, '2026-12-05', { count: 2 }), use(2, '2026-12-20', { number: '', name: '合成 太郎', group: '見本音響' })];

  it('are lines among the others, in the order of the days', () => {
    const typed = withRows(LIST, blank(), [{ ...EMPTY_ROW, date: '2026-12-10', name: '合成 花子' }, EMPTY_ROW]);
    expect(reportsLeft(typed, USES)).toEqual(USES);
    const all = withReports(LIST, typed, USES);
    expect(all.rows.map((r) => [r.date, r.name, r.group, r.count])).toEqual([['2026-12-05', '合成 一郎', '', '2'], ['2026-12-10', '合成 花子', '', ''], ['2026-12-20', '合成 太郎', '見本音響', '1']]);
    expect(reportsLeft(all, USES)).toEqual([]);
    expect(undoRows(all, typed, all)).toEqual(typed);
  });

  it('that came since are the only ones left; a line taken away does not come back by itself, all of them do', () => {
    const all = withReports(LIST, blank(), USES);
    const one = withRows(LIST, all, all.rows.slice(1));
    expect(reportsLeft(one, [...USES, use(3, '2026-12-28')]).map((u) => u.date)).toEqual(['2026-12-28']);
    expect(reportsLeft(withRows(LIST, all, []), USES)).toEqual(USES);
  });

  it('are not mixed with another month, nor more than the form takes', () => {
    const november = withRows(LIST, blank(), [{ ...EMPTY_ROW, date: '2026-11-30' }]);
    expect(reportsProblem(LIST, november, USES)).toContain('11 月分');
    expect(reportsProblem(LIST, november, [])).toBeNull();
    expect(reportsProblem(LIST, blank(), USES)).toBeNull();
    const many = Array.from({ length: maxRows(LIST) + 1 }, (_, i) => use(i, '2026-12-05'));
    expect(reportsProblem(LIST, blank(), many)).toContain(`${maxRows(LIST)} 行まで`);
  });
});
