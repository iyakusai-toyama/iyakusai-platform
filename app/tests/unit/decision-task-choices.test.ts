import { describe, expect, it } from 'vitest';
import { matchTasks, taskOfNumber, type TaskChoice } from '../../src/client/components/decisions/taskChoices.js';
import { opensMine } from '../../src/client/components/tasks/tree.js';
import { DECISION_TASK_ID, decisionTaskId } from '../../src/shared/decisions.js';

const task = (id: string, title: string, over: Partial<TaskChoice> = {}): TaskChoice => ({ id, title, status: 'todo', updatedAt: '2026-12-01T00:00:00.000Z', assignee: null, tagLabels: [], ...over });
const TASKS = [
  task('task-1', '会場の図面を直す', { status: 'done', updatedAt: '2026-12-20T00:00:00.000Z' }),
  task('task-12', 'シフト表の素案', { assignee: { id: 'u1', displayName: '合成 花子', active: true } }),
  task('task-120', '12 月の会場の下見', { updatedAt: '2026-12-10T00:00:00.000Z', tagLabels: ['総務部'] }),
];
const ids = (list: TaskChoice[]) => list.map((t) => t.id);

describe('a task as people write it', () => {
  it.each([
    ['#12', 'task-12'],
    ['12', 'task-12'],
    [' ＃１２ ', 'task-12'],
    ['task-12', 'task-12'],
    ['#007', 'task-7'],
    ['wge_abc', 'wge_abc'],
  ])('%s is %s', (typed, id) => {
    expect(decisionTaskId(typed)).toBe(id);
    expect(DECISION_TASK_ID.test(id)).toBe(true);
  });

  it('is refused when it is no ID at all', () => {
    expect(DECISION_TASK_ID.test(decisionTaskId('シフト表'))).toBe(false);
  });
});

describe('matchTasks', () => {
  it('offers open tasks first, the last changed first, when nothing is typed', () => {
    expect(ids(matchTasks(TASKS, '', []))).toEqual(['task-120', 'task-12', 'task-1']);
  });
  it('puts the task with that number first', () => {
    expect(ids(matchTasks(TASKS, '#12', []))).toEqual(['task-12', 'task-120']);
    expect(ids(matchTasks(TASKS, '１２', []))).toEqual(['task-12', 'task-120']);
  });
  it('finds by name, department and who has it, every word of it, without those picked', () => {
    expect(ids(matchTasks(TASKS, '会場', []))).toEqual(['task-120', 'task-1']);
    expect(ids(matchTasks(TASKS, '会場 総務', []))).toEqual(['task-120']);
    expect(ids(matchTasks(TASKS, '花子', []))).toEqual(['task-12']);
    expect(ids(matchTasks(TASKS, '会場', ['task-120']))).toEqual(['task-1']);
  });
});

describe('taskOfNumber', () => {
  it('takes a number that is in the list, or any number without a list', () => {
    expect(taskOfNumber(TASKS, '#12')).toBe('task-12');
    expect(taskOfNumber(TASKS, '#13')).toBeNull();
    expect(taskOfNumber(null, '#13')).toBe('task-13');
    expect(taskOfNumber(null, 'シフト')).toBeNull();
  });
});

describe('the tasks open with 自分の担当', () => {
  it('unless it was taken off here, or a link says what to show', () => {
    expect(opensMine(true, false)).toBe(true);
    expect(opensMine(false, false)).toBe(false);
    expect(opensMine(true, true)).toBe(false);
  });
});
