import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { ASSISTANT_API_PREFIX } from '../../src/server/assistant/client.js';
import { browserDraft } from '../../src/server/assistant/taskdraft.js';
import { loadConfig } from '../../src/server/config.js';
import { DEMO_BOT_ORIGIN, DEMO_JOB_DONE_MS, DEMO_JOB_RUN_MS, DemoBotHost, taskDraftFor } from '../../src/server/demo-extras/bot.js';
import { FULL_USER_ID } from '../../src/server/demo-extras/context.js';
import type { User } from '../../src/server/domain/types.js';
import { SESSION_COOKIE } from '../../src/server/http/app.js';
import { composeServer, type ServerRuntime } from '../../src/server/runtime.js';
import { parseTaskBridge } from '../../src/server/tasks/bridge.js';
import { ADMIN, EDITOR_A, TEST_HOST, VIEWER_B } from '../helpers.js';

// The demo's mock Bot (2026-12-16, src/server/demo-extras/bot.ts): with SMM_DEMO_DATA=full the Bot tab answers from a
// Bot host inside the process (synthetic answers, no AI, nothing sent anywhere). The basic demo keeps the Bot off.

let dir: string;
let network: MockInstance<typeof fetch>;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'iyakusai-demo-bot-'));
  // Set before the server is made: the Bot client takes its fetch when it is built. Nothing may reach the network.
  network = vi.spyOn(globalThis, 'fetch');
});
afterEach(() => {
  network.mockRestore();
  rmSync(dir, { recursive: true, force: true });
});

const start = (data: 'full' | 'basic') => composeServer(loadConfig({ SMM_AUTH_MODE: 'demo', SMM_DATA_FILE: join(dir, 'state.json') }, { demoData: data }));

async function call(runtime: ServerRuntime, userId: string, method: 'GET' | 'POST', url: string, body?: unknown) {
  const res = await runtime.app.inject({
    method,
    url,
    headers: { host: TEST_HOST, cookie: `${SESSION_COOKIE}=${userId}` },
    ...(body !== undefined ? { payload: body as object } : {}),
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { status: res.statusCode, headers: res.headers, raw: res.rawPayload, json: () => res.json() as any };
}

let opSeq = 0;
const op = () => `demo-op-${String(++opSeq).padStart(4, '0')}`;

/** Reads a job until it is no longer queued or running (each look moves the mock Bot one step). */
async function untilDone(runtime: ServerRuntime, userId: string, jobId: string) {
  const seen: string[] = [];
  for (let i = 0; i < 4; i += 1) {
    const res = await call(runtime, userId, 'GET', `/api/assistant/jobs/${jobId}`);
    expect(res.status, JSON.stringify(res.json())).toBe(200);
    const job = res.json().job;
    seen.push(job.state);
    if (job.state !== 'queued' && job.state !== 'running') return { job, seen };
  }
  throw new Error(`still ${seen.join(' > ')}`);
}

describe('the Bot tab in the demo with its full data', () => {
  it('answers u-full and u-editor-a from the mock Bot: meta, history, a question to the end, files, task drafts', async () => {
    const runtime = await start('full');
    try {
      const meta = await call(runtime, FULL_USER_ID, 'GET', '/api/assistant/meta');
      expect(meta.status).toBe(200);
      expect(meta.json()).toMatchObject({ mock: true, isAdmin: true, shareChannel: null, features: { ask: true, doc: true, image: true, remind: true, screening: true, taskdraft: true } });
      expect(meta.json()).not.toHaveProperty('ai');
      expect((await call(runtime, EDITOR_A, 'GET', '/api/assistant/meta')).json()).toMatchObject({ mock: true, isAdmin: false });

      // AI の使用量 (2027-01-01): synthetic figures, no real model's name, and one job counted from midway.
      const usage = (await call(runtime, EDITOR_A, 'GET', '/api/assistant/usage')).json().usage;
      expect(usage.uses.length).toBeGreaterThan(5);
      expect(usage.models.every((m: { key: string }) => m.key.startsWith('デモのモデル'))).toBe(true);
      expect(usage.partial.map((p: { key: string }) => p.key)).toEqual(['minutes']);

      // Everyone bound in the task map is a member, with a Discord-shaped ID (a reminder's target must be one).
      const members = (await call(runtime, FULL_USER_ID, 'GET', '/api/assistant/members')).json().members as { id: string; name: string }[];
      expect(members.map((m) => m.name).sort()).toEqual(['全権限デモ', '委員D', '編集担当A', '編集担当C'].sort());
      expect(members.every((m) => /^discord-\d{19}$/.test(m.id))).toBe(true);

      // The history is there from the start: everyone's questions and documents, newest first, dated before now.
      const history = (await call(runtime, EDITOR_A, 'GET', '/api/assistant/jobs?limit=20')).json();
      expect(history.jobs.length).toBeGreaterThanOrEqual(8);
      expect(history.jobs.every((j: { kind: string }) => j.kind === 'ask' || j.kind === 'doc')).toBe(true);
      expect(history.jobs.every((j: { discordUrl: unknown }) => j.discordUrl === null)).toBe(true);
      expect(history.jobs.every((j: { createdAt: string }) => /\+09:00$/.test(j.createdAt) && Date.parse(j.createdAt) <= Date.now())).toBe(true);
      expect(history.jobs.some((j: { state: string }) => j.state === 'failed')).toBe(true);
      const asks = (await call(runtime, EDITOR_A, 'GET', '/api/assistant/jobs?kind=ask&limit=2')).json();
      expect(asks.jobs).toHaveLength(2);
      const older = (await call(runtime, EDITOR_A, 'GET', `/api/assistant/jobs?kind=ask&limit=20&before=${asks.next}`)).json();
      expect(older.jobs.length).toBeGreaterThan(0);
      expect(older.jobs.map((j: { id: string }) => j.id)).not.toContain(asks.jobs[0].id);

      // A question: queued, then running, then done with a synthetic answer that says it is the demo.
      const ask = { clientOperationId: op(), kind: 'ask', input: { question: '受付は何時から開けますか', model: 'auto' } };
      const created = await call(runtime, EDITOR_A, 'POST', '/api/assistant/jobs', ask);
      expect(created.status).toBe(202);
      expect(created.json().job).toMatchObject({ state: 'queued', kind: 'ask', actor: { name: '編集担当A' } });
      const again = await call(runtime, EDITOR_A, 'POST', '/api/assistant/jobs', ask);
      expect(again.json().job.id).toBe(created.json().job.id);
      const { job: answered, seen } = await untilDone(runtime, EDITOR_A, created.json().job.id);
      expect(seen).toEqual(['running', 'done']);
      expect(answered.result.text).toContain('デモの模擬の回答');
      expect(answered.result.text).toContain('受付');
      const similar = (await call(runtime, FULL_USER_ID, 'GET', `/api/assistant/similar?q=${encodeURIComponent('受付は何時から')}`)).json();
      expect(similar.jobs.length).toBeGreaterThan(0);

      // A document comes with a file (Markdown even when Word is asked for), a picture with a real PNG.
      const doc = await call(runtime, FULL_USER_ID, 'POST', '/api/assistant/jobs', { clientOperationId: op(), kind: 'doc', input: { docType: 'notice', content: '片付けの集合場所の案内', format: 'docx', useSources: true, model: 'auto' } });
      const docDone = (await untilDone(runtime, FULL_USER_ID, doc.json().job.id)).job;
      expect(docDone.result.files).toHaveLength(1);
      const file = await call(runtime, FULL_USER_ID, 'GET', docDone.result.files[0].url);
      expect(file.status).toBe(200);
      expect(file.headers['content-type']).toContain('text/markdown');
      expect(file.raw.toString('utf8')).toContain('片付けの集合場所の案内');
      const image = await call(runtime, EDITOR_A, 'POST', '/api/assistant/jobs', { clientOperationId: op(), kind: 'image', input: { prompt: '淡い色の帯', aspect: '16:9' } });
      const imageDone = (await untilDone(runtime, EDITOR_A, image.json().job.id)).job;
      const png = await call(runtime, EDITOR_A, 'GET', imageDone.result.files[0].url);
      expect(png.headers['content-type']).toBe('image/png');
      expect(png.raw.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

      // A mail draft: the screen splits it at the 件名 line.
      const mail = await call(runtime, EDITOR_A, 'POST', '/api/assistant/jobs', {
        clientOperationId: op(),
        kind: 'doc',
        input: { docType: 'mail', content: '【相手】サンプル商店会（架空）\n【要件】\nポスターの掲示のお願い。', format: 'txt', useSources: false, model: 'auto' },
      });
      expect((await untilDone(runtime, EDITOR_A, mail.json().job.id)).job.result.text).toMatch(/\n件名：ポスターの掲示のお願いについて\n/);

      // Task drafts, for u-full and u-editor-a: the server adds the roster; the draft passes the shape check.
      for (const userId of [FULL_USER_ID, EDITOR_A]) {
        const draft = await call(runtime, userId, 'POST', '/api/assistant/taskdraft', { clientOperationId: op(), overview: '前日の準備。会場の設営、受付の名札の印刷、物品の搬入まで。' });
        expect(draft.status, JSON.stringify(draft.json())).toBe(202);
        const done = (await untilDone(runtime, userId, draft.json().job.id)).job;
        expect(done.result.draft.items.length).toBeGreaterThanOrEqual(2);
        expect(done.result.draft.items.every((item: { assigneeId: string | null }) => item.assigneeId === null || /^user-/.test(item.assigneeId))).toBe(true);
        expect(done.result.draft.notes).toContain('デモの模擬の下書き');
      }
      // A draft is its author's only (u-full's seeded one and the new one).
      const fullDrafts = (await call(runtime, FULL_USER_ID, 'GET', '/api/assistant/jobs?kind=taskdraft&mine=1&limit=5')).json().jobs;
      expect(fullDrafts.length).toBe(2);
      expect((await call(runtime, EDITOR_A, 'GET', `/api/assistant/jobs/${fullDrafts[0].id}`)).status).toBe(404);
      expect((await call(runtime, EDITOR_A, 'GET', '/api/assistant/jobs?kind=taskdraft&limit=20')).json().jobs).toHaveLength(1);

      expect(network).not.toHaveBeenCalled();
    } finally {
      await runtime.app.close();
    }
  }, 60_000);

  it('keeps reminders, task candidates and the hand-started screening in the process', async () => {
    const runtime = await start('full');
    try {
      const summary = (await call(runtime, FULL_USER_ID, 'GET', '/api/assistant/summary')).json();
      // Only the 3 waiting for approval; the open list below also has 1 made automatically (contract §3-3).
      expect(summary.pendingCandidates).toBe(3);
      expect(summary.reminders.overdue).toBeGreaterThanOrEqual(1);
      expect(summary.reminders.overdue + summary.reminders.today + summary.reminders.upcoming7d).toBe(5);

      const mine = (await call(runtime, FULL_USER_ID, 'GET', '/api/assistant/reminders?scope=mine')).json();
      expect(mine.reminders).toHaveLength(6);
      const dues = mine.reminders.map((r: { due: string }) => Date.parse(r.due));
      expect(dues).toEqual([...dues].sort((a, b) => a - b));

      // A reminder for someone else, chosen from the members (their Discord-shaped ID passes the server's check).
      const members = (await call(runtime, FULL_USER_ID, 'GET', '/api/assistant/members')).json().members as { id: string; name: string }[];
      const target = members.find((m) => m.name === '編集担当A')!;
      const due = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);
      const created = await call(runtime, FULL_USER_ID, 'POST', '/api/assistant/reminders', { clientOperationId: op(), text: '看板を受け取る', due: `${due}T10:00:00+09:00`, targetId: target.id, repeat: 'none', channelId: '9100000000000000901' });
      expect(created.status, JSON.stringify(created.json())).toBe(200);
      const reminder = created.json().job.result.reminder;
      expect(reminder).toMatchObject({ text: '看板を受け取る', target: { name: '編集担当A' }, canDelete: true });
      // Any committee member may finish or delete any reminder, as on Discord (2026-12-31).
      const editorList = (await call(runtime, EDITOR_A, 'GET', '/api/assistant/reminders?scope=all')).json().reminders as { id: number; canComplete: boolean; canDelete: boolean; creator: { name: string }; target: { name: string } }[];
      expect(editorList.every((r) => r.canComplete && r.canDelete)).toBe(true);
      const others = editorList.find((r) => r.creator.name !== '編集担当A' && r.target.name !== '編集担当A')!;
      expect((await call(runtime, EDITOR_A, 'POST', `/api/assistant/reminders/${others.id}/delete`, { clientOperationId: op() })).json().job.result.message).toBe('削除しました。');
      const done = await call(runtime, EDITOR_A, 'POST', `/api/assistant/reminders/${reminder.id}/done`, { clientOperationId: op() });
      expect(done.json().job.result.message).toBe('完了にしました。');

      // Candidates: approve one (only the look changes: no task is made), then start finding new ones by hand.
      const open = (await call(runtime, FULL_USER_ID, 'GET', '/api/assistant/candidates?state=open')).json();
      expect(open.candidates).toHaveLength(4);
      expect(open.screening).toMatchObject({ state: 'idle', canRun: true });
      const posted = open.candidates.find((c: { state: string }) => c.state === 'posted');
      const ok = await call(runtime, FULL_USER_ID, 'POST', `/api/assistant/candidates/${posted.id}/ok`, { clientOperationId: op() });
      expect(ok.json().job.result.message).toContain('起票しました');
      expect((await call(runtime, FULL_USER_ID, 'GET', '/api/assistant/summary')).json().pendingCandidates).toBe(2);
      const recent = (await call(runtime, FULL_USER_ID, 'GET', '/api/assistant/candidates?state=recent')).json();
      expect(recent.candidates.some((c: { closedAs?: string }) => c.closedAs === 'done')).toBe(true);

      const run = await call(runtime, EDITOR_A, 'POST', '/api/assistant/screening/run', { clientOperationId: op() });
      expect(run.json().job).toMatchObject({ kind: 'screening', op: 'run', state: 'done' });
      const twice = await call(runtime, FULL_USER_ID, 'POST', '/api/assistant/screening/run', { clientOperationId: op() });
      expect(twice.json().job.state).toBe('failed');
      const states: string[] = [];
      for (let i = 0; i < 2; i += 1) states.push((await call(runtime, FULL_USER_ID, 'GET', '/api/assistant/candidates?state=open')).json().screening.state);
      expect(states).toEqual(['running', 'idle']);
      expect((await call(runtime, FULL_USER_ID, 'GET', '/api/assistant/summary')).json().pendingCandidates).toBe(3);

      expect(network).not.toHaveBeenCalled();
    } finally {
      await runtime.app.close();
    }
  }, 60_000);

  it('refuses people without a Bot identity (403), and keeps the Bot off in the basic demo (404)', async () => {
    let runtime = await start('full');
    try {
      for (const userId of [VIEWER_B, ADMIN]) {
        const res = await call(runtime, userId, 'GET', '/api/assistant/meta');
        expect(res.status).toBe(403);
      }
    } finally {
      await runtime.app.close();
    }
    rmSync(dir, { recursive: true, force: true });
    dir = mkdtempSync(join(tmpdir(), 'iyakusai-demo-bot-'));
    runtime = await start('basic');
    try {
      for (const userId of [EDITOR_A, VIEWER_B, ADMIN]) {
        const res = await call(runtime, userId, 'GET', '/api/assistant/meta');
        expect(res.status).toBe(404);
        expect(res.json().error).toBe('ASSISTANT_DISABLED');
      }
    } finally {
      await runtime.app.close();
    }
    expect(network).not.toHaveBeenCalled();
  }, 60_000);
});

describe('the mock Bot host', () => {
  const people: User[] = [{ id: 'u-a', displayName: '委員（試験）', roleLabel: '企画課', email: 'a@staff.invalid', canManageAccess: false }];
  const bridge = parseTaskBridge(JSON.stringify({ version: 1, bindings: [{ principalId: 'u-a', taskUserId: 'user-a' }] }));
  const send = (host: DemoBotHost, method: string, path: string, body?: unknown) =>
    host.fetch(`${DEMO_BOT_ORIGIN}${ASSISTANT_API_PREFIX}${path}`, {
      method,
      headers: { 'x-svc-actor': 'user-a', ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });

  it('takes any number of requests from one person at once, a long mail included', async () => {
    const now = Date.parse('2026-12-16T03:00:00Z');
    const host = new DemoBotHost({ now: new Date(now).toISOString(), bridge, people: () => people, clock: () => now });
    for (let i = 0; i < 8; i += 1) expect((await send(host, 'POST', '/jobs', { clientOperationId: `ui-m${i}`, kind: 'ask', input: { question: `質問 ${i}` } })).status).toBe(202);
    const overview = Array.from({ length: 12 }, (_, i) => `仕事 ${i + 1}`).join('、');
    expect(taskDraftFor({ overview, tags: ['kikaku', 'kaijo', 'koho', 'naimu', 'soumu', 'shogai'] }, now)).toMatchObject({ items: Array.from({ length: 11 }, (_, i) => ({ title: `仕事 ${i + 2}`, tags: { length: 6 } })) });
  });

  it('moves a job on by time alone (the lists do not count as looks), and lets the owner cancel it only while queued', async () => {
    let now = Date.parse('2026-12-16T03:00:00Z');
    const host = new DemoBotHost({ now: new Date(now).toISOString(), bridge, people: () => people, clock: () => now });
    const created = await (await send(host, 'POST', '/jobs', { clientOperationId: 'ui-a1', kind: 'ask', input: { question: '会場の鍵は' } })).json();
    const stateAt = async (ms: number) => {
      now = Date.parse('2026-12-16T03:00:00Z') + ms;
      const page = await (await send(host, 'GET', '/jobs?mine=1&limit=5')).json();
      return page.jobs.find((j: { id: string }) => j.id === created.job.id).state;
    };
    expect(await stateAt(DEMO_JOB_RUN_MS - 1)).toBe('queued');
    expect(await stateAt(DEMO_JOB_RUN_MS)).toBe('running');
    expect((await send(host, 'POST', `/jobs/${created.job.id}/cancel`, {})).status).toBe(409);
    expect(await stateAt(DEMO_JOB_DONE_MS)).toBe('done');

    const second = await (await send(host, 'POST', '/jobs', { clientOperationId: 'ui-a2', kind: 'ask', input: { question: '予算は' } })).json();
    const canceled = await send(host, 'POST', `/jobs/${second.job.id}/cancel`, {});
    expect((await canceled.json()).job.state).toBe('canceled');
    expect((await send(host, 'GET', '/nothing')).status).toBe(404);
    expect(network).not.toHaveBeenCalled();
  });

  it('only records a notice and a model switch (nothing is sent, the model stays as it is)', async () => {
    const admin: User[] = [{ ...people[0]!, canManageAccess: true }];
    const host = new DemoBotHost({ now: new Date().toISOString(), bridge, people: () => admin });
    const member = (await (await send(host, 'GET', '/members')).json()).members[0];
    const notice = await (await send(host, 'POST', '/notices', { clientOperationId: 'mail-approval:1:request:1', targetIds: [member.id], text: '承認の依頼が届いています。' })).json();
    expect(notice.job).toMatchObject({ kind: 'remind', op: 'notice', state: 'done' });
    expect(notice.job.result.message).toContain('実際には送っていません');
    expect((await send(host, 'POST', '/notices', { clientOperationId: 'x2', targetIds: ['discord-1'], text: '本文' })).status).toBe(400);
    const change = await send(host, 'POST', '/ai-model', { clientOperationId: 'ui-m1', model: 'other-model' });
    expect((await change.json()).change).toMatchObject({ state: 'done', model: 'other-model' });
    expect((await (await send(host, 'GET', '/meta')).json())).not.toHaveProperty('ai');
    const notAdmin = new DemoBotHost({ now: new Date().toISOString(), bridge, people: () => people });
    expect((await send(notAdmin, 'POST', '/ai-model', { clientOperationId: 'ui-m2', model: 'other-model' })).status).toBe(403);
    expect(host.calls).toContain('POST /notices');
  });

  it('answers 403 to an actor that is not a member', async () => {
    const host = new DemoBotHost({ now: new Date().toISOString(), bridge, people: () => people });
    const res = await host.fetch(`${DEMO_BOT_ORIGIN}${ASSISTANT_API_PREFIX}/meta`, { headers: { 'x-svc-actor': 'user-other' } });
    expect(res.status).toBe(403);
  });

  it('drafts tasks in the shape the server passes on, for any outline and roster', () => {
    const now = Date.parse('2026-12-16T03:00:00Z');
    const roster = [
      { id: 'user-a', name: '委員 A', departments: ['kikaku'], lead: 2, helper: 0, overdue: 0, history: [] },
      { id: 'user-b', name: '委員 B', departments: [], lead: 0, helper: 1, overdue: 1, history: [] },
      { id: 'user-c', name: '委員 C', departments: [], lead: 0, helper: 0, overdue: 0, history: [] },
    ];
    const cases: Record<string, unknown>[] = [
      { overview: '受付の準備', roster },
      { overview: '名札を作る。名簿を確かめる。', roster: [] },
      { overview: '片付け。テントの撤去、ゴミの回収、借りた物品の返却まで。', roster, deadline: '2026-12-20', tags: ['kaijo'] },
      { overview: '看板を立てる', roster, parent: { id: 'task-1', title: '会場の設営' }, deadline: '2020-01-01' },
    ];
    for (const input of cases) {
      const draft = taskDraftFor(input, now);
      expect(browserDraft(draft), JSON.stringify(input)).not.toBeNull();
    }
    const split = taskDraftFor(cases[2]!, now);
    expect(split.parent?.title).toBe('片付け');
    expect(split.items.map((i) => i.title)).toEqual(['テントの撤去', 'ゴミの回収', '借りた物品の返却']);
    expect(split.items[0]!.assigneeId).toBe('user-c');
    expect(split.items.every((i) => i.deadline === '2026-12-20' && i.tags[0] === 'kaijo')).toBe(true);
    const under = taskDraftFor(cases[3]!, now);
    expect(under.parent).toBeNull();
    expect(under.parentTask).toEqual({ id: 'task-1', title: '会場の設営' });
    expect(under.items.every((i) => i.deadline === null)).toBe(true);
  });
});
