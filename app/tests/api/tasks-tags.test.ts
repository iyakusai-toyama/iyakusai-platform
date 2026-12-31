import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp, SESSION_COOKIE } from '../../src/server/http/app.js';
import { parseTaskBridge, SYNTHETIC_TASK_BRIDGE_JSON } from '../../src/server/tasks/bridge.js';
import { TaskServiceClient } from '../../src/server/tasks/client.js';
import { emptyLinkState, TaskLinkStore } from '../../src/server/tasks/links.js';
import { EDITOR_A, seedState, TEST_HOST, TEST_PORT } from '../helpers.js';
import { startTaskFake, type TaskFake } from '../task-fake.js';

// Department tags (2026-10-14): with the Bot-host Task API the workspaces are departments and a
// task carries one or more department keys. The common Web passes tags through unchanged.

let fake: TaskFake;
let app: FastifyInstance;

async function setup(departments: boolean) {
  fake = await startTaskFake({ departments });
  app = await buildApp({
    store: new StateStore(await seedState(), null),
    listenPort: TEST_PORT,
    clock: () => new Date().toISOString(),
    tasks: { client: new TaskServiceClient({ baseUrl: fake.url, key: fake.key, timeoutMs: 2_000 }), bridge: parseTaskBridge(SYNTHETIC_TASK_BRIDGE_JSON), links: new TaskLinkStore(emptyLinkState(), null) },
  });
}
afterEach(async () => {
  await app.close();
  await fake.close();
});

async function call(method: 'GET' | 'POST' | 'PATCH', url: string, body?: unknown) {
  const res = await app.inject({ method, url, headers: { host: TEST_HOST, cookie: `${SESSION_COOKIE}=${EDITOR_A}` }, ...(body !== undefined ? { payload: body as object } : {}) });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { status: res.statusCode, json: res.json() as any };
}

describe('department tags', () => {
  it('reports tagging only when every workspace is a department', async () => {
    await setup(true);
    const context = await call('GET', '/api/tasks/context');
    expect(context.json.tagging).toBe(true);
    expect(context.json.memberships.map((m: { workspace: { id: string } }) => m.workspace.id).sort()).toEqual(['dept-planning', 'dept-publicity']);
  });

  it('has no tagging with committee workspaces', async () => {
    await setup(false);
    const context = await call('GET', '/api/tasks/context');
    expect(context.json).toMatchObject({ enabled: true, bound: true });
    expect(context.json).not.toHaveProperty('tagging');
  });

  it('passes tags through on create and edit', async () => {
    await setup(true);
    const tags = ['planning', 'publicity', 'naimu', 'kikaku', 'kaikei', 'kaijo'];
    const created = await call('POST', '/api/tasks/workspaces/dept-planning/tasks', { operationId: 'op-tags-0001', title: '看板の発注', tags });
    expect(created.status).toBe(201);
    expect(fake.lastCreateBody?.tags).toEqual(tags);
    expect(created.json.task.tags).toEqual(tags);
    const updated = await call('PATCH', `/api/tasks/${created.json.task.id}`, { expectedVersion: 1, operationId: 'op-tags-0002', changes: { tags: ['publicity'] } });
    expect(updated.status).toBe(200);
    expect(updated.json.task.tags).toEqual(['publicity']);
    // Without tags the Task service decides (the Bot-host API uses the department of the URL).
    const plain = await call('POST', '/api/tasks/workspaces/dept-planning/tasks', { operationId: 'op-tags-0003', title: '会場図' });
    expect(fake.lastCreateBody).not.toHaveProperty('tags');
    expect(plain.json.task.tags).toEqual(['planning']);
  });

  it('refuses malformed tags before reaching the Task service', async () => {
    await setup(true);
    for (const tags of [[], ['Planning'], ['a'], ['planning', 'publicity', 'x1', 'yy', 'zz', 'ww'], 'planning']) {
      const res = await call('POST', '/api/tasks/workspaces/dept-planning/tasks', { operationId: 'op-tags-0009', title: 'x', tags });
      expect(res.status).toBe(400);
    }
    expect(fake.createCalls).toBe(0);
  });

  it('lists every department in one read, and names the part of each section in the context', async () => {
    await setup(true);
    const context = await call('GET', '/api/tasks/context');
    expect(context.json.memberships.map((m: { workspace: { parentId?: string | null } }) => m.workspace.parentId)).toEqual([null, null]);
    await call('POST', '/api/tasks/workspaces/dept-planning/tasks', { operationId: 'op-tags-0101', title: '看板の発注' });
    await call('POST', '/api/tasks/workspaces/dept-planning/tasks', { operationId: 'op-tags-0102', title: 'ポスター', tags: ['publicity'] });
    const all = await call('GET', '/api/tasks/all');
    expect(all.status).toBe(200);
    expect(all.json.map((t: { title: string; tags: string[] }) => [t.title, t.tags])).toEqual([['看板の発注', ['planning']], ['ポスター', ['publicity']]]);
    expect([fake.allCalls, fake.listCalls]).toEqual([1, 0]);
    // The read takes no query; anything else is refused before it reaches the Task service.
    expect((await call('GET', '/api/tasks/all?status=todo')).status).toBe(400);
    expect(fake.allCalls).toBe(1);
  });

  it('passes parent tasks through, and the one-level refusal as its own code', async () => {
    await setup(true);
    const project = await call('POST', '/api/tasks/workspaces/dept-planning/tasks', { operationId: 'op-tags-0201', title: 'ステージ企画' });
    expect(project.json.task.parentId).toBeNull();
    const child = await call('POST', '/api/tasks/workspaces/dept-planning/tasks', { operationId: 'op-tags-0202', title: '出演者に連絡', parentId: project.json.task.id });
    expect(child.status).toBe(201);
    expect(fake.lastCreateBody?.parentId).toBe(project.json.task.id);
    expect(child.json.task.parentId).toBe(project.json.task.id);
    // Without a parent the create body is as before (no parentId), so a retry of an older form matches.
    await call('POST', '/api/tasks/workspaces/dept-planning/tasks', { operationId: 'op-tags-0203', title: '看板' });
    expect(fake.lastCreateBody).not.toHaveProperty('parentId');
    const grandchild = await call('POST', '/api/tasks/workspaces/dept-planning/tasks', { operationId: 'op-tags-0204', title: '孫', parentId: child.json.task.id });
    expect([grandchild.status, grandchild.json.error]).toEqual([400, 'invalid_parent']);
    const cleared = await call('PATCH', `/api/tasks/${child.json.task.id}`, { expectedVersion: 1, operationId: 'op-tags-0205', changes: { parentId: null } });
    expect([cleared.status, cleared.json.task.parentId]).toEqual([200, null]);
    // A malformed ID never reaches the Task service.
    const before = fake.createCalls;
    expect((await call('POST', '/api/tasks/workspaces/dept-planning/tasks', { operationId: 'op-tags-0206', title: 'x', parentId: 'Task 1' })).status).toBe(400);
    expect(fake.createCalls).toBe(before);
  });

  it('passes helpers through, and the assignee rule refusal as its own code', async () => {
    await setup(true);
    const task = await call('POST', '/api/tasks/workspaces/dept-planning/tasks', { operationId: 'op-tags-0301', title: '受付', assigneeId: 'user-member-a1', helperIds: ['user-member-a2', 'user-chair-a'] });
    expect(task.status).toBe(201);
    expect(fake.lastCreateBody?.helperIds).toEqual(['user-member-a2', 'user-chair-a']);
    expect(task.json.task.helperIds).toEqual(['user-member-a2', 'user-chair-a']);
    expect(task.json.task.helpers.map((h: { id: string }) => h.id)).toEqual(['user-member-a2', 'user-chair-a']);
    // Without helpers the create body is as before (no helperIds), so a retry of an older form matches.
    await call('POST', '/api/tasks/workspaces/dept-planning/tasks', { operationId: 'op-tags-0302', title: '看板' });
    expect(fake.lastCreateBody).not.toHaveProperty('helperIds');
    // A task may be created with only helpers.
    const lone = await call('POST', '/api/tasks/workspaces/dept-planning/tasks', { operationId: 'op-tags-0303', title: '単独', helperIds: ['user-member-a2'] });
    expect([lone.status, lone.json.task.assigneeId, lone.json.task.helperIds]).toEqual([201, null, ['user-member-a2']]);
    const swapped = await call('PATCH', `/api/tasks/${task.json.task.id}`, { expectedVersion: 1, operationId: 'op-tags-0304', changes: { assigneeId: 'user-member-a2', helperIds: ['user-member-a1'] } });
    expect([swapped.status, swapped.json.task.assigneeId, swapped.json.task.helperIds]).toEqual([200, 'user-member-a2', ['user-member-a1']]);
    const cleared = await call('PATCH', `/api/tasks/${task.json.task.id}`, { expectedVersion: 2, operationId: 'op-tags-0307', changes: { assigneeId: null } });
    expect([cleared.status, cleared.json.task.assigneeId, cleared.json.task.helperIds]).toEqual([200, null, ['user-member-a1']]);
    const duplicate = await call('PATCH', `/api/tasks/${task.json.task.id}`, { expectedVersion: 3, operationId: 'op-tags-0308', changes: { assigneeId: 'user-member-a1', helperIds: ['user-member-a1'] } });
    expect([duplicate.status, duplicate.json.error]).toEqual([400, 'invalid_assignees']);
    // Malformed helpers never reach the Task service.
    const before = fake.createCalls;
    expect((await call('POST', '/api/tasks/workspaces/dept-planning/tasks', { operationId: 'op-tags-0305', title: 'x', assigneeId: 'user-member-a1', helperIds: ['User A'] })).status).toBe(400);
    expect(fake.createCalls).toBe(before);
    const many = Array.from({ length: 11 }, (_, i) => `user-${i}`);
    const added = await call('POST', '/api/tasks/workspaces/dept-planning/tasks', { operationId: 'op-tags-0306', title: 'x', helperIds: many });
    expect([added.status, fake.lastCreateBody?.helperIds]).toEqual([201, many]);
  });

  it('passes RACI (approve, consult, inform) through, people and departments alike', async () => {
    // 2026-12-14. The Task service checks the people, the departments and how many each role takes.
    await setup(true);
    const raci = { accountable: [{ kind: 'department', key: 'planning' }], consulted: [{ kind: 'person', id: 'user-member-a2' }, { kind: 'department', key: 'publicity' }] };
    const task = await call('POST', '/api/tasks/workspaces/dept-planning/tasks', { operationId: 'op-tags-0401', title: '会場図', ...raci });
    expect(task.status).toBe(201);
    expect(fake.lastCreateBody).toMatchObject(raci);
    expect(task.json.task.raci.consulted).toEqual([
      { kind: 'person', id: 'user-member-a2', displayName: 'user-member-a2', active: true },
      { kind: 'department', key: 'publicity', label: '部局publicity' },
    ]);
    // Without RACI the create body is as before (no roles), so a retry of an older form matches.
    await call('POST', '/api/tasks/workspaces/dept-planning/tasks', { operationId: 'op-tags-0402', title: '看板' });
    expect(Object.keys(fake.lastCreateBody ?? {}).filter((k) => ['accountable', 'consulted', 'informed'].includes(k))).toEqual([]);
    const many = Array.from({ length: 21 }, (_, i) => ({ kind: 'person', id: `synthetic-${i}` }));
    const changed = await call('PATCH', `/api/tasks/${task.json.task.id}`, { expectedVersion: 1, operationId: 'op-tags-0403', changes: { informed: many, consulted: many } });
    expect(changed.status).toBe(200);
    for (const role of ['informed', 'consulted']) {
      expect(changed.json.task.raci[role].map((e: { id: string }) => e.id)).toEqual(many.map((e) => e.id));
    }
    // Approve takes one: the Task service refuses two.
    const two = await call('PATCH', `/api/tasks/${task.json.task.id}`, { expectedVersion: 2, operationId: 'op-tags-0404', changes: { accountable: [{ kind: 'person', id: 'user-member-a1' }, { kind: 'department', key: 'planning' }] } });
    expect(two.status).toBe(400);
    // Malformed entries never reach the Task service.
    const before = fake.createCalls;
    for (const bad of [[{ kind: 'person', id: 'User A' }], [{ kind: 'department', key: 'Planning' }], [{ kind: 'team', id: 'user-member-a1' }], [{ kind: 'person', id: 'user-member-a1', label: 'x' }], ['user-member-a1']]) {
      expect((await call('POST', '/api/tasks/workspaces/dept-planning/tasks', { operationId: 'op-tags-0405', title: 'x', consulted: bad })).status).toBe(400);
    }
    expect((await call('POST', '/api/tasks/workspaces/dept-planning/tasks', { operationId: 'op-tags-0406', title: 'x', responsible: [] })).status).toBe(400);
    expect(fake.createCalls).toBe(before);
  });

  it('reports a Task service without the all-department read as a definitive not found', async () => {
    await setup(false);
    expect((await call('GET', '/api/tasks/all')).status).toBe(404);
  });
});
