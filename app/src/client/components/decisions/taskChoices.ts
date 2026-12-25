import { decisionTaskId } from '../../../shared/decisions.js';
import { taskNumber, type TaskView } from '../../../shared/tasks.js';

// Finding a task for a decision's 関係するタスク (2026-12-26) by its number, its name or who has it. Pure functions, no React.

export type TaskChoice = Pick<TaskView, 'id' | 'title' | 'status' | 'updatedAt' | 'assignee' | 'tagLabels'>;

const fold = (s: string) => s.normalize('NFKC').toLocaleLowerCase('ja');

/** The tasks offered for what is typed: the one with that number first, then open ones, the last changed first. */
export function matchTasks<T extends TaskChoice>(tasks: readonly T[], query: string, chosen: readonly string[], limit = 8): T[] {
  const words = fold(query).split(/\s+/).filter(Boolean);
  const byNumber = decisionTaskId(query);
  const text = (t: T) => fold([taskNumber(t.id), t.title, t.assignee?.displayName ?? '', ...(t.tagLabels ?? [])].join(' '));
  const rank = (t: T) => (t.id === byNumber ? 0 : t.status === 'done' ? 2 : 1);
  return tasks
    .filter((t) => !chosen.includes(t.id) && (t.id === byNumber || words.every((w) => text(t).includes(w))))
    .sort((a, b) => rank(a) - rank(b) || b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, limit);
}

/**
 * The task a number typed on its own means (#12, 12, task-12). Null: not a number, or no such task in the list
 * (`tasks` null: there is no list to look in, and the number is taken as it is).
 */
export function taskOfNumber(tasks: readonly TaskChoice[] | null, typed: string): string | null {
  const id = decisionTaskId(typed);
  if (!/^task-\d+$/.test(id)) return null;
  return tasks === null || tasks.some((t) => t.id === id) ? id : null;
}
