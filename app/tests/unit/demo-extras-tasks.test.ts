import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { seedTaskDemoExtras, TASK_EXTRAS_MARKER, TASK_FULL_USER } from '../../src/server/demo-extras/tasks.js';
import { createSeedState } from '../../src/task-service/server/domain/seed.js';
import { isAppState, type AppState } from '../../src/task-service/server/domain/state.js';
import { TaskService } from '../../src/task-service/server/domain/taskService.js';
import { FileStore } from '../../src/task-service/server/storage/fileStore.js';
import { MemoryStore } from '../../src/task-service/server/storage/memoryStore.js';
import { addDays, todayInTimeZone } from '../../src/task-service/shared/dates.js';
import { createTaskSchema } from '../../src/task-service/shared/schemas.js';
import { TASK_STATUSES } from '../../src/task-service/shared/types.js';

// デモの追加層（タスク）: 既存の種に 20 件を足し、2 回目は何も足さない。u-full（タスクでは user-chair-a）が両委員会の
// 管理者になり、担当・作成のタスクを持つ。合成データだけ（アドレスは予約ドメイン）。

const NOW = new Date('2026-12-16T03:00:00.000Z'); // 12:00 JST
const TODAY = todayInTimeZone(NOW);
const SEED_TASKS = createSeedState(NOW).tasks.length;

/** 本文中のアドレスと URL が予約ドメイン（.example・.invalid）だけで、IP アドレスが無い。 */
function expectReservedOnly(text: string): void {
  for (const m of text.matchAll(/[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+)/g)) expect(m[1]).toMatch(/\.(example|invalid)$/);
  for (const m of text.matchAll(/https?:\/\/([^/\s"'?#]+)/g)) expect(m[1]).toMatch(/\.(example|invalid)$/);
  expect(text).not.toMatch(/\b\d{1,3}(\.\d{1,3}){3}\b/);
}

const extrasOf = (state: AppState) => {
  const ids = new Set(state.history.filter((h) => h.operationId === TASK_EXTRAS_MARKER).map((h) => h.taskId));
  return state.tasks.filter((t) => ids.has(t.id));
};

describe('seedTaskDemoExtras (memory store)', () => {
  it('adds 20 tasks to an empty store after the seed, and nothing the second time', async () => {
    const store = new MemoryStore();
    expect(await seedTaskDemoExtras(store, NOW)).toBe(true);
    const first = store.peek()!;
    expect(isAppState(first)).toBe(true);
    expect(first.tasks).toHaveLength(SEED_TASKS + 20);
    expect(extrasOf(first)).toHaveLength(20);
    expect(first.counters.task).toBe(first.tasks.length);
    expect(first.counters.history).toBe(first.history.length);
    expect(new Set(first.tasks.map((t) => t.id)).size).toBe(first.tasks.length);
    expect(new Set(first.history.map((h) => h.id)).size).toBe(first.history.length);
    const saves = store.saveCount;

    expect(await seedTaskDemoExtras(store, new Date(NOW.getTime() + 86_400_000))).toBe(false);
    expect(store.saveCount).toBe(saves);
    expect(store.peek()!.tasks).toHaveLength(SEED_TASKS + 20);
  });

  it('adds to a store that already holds the seed, even after a title of an added task was changed it adds nothing', async () => {
    const store = new MemoryStore(createSeedState(NOW));
    expect(await seedTaskDemoExtras(store, NOW)).toBe(true);
    const state = store.peek()!;
    expect(state.tasks).toHaveLength(SEED_TASKS + 20);
    const renamed = extrasOf(state)[0]!;
    renamed.title = '題名を画面で直したタスク';
    await store.save(state);
    expect(await seedTaskDemoExtras(store, NOW)).toBe(false);
    expect(store.peek()!.tasks).toHaveLength(SEED_TASKS + 20);
  });

  it('makes user-chair-a (u-full) an admin of both committees, with tasks they are assigned and wrote in each', async () => {
    const store = new MemoryStore();
    await seedTaskDemoExtras(store, NOW);
    const state = store.peek()!;
    const mine = state.memberships.filter((m) => m.userId === TASK_FULL_USER);
    expect(mine).toEqual(
      expect.arrayContaining([
        { workspaceId: 'ws-planning', userId: TASK_FULL_USER, role: 'admin', active: true },
        { workspaceId: 'ws-publicity', userId: TASK_FULL_USER, role: 'admin', active: true },
      ]),
    );
    const extras = extrasOf(state);
    for (const ws of ['ws-planning', 'ws-publicity']) {
      expect(extras.some((t) => t.workspaceId === ws && t.assigneeId === TASK_FULL_USER)).toBe(true);
      expect(extras.some((t) => t.workspaceId === ws && t.createdBy === TASK_FULL_USER)).toBe(true);
    }
    const assigned = extras.filter((t) => t.assigneeId === TASK_FULL_USER).length;
    expect(assigned).toBeGreaterThanOrEqual(3);
    expect(assigned).toBeLessThanOrEqual(8);

    // The service opens the file as it is and shows both committees to user-chair-a.
    const service = await TaskService.open({ store, clock: () => NOW });
    const me = service.getMe(TASK_FULL_USER);
    expect(me.memberships.map((m) => [m.workspace.id, m.role]).sort()).toEqual([
      ['ws-planning', 'admin'],
      ['ws-publicity', 'admin'],
    ]);
    const publicity = await service.listTasks(TASK_FULL_USER, 'ws-publicity');
    expect(publicity.some((t) => t.assigneeId === TASK_FULL_USER)).toBe(true);
  });

  it('spreads the statuses, deadlines and assignees, each assignee an active member of the committee', async () => {
    const store = new MemoryStore();
    await seedTaskDemoExtras(store, NOW);
    const state = store.peek()!;
    const extras = extrasOf(state);
    expect(new Set(extras.map((t) => t.status))).toEqual(new Set(TASK_STATUSES));
    expect(extras.filter((t) => t.workspaceId === 'ws-planning').length).toBeGreaterThanOrEqual(8);
    expect(extras.filter((t) => t.workspaceId === 'ws-publicity').length).toBeGreaterThanOrEqual(8);

    const open = extras.filter((t) => t.status !== 'done');
    expect(open.some((t) => t.deadline !== null && t.deadline < TODAY)).toBe(true); // overdue
    expect(open.some((t) => t.deadline === TODAY)).toBe(true);
    expect(open.some((t) => t.deadline !== null && t.deadline > TODAY && t.deadline <= addDays(TODAY, 6))).toBe(true); // this week
    expect(open.some((t) => t.deadline !== null && t.deadline >= addDays(TODAY, 28))).toBe(true); // next month
    expect(extras.some((t) => t.deadline === null)).toBe(true);
    expect(new Set(extras.map((t) => t.assigneeId).filter(Boolean)).size).toBeGreaterThanOrEqual(4);
    expect(extras.some((t) => t.requirements.purpose !== '' && t.requirements.deliverable !== '' && t.requirements.completionCriteria !== '')).toBe(true);
    expect(extras.some((t) => t.requirements.openQuestions !== '')).toBe(true);

    for (const task of extras) {
      if (task.assigneeId !== null) {
        expect(state.memberships.some((m) => m.workspaceId === task.workspaceId && m.userId === task.assigneeId && m.active && m.role !== 'viewer')).toBe(true);
      }
      expect(state.memberships.some((m) => m.workspaceId === task.workspaceId && m.userId === task.createdBy && m.active && m.role !== 'viewer')).toBe(true);
      // The same rules as a task made on the screen.
      const parsed = createTaskSchema.safeParse({ title: task.title, description: task.description, assigneeId: task.assigneeId, deadline: task.deadline, requirements: task.requirements });
      expect(parsed.success, task.title).toBe(true);
      expect(task.createdAt <= NOW.toISOString()).toBe(true);
    }
    expectReservedOnly(JSON.stringify(state));
  });

  it('keeps a membership of user-chair-a in the publicity committee that is already there', async () => {
    const seeded = createSeedState(NOW);
    seeded.memberships.push({ workspaceId: 'ws-publicity', userId: TASK_FULL_USER, role: 'viewer', active: false });
    const store = new MemoryStore(seeded);
    await seedTaskDemoExtras(store, NOW);
    const state = store.peek()!;
    expect(state.memberships.filter((m) => m.workspaceId === 'ws-publicity' && m.userId === TASK_FULL_USER)).toEqual([
      { workspaceId: 'ws-publicity', userId: TASK_FULL_USER, role: 'viewer', active: false },
    ]);
  });
});

describe('seedTaskDemoExtras (file store)', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-demo-extras-tasks-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('creates the file with the seed and the extras before the service opens it; a later start adds nothing', async () => {
    const file = path.join(dir, 'tasks.json');
    const store = new FileStore(file);
    expect(await seedTaskDemoExtras(store, NOW)).toBe(true);
    const service = await TaskService.open({ store, seedIfMissing: false, clock: () => NOW });
    expect(service.snapshotForValidation().tasks).toHaveLength(SEED_TASKS + 20);

    expect(await seedTaskDemoExtras(new FileStore(file), NOW)).toBe(false);
    expect((await new FileStore(file).load())!.tasks).toHaveLength(SEED_TASKS + 20);
  });

  it('adds to a file the service seeded earlier', async () => {
    const file = path.join(dir, 'tasks.json');
    await TaskService.open({ store: new FileStore(file), clock: () => NOW });
    expect((await new FileStore(file).load())!.tasks).toHaveLength(SEED_TASKS);
    expect(await seedTaskDemoExtras(new FileStore(file), NOW)).toBe(true);
    expect((await new FileStore(file).load())!.tasks).toHaveLength(SEED_TASKS + 20);
  });
});
