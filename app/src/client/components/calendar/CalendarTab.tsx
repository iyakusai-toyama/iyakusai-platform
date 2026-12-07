import { useCallback, useMemo, useState } from 'react';
import type { TaskContextResponse, TaskView } from '../../../shared/tasks';
import { api } from '../../api';
import { useLoader } from '../../useLoader';
import { departmentsOf } from '../tasks/common';
import { TaskDetailPanel } from '../tasks/TaskDetailPanel';
import { CalendarView } from './CalendarView';

// カレンダー as a tab of its own (2026-12-07; it was a view of the tasks tab from 2026-11-03). The month table takes the
// whole width; a task opened from a deadline opens beside it (on a phone, in its place with a way back), so the month
// and the chosen day stay where they were. The deadlines are every department's tasks this person can see: the tab has
// no department choice of its own above the calendar, and the calendar's 部局 narrows both the events and the tasks.

export interface CalendarTabRoute {
  date: string | null;
  taskId: string | null;
}

interface Props extends CalendarTabRoute {
  refresh: number;
  onNavigate: (route: CalendarTabRoute) => void;
}

export function CalendarTab({ date, taskId, refresh, onNavigate }: Props) {
  const [localRefresh, setLocalRefresh] = useState(0);
  const loadContext = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      return api<TaskContextResponse>('GET', '/api/tasks/context', undefined, signal);
    },
    [refresh],
  );
  const context = useLoader(loadContext);
  const ctx = context.data;
  const memberships = useMemo(() => ctx?.memberships ?? [], [ctx]);
  const departments = useMemo(() => departmentsOf(ctx), [ctx]);
  // Every department in one request where the Task API knows each section's part (as the tasks tab); an older one
  // answers per department, so each of this person's departments is read.
  const multi = departments.length > 0 && departments.every((d) => d.parent !== undefined);
  const usable = !!ctx?.enabled && !!ctx.bound;
  const workspaceIds = useMemo(() => memberships.map((m) => m.workspace.id), [memberships]);
  const loadTasks = useCallback(
    async (signal: AbortSignal): Promise<TaskView[]> => {
      void refresh;
      void localRefresh;
      if (!usable) return [];
      if (multi) return api<TaskView[]>('GET', '/api/tasks/all', undefined, signal);
      const lists = await Promise.all(workspaceIds.map((ws) => api<TaskView[]>('GET', `/api/tasks/workspaces/${encodeURIComponent(ws)}/tasks`, undefined, signal)));
      // A task tagged with two of them comes in each list; it is shown once.
      return [...new Map(lists.flat().map((t) => [t.id, t])).values()];
    },
    [usable, multi, workspaceIds, refresh, localRefresh],
  );
  const tasks = useLoader(loadTasks);
  const list = useMemo(() => tasks.data ?? [], [tasks.data]);

  // The role is committee-wide with department tags, so the first department's says it (as the tasks tab).
  const role = memberships[0]?.role ?? null;
  const canReopen = role === 'editor' || role === 'admin';
  const canEditRole = (ws: string) => {
    const r = memberships.find((m) => m.workspace.id === ws)?.role;
    return r === 'editor' || r === 'admin';
  };
  const nesting = list.some((t) => t.parentId !== undefined);

  const taskNote = context.error
    ? 'タスクの利用状況を取得できませんでした。予定だけを表示しています。'
    : !ctx
      ? null
      : !ctx.enabled
        ? 'タスクは連携されていません。予定だけを表示しています。'
        : !ctx.bound
          ? 'このアカウントはタスクと結び付いていないため、タスクの期限は出ていません。'
          : tasks.error
            ? 'タスクの期限を取得できませんでした。予定だけを表示しています。'
            : null;

  // Opening a task keeps its deadline's day in the link, so going back (or a reload) shows the same month and day.
  const openTask = (id: string) => {
    const deadline = list.find((t) => t.id === id)?.deadline?.slice(0, 10) ?? null;
    onNavigate({ date: deadline ?? date, taskId: id });
  };
  const close = () => onNavigate({ date, taskId: null });

  return (
    <div className={`layout calendar-layout ${taskId ? 'has-detail' : ''}`}>
      <section className="list-pane calendar-pane" aria-label="カレンダー">
        <header className="pane-head">
          <div className="pane-title">
            <h1>カレンダー</h1>
          </div>
        </header>
        <CalendarView
          tasks={list}
          tasksLoading={(context.loading && !ctx) || (usable && tasks.loading && !tasks.data)}
          taskNote={taskNote}
          userId={ctx?.self ?? null}
          onOpenTask={openTask}
          initialDate={date}
        />
      </section>
      {taskId && (
        <section className="detail-pane task-detail-pane calendar-detail-pane" aria-label="タスク詳細">
          <div className="calendar-detail-head">
            <button type="button" className="back-link" onClick={close}>
              ← カレンダーに戻る
            </button>
            <a className="calendar-detail-open" href={`#/tasks?task=${encodeURIComponent(taskId)}`}>
              タスクのタブで開く
            </a>
            <button type="button" className="secondary small calendar-detail-close" onClick={close}>
              閉じる
            </button>
          </div>
          {usable ? (
            <TaskDetailPanel
              key={taskId}
              taskId={taskId}
              departments={departments}
              canEditRole={canEditRole}
              canReopen={canReopen}
              // The calendar's chip follows a saved task (its title, status or deadline) on the next read of the list.
              onChanged={() => setLocalRefresh((n) => n + 1)}
              // Adding a child task is left to the tasks tab (its form is there): no button for it here.
              family={nesting ? { tasks: list, onOpen: openTask } : null}
            />
          ) : (
            <p className="status info">{taskNote ?? 'タスクを読み込んでいます…'}</p>
          )}
        </section>
      )}
    </div>
  );
}
