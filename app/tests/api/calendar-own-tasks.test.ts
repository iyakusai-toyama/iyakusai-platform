import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CalendarStore } from '../../src/server/calendar/store.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp } from '../../src/server/http/app.js';
import { parseTaskBridge, SYNTHETIC_TASK_BRIDGE_JSON } from '../../src/server/tasks/bridge.js';
import { TaskServiceClient } from '../../src/server/tasks/client.js';
import { emptyLinkState, TaskLinkStore } from '../../src/server/tasks/links.js';
import { EDITOR_A, EDITOR_C, seedState, TEST_HOST, TEST_PORT } from '../helpers.js';
import { startTaskFake, type TaskFake, type TaskFakeOptions } from '../task-fake.js';

// The home's near deadlines and the iCal feed read the person's own tasks (2026-12-18, #314): GET /tasks/mine of the
// Task API where it has one, else the whole list as before. Both give the same items. Synthetic data only.

const NOW = '2026-11-03T01:00:00.000Z';
const ME = 'user-member-a1';
const OTHER = 'user-member-a2';
const ORIGIN = `http://${TEST_HOST}`;

let dir: string;
let fake: TaskFake;
let calendar: CalendarStore;
let app: FastifyInstance;
let now = NOW;

function seedTasks(f: TaskFake) {
  const base = { workspaceId: 'dept-planning', description: '', requirements: { purpose: '', deliverable: '', completionCriteria: '', openQuestions: '' }, version: 1, createdAt: NOW, createdBy: OTHER, updatedAt: NOW, updatedBy: OTHER, tags: ['planning'], parentId: null };
  const tasks = [
    { id: 'task-1', title: '（例）自分が主担当', assigneeId: ME, helperIds: [], deadline: '2026-11-05', status: 'todo' as const },
    { id: 'task-2', title: '（例）自分が副担当', assigneeId: OTHER, helperIds: [ME], deadline: '2026-11-08', status: 'in_progress' as const },
    { id: 'task-3', title: '（例）ほかの人の', assigneeId: OTHER, helperIds: [], deadline: '2026-11-04', status: 'todo' as const },
    { id: 'task-4', title: '（例）完了した', assigneeId: ME, helperIds: [], deadline: '2026-11-04', status: 'done' as const },
    { id: 'task-5', title: '（例）期限なし', assigneeId: ME, helperIds: [], deadline: null, status: 'todo' as const },
    { id: 'task-6', title: '（例）期限を過ぎた', assigneeId: ME, helperIds: [], deadline: '2026-10-20', status: 'blocked' as const },
    { id: 'task-7', title: '（例）遠い期限', assigneeId: ME, helperIds: [], deadline: '2027-03-01', status: 'todo' as const },
  ];
  for (const t of tasks) f.tasks.set(t.id, { ...base, ...t });
}

async function build(options: TaskFakeOptions) {
  fake = await startTaskFake({ departments: true, ...options });
  seedTasks(fake);
  calendar = new CalendarStore(dir);
  app = await buildApp({
    store: new StateStore(await seedState(), null),
    listenPort: TEST_PORT,
    staticDir: dir,
    clock: () => now,
    calendar: { store: calendar, icalEnabled: true },
    tasks: { client: new TaskServiceClient({ baseUrl: fake.url, key: fake.key, timeoutMs: 2_000 }), bridge: parseTaskBridge(SYNTHETIC_TASK_BRIDGE_JSON), links: new TaskLinkStore(emptyLinkState(), null) },
  });
}

async function close() {
  await app?.close();
  calendar?.close();
  await fake?.close();
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-calendar-own-'));
  now = NOW;
});
afterEach(async () => {
  await close();
  rmSync(dir, { recursive: true, force: true });
});

const upcoming = async (persona = EDITOR_A) => (await app.inject({ method: 'GET', url: '/api/calendar/upcoming', headers: { host: TEST_HOST, cookie: `smm_demo_persona=${persona}` } })).json() as { items: unknown[]; tasks: string };

async function feed(): Promise<string> {
  const issued = await app.inject({
    method: 'POST',
    url: '/api/calendar/subscription',
    headers: { host: TEST_HOST, origin: ORIGIN, 'x-smm-csrf': '1', 'sec-fetch-site': 'same-origin', 'content-type': 'application/json', cookie: `smm_demo_persona=${EDITOR_A}` },
    payload: '{}',
  });
  const res = await app.inject({ method: 'GET', url: (issued.json() as { path: string }).path, headers: { host: TEST_HOST } });
  expect(res.statusCode).toBe(200);
  return res.body;
}

const EXPECTED_HOME = [
  { kind: 'task', id: 'task-1', title: '（例）自分が主担当', date: '2026-11-05', daysLeft: 2, label: 'タスク・未着手' },
  { kind: 'task', id: 'task-2', title: '（例）自分が副担当', date: '2026-11-08', daysLeft: 5, label: 'タスク・進行中' },
];

describe('the own tasks of the home and the feed', () => {
  it('asks the Task API for the own tasks only, where it has them (no whole list)', async () => {
    await build({ mine: 'yes' });
    expect(await upcoming()).toEqual({ items: EXPECTED_HOME, tasks: 'ok' });
    expect(fake.mineCalls).toBe(1);
    expect(fake.allCalls).toBe(0);
    expect(fake.listCalls).toBe(0);
  });

  it('reads the whole list on an older Task API, and does not ask it again for ten minutes', async () => {
    await build({});
    expect(await upcoming()).toEqual({ items: EXPECTED_HOME, tasks: 'ok' });
    expect([fake.mineCalls, fake.allCalls]).toEqual([1, 1]);
    now = '2026-11-03T01:09:59.000Z';
    await upcoming();
    expect([fake.mineCalls, fake.allCalls]).toEqual([1, 2]);
    now = '2026-11-03T01:10:00.000Z';
    expect(await upcoming()).toEqual({ items: EXPECTED_HOME, tasks: 'ok' });
    expect([fake.mineCalls, fake.allCalls]).toEqual([2, 3]);
  });

  it('does not take the 404 of someone who may read nothing for an older Task API', async () => {
    await build({ mine: 'yes', outsiders: ['user-chair-b'] });
    expect((await upcoming(EDITOR_C)).tasks).toBe('unavailable');
    const before = fake.allCalls;
    expect(await upcoming()).toEqual({ items: EXPECTED_HOME, tasks: 'ok' });
    expect(fake.allCalls).toBe(before);
    expect(fake.mineCalls).toBe(2);
  });

  it('says the tasks could not be read when the answer has another shape (no fall back)', async () => {
    await build({ mine: 'malformed' });
    expect(await upcoming()).toEqual({ items: [], tasks: 'unavailable' });
    expect([fake.mineCalls, fake.allCalls]).toEqual([1, 0]);
  });

  it('says the tasks could not be read when the Task API is down (no fall back)', async () => {
    await build({ mine: 'yes' });
    fake.faults.push('unavailable');
    expect(await upcoming()).toEqual({ items: [], tasks: 'unavailable' });
    expect(fake.allCalls).toBe(0);
  });

  it('gives the same home items and the same feed either way (done, no deadline and others’ tasks left out; the past kept in the feed)', async () => {
    await build({ mine: 'yes' });
    const homeMine = await upcoming();
    const feedMine = await feed();
    await close();
    await build({});
    const homeAll = await upcoming();
    const feedAll = await feed();
    expect(homeMine).toEqual(homeAll);
    expect(feedMine).toBe(feedAll);
    for (const title of ['自分が主担当', '自分が副担当', '期限を過ぎた', '遠い期限']) expect(feedMine).toContain(`SUMMARY:タスク: （例）${title}`);
    for (const title of ['ほかの人の', '完了した', '期限なし']) expect(feedMine).not.toContain(title);
  });
});
