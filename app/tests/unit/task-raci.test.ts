import { describe, expect, it } from 'vitest';
import { personLoads, personTasks } from '../../src/client/components/tasks/people.js';
import {
  changedRoles,
  departmentLetters,
  hasRaci,
  involves,
  ME_ACCOUNTABLE,
  ME_CONSULTED_INFORMED,
  newPeople,
  parseRaciKey,
  personLetters,
  raciDraftOf,
  raciKey,
  raciPeople,
  refName,
  roleText,
} from '../../src/client/components/tasks/raci.js';
import { openingView } from '../../src/client/components/tasks/tree.js';
import { TASK_FIELD_LABELS, type RaciEntry, type TaskMember, type TaskRaci, type TaskView } from '../../src/shared/tasks.js';

// RACI (2026-12-14): what the screens compute from the loaded tasks. Synthetic names only.

const TODAY = '2026-12-14';
const person = (id: string, displayName: string, active = true): RaciEntry => ({ kind: 'person', id, displayName, active });
const dept = (key: string, label: string): RaciEntry => ({ kind: 'department', key, label });
const raci = (r: Partial<TaskRaci> = {}): TaskRaci => ({ accountable: [], consulted: [], informed: [], ...r });
const task = (id: string, extra: Partial<TaskView> = {}): TaskView =>
  ({ id, title: id, status: 'todo', deadline: null, assigneeId: null, assignee: null, helperIds: [], helpers: [], tags: [], raci: raci(), ...extra }) as TaskView;
const member = (userId: string, displayName: string, active = true): TaskMember => ({ userId, displayName, role: 'editor', active });

describe('RACI on the task screens', () => {
  it('is offered only when the Task API sends it', () => {
    expect(hasRaci([task('t1')])).toBe(true);
    expect(hasRaci([{ ...task('t1'), raci: undefined }])).toBe(false);
    expect(hasRaci([])).toBe(false);
  });

  it('names the history fields with their letters', () => {
    expect([TASK_FIELD_LABELS.accountable, TASK_FIELD_LABELS.consulted, TASK_FIELD_LABELS.informed]).toEqual(['承認（A）', '相談（C）', '報告（I）']);
  });

  it('turns entries into select values and back', () => {
    expect(raciKey({ kind: 'person', id: 'discord-1' })).toBe('p:discord-1');
    expect(raciKey({ kind: 'department', key: 'kaikei' })).toBe('d:kaikei');
    expect(parseRaciKey('p:discord-1')).toEqual({ kind: 'person', id: 'discord-1' });
    expect(parseRaciKey('d:kaikei')).toEqual({ kind: 'department', key: 'kaikei' });
    expect([parseRaciKey(''), parseRaciKey('p:'), parseRaciKey('x:1')]).toEqual([null, null, null]);
  });

  it('sends only the roles that changed, and names the people newly put on a role', () => {
    const t = task('t1', { raci: raci({ consulted: [person('u-a', 'A'), dept('kaikei', '会計課')], informed: [person('u-b', 'B')] }) });
    const draft = raciDraftOf(t);
    expect(changedRoles(draft, t)).toEqual([]);
    const next = { ...draft, accountable: [{ kind: 'person' as const, id: 'u-c' }], informed: [{ kind: 'person' as const, id: 'u-b' }, { kind: 'person' as const, id: 'u-me' }] };
    expect(changedRoles(next, t)).toEqual(['accountable', 'informed']);
    expect(newPeople(next, t, 'u-me')).toEqual(['u-c']);                     // not yourself, not someone already on it
    expect(newPeople({ ...draft, consulted: [{ kind: 'department', key: 'koho' }] }, t, null)).toEqual([]); // departments are not told
    // The same entries in another order are a change (the order is kept).
    expect(changedRoles({ ...draft, consulted: [...draft.consulted].reverse() }, t)).toEqual(['consulted']);
  });

  it('names an entry from the members, the departments, or what the task already shows', () => {
    const known = [person('u-gone', '旧委員'), dept('old', '旧部')];
    const members = [member('u-a', '委員 A')];
    const departments = [{ key: 'kaikei', label: '会計課' }];
    expect(refName({ kind: 'person', id: 'u-a' }, members, departments, known)).toBe('委員 A');
    expect(refName({ kind: 'person', id: 'u-gone' }, members, departments, known)).toBe('旧委員');
    expect(refName({ kind: 'department', key: 'kaikei' }, members, departments, known)).toBe('会計課');
    expect(refName({ kind: 'department', key: 'old' }, members, departments, known)).toBe('旧部');
    expect(refName({ kind: 'person', id: 'u-x' }, members, departments, known)).toBe('u-x');
    expect(roleText(task('t', { raci: raci({ consulted: [person('u-a', '委員 A'), dept('kaikei', '会計課')] }) }), 'consulted')).toBe('委員 A、会計課');
  });

  it('filters the tasks this person approves, or is consulted on or informed of, as a person only', () => {
    const mine = task('t1', { raci: raci({ accountable: [person('u-me', '自分')] }) });
    const told = task('t2', { raci: raci({ informed: [person('u-me', '自分')] }) });
    const viaDepartment = task('t3', { raci: raci({ accountable: [dept('kaikei', '会計課')] }) });
    const rows = [mine, told, viaDepartment];
    expect(rows.filter((t) => involves(t, ME_ACCOUNTABLE, 'u-me')).map((t) => t.id)).toEqual(['t1']);
    expect(rows.filter((t) => involves(t, ME_CONSULTED_INFORMED, 'u-me')).map((t) => t.id)).toEqual(['t2']);
    expect(involves(mine, ME_ACCOUNTABLE, null)).toBe(false);
  });

  it('gives the letters of the RACI table for departments and people', () => {
    const t = task('t1', {
      tags: ['kaikei', 'shogai'],
      assigneeId: 'u-a',
      assignee: { id: 'u-a', displayName: '委員 A', active: true },
      helperIds: ['u-b'],
      helpers: [{ id: 'u-b', displayName: '委員 B', active: true }],
      raci: raci({ accountable: [person('u-a', '委員 A')], consulted: [dept('kaikei', '会計課'), person('u-c', '委員 C')], informed: [dept('yakuin', '役員会')] }),
    });
    expect(departmentLetters(t, 'kaikei')).toEqual(['R', 'C']);
    expect(departmentLetters(t, 'shogai')).toEqual(['R']);
    expect(departmentLetters(t, 'yakuin')).toEqual(['I']);
    expect(departmentLetters(t, 'koho')).toEqual([]);
    expect(personLetters(t, 'u-a')).toEqual(['R', 'A']);                        // A/R
    expect(personLetters(t, 'u-b')).toEqual(['R補']);
    expect(personLetters(t, 'u-c')).toEqual(['C']);
    expect(raciPeople([t]).map((p) => p.name)).toEqual(['委員 A', '委員 B', '委員 C']);
  });

  it('opens the RACI table again from this browser, and the list from a filtered link', () => {
    expect(openingView('raci', false)).toBe('raci');
    expect(openingView('raci', true)).toBe('list');
  });
});

describe('RACI in the people view', () => {
  it('counts open tasks approved, consulted on and informed of, apart from the load', () => {
    const tasks = [
      task('t1', { assigneeId: 'u-a', assignee: { id: 'u-a', displayName: '委員 A', active: true }, raci: raci({ accountable: [person('u-a', '委員 A')], consulted: [person('u-b', '委員 B')] }) }),
      task('t2', { raci: raci({ informed: [person('u-b', '委員 B'), dept('kaikei', '会計課')] }), deadline: '2026-12-10' }),
      task('t3', { status: 'done', raci: raci({ accountable: [person('u-b', '委員 B')] }) }),   // completed: not counted
      task('t4', { raci: raci({ consulted: [person('u-gone', '旧委員', false)] }) }),
    ];
    const roster = [member('u-a', '委員 A'), member('u-b', '委員 B')];
    const people = personLoads(tasks, roster, TODAY);
    expect(people.find((p) => p.id === 'u-a')).toMatchObject({ lead: 1, load: 1, accountable: 1, consulted: 0, informed: 0 });
    expect(people.find((p) => p.id === 'u-b')).toMatchObject({ lead: 0, load: 0, overdue: 0, accountable: 0, consulted: 1, informed: 1 });
    expect(people.find((p) => p.id === 'u-gone')).toMatchObject({ active: false, load: 0, consulted: 1 });
    const lists = personTasks(tasks, 'u-b');
    expect([lists.accountable, lists.consulted, lists.informed].map((l) => l.map((t) => t.id))).toEqual([[], ['t1'], ['t2']]);
  });
});
