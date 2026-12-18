import { useCallback, type MouseEvent } from 'react';
import type { AssistantSummary } from '../../../shared/assistant';
import { api } from '../../api';
import { useLoader } from '../../useLoader';

// The tasks tab's two screens (2026-12-19): the tasks and the task candidates the Bot found, which were a screen of the
// Bot tab until then. Both draw this switch in the same place (the top left of the screen), so it does not move when
// the screen changes. The candidates' count is the home's (承認待ちのタスク候補); it is left out while it loads or when
// it cannot be read, and the candidates screen says why (the Bot is off, no permission).

export type TaskSection = 'tasks' | 'candidates';

export const TASKS_HREF = '#/tasks';
export const TASK_CANDIDATES_HREF = '#/tasks/candidates';

/**
 * The candidates waiting for approval (the home's count), read once by the screen that draws the switch: the tasks
 * screen draws the switch in several states (loading, the list), and a count read inside the switch would be read again
 * each time it is drawn anew. null while it loads or when it cannot be read.
 */
export function usePendingCandidates(refresh: number, changed = 0): number | null {
  const load = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      void changed;
      return api<AssistantSummary>('GET', '/api/assistant/summary', undefined, signal);
    },
    [refresh, changed],
  );
  return useLoader(load).data?.pendingCandidates ?? null;
}

/** The switch. On the tasks screen it stands in the place of the screen's title (the h1 is kept for screen readers). */
export function TaskSections({ current, onSelect, pending }: { current: TaskSection; onSelect: (section: TaskSection) => void; pending: number | null }) {
  const select = (target: TaskSection) => (event: MouseEvent<HTMLAnchorElement>) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
    event.preventDefault();
    onSelect(target);
  };
  return (
    <nav className="task-sections" aria-label="タスクの画面" data-testid="task-sections">
      <ul>
        <li>
          <a href={TASKS_HREF} aria-current={current === 'tasks' ? 'page' : undefined} onClick={select('tasks')} data-testid="task-section-tasks">
            タスク
          </a>
        </li>
        <li>
          <a href={TASK_CANDIDATES_HREF} aria-current={current === 'candidates' ? 'page' : undefined} onClick={select('candidates')} data-testid="task-section-candidates">
            候補
            {pending !== null && pending > 0 && (
              <>
                <span className="count-badge" aria-hidden="true" data-testid="task-section-candidates-count">
                  {pending}
                </span>
                <span className="sr-only">（承認待ち {pending} 件）</span>
              </>
            )}
          </a>
        </li>
      </ul>
    </nav>
  );
}
