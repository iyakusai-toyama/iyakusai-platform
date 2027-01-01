import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AssistantServiceClient } from '../../src/server/assistant/client.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp, SESSION_COOKIE } from '../../src/server/http/app.js';
import { parseTaskBridge } from '../../src/server/tasks/bridge.js';
import { jstDate } from '../../src/shared/calendar.js';
import { EDITOR_A, EDITOR_C, TEST_HOST, TEST_PORT, VIEWER_B, seedState } from '../helpers.js';
import { startAssistantFake, OUTSIDER_ACTOR, type AssistantFake } from '../assistant-fake.js';

type Method = 'GET' | 'POST';

// Bot tab API (../docs/contracts/bot-front.md §4) against the synthetic Bot-host double. The double
// verifies every signature, so a call that reaches it proves the signed path and actor are right.
// VIEWER_B is bound to an actor the double refuses (not a committee member); EDITOR_C has no binding.

const BRIDGE = parseTaskBridge(
  JSON.stringify({
    version: 1,
    bindings: [
      { principalId: EDITOR_A, taskUserId: 'user-member-a1' },
      { principalId: VIEWER_B, taskUserId: OUTSIDER_ACTOR },
    ],
  }),
);
const JOB = /^j_[a-z0-9]{20}$/;

let fake: AssistantFake;
let app: FastifyInstance;

async function start(options: { enabled?: boolean; timeoutMs?: number; longTimeoutMs?: number } = {}) {
  fake = await startAssistantFake();
  const store = new StateStore(await seedState(), null);
  const client = new AssistantServiceClient({ baseUrl: fake.url, key: fake.key, timeoutMs: options.timeoutMs ?? 2_000, longTimeoutMs: options.longTimeoutMs ?? 3_000 });
  app = await buildApp({
    store,
    listenPort: TEST_PORT,
    clock: () => new Date().toISOString(),
    ...(options.enabled === false ? {} : { assistant: { client, bridge: BRIDGE } }),
  });
}

beforeEach(async () => {
  await start();
});
afterEach(async () => {
  // Some tests close the double or the app themselves to simulate an outage; closing twice is harmless here.
  await app.close().catch(() => undefined);
  await fake.close().catch(() => undefined);
});

async function call(userId: string | null, method: Method, url: string, body?: unknown) {
  const res = await app.inject({
    method,
    url,
    headers: { host: TEST_HOST, ...(userId ? { cookie: `${SESSION_COOKIE}=${userId}` } : {}) },
    ...(body !== undefined ? { payload: body as object } : {}),
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let json: any;
  try {
    json = res.json();
  } catch {
    json = null;
  }
  return { status: res.statusCode, json, raw: res.body, headers: res.headers };
}

const askBody = (question: string, extra: Record<string, unknown> = {}) => ({
  clientOperationId: randomUUID(),
  kind: 'ask',
  input: { question, ...extra },
});

describe('access and feature state', () => {
  it('requires a signed-in committee member', async () => {
    const res = await call(null, 'GET', '/api/assistant/meta');
    expect(res.status).toBe(401);
    expect(fake.calls).toHaveLength(0);
  });

  it('answers ASSISTANT_DISABLED (404) when the Bot host is not configured', async () => {
    await app.close();
    await fake.close();
    await start({ enabled: false });
    const res = await call(EDITOR_A, 'GET', '/api/assistant/meta');
    expect(res.status).toBe(404);
    expect(res.json.error).toBe('ASSISTANT_DISABLED');
    expect(fake.calls).toHaveLength(0);
  });

  it('refuses a signed-in person without a Discord task identity (403, nothing is sent)', async () => {
    const res = await call(EDITOR_C, 'GET', '/api/assistant/summary');
    expect(res.status).toBe(403);
    expect(res.json.error).toBe('forbidden');
    expect(fake.calls).toHaveLength(0);
  });

  it('passes the Bot host answer through, signed for the bound actor', async () => {
    const meta = await call(EDITOR_A, 'GET', '/api/assistant/meta');
    expect(meta.status).toBe(200);
    expect(meta.json.features.ask).toBe(true);
    expect(meta.json.reminderChannels[0].id).toBe('1000000000000000001');
    const summary = await call(EDITOR_A, 'GET', '/api/assistant/summary');
    expect(summary.json).toEqual({ pendingCandidates: 2, reminders: { overdue: 1, today: 3, upcoming7d: 4 } });
    expect(fake.calls.every((c) => c.actor === 'user-member-a1')).toBe(true);
    expect(fake.calls[0]!.path).toBe('/api/integration/v1/assistant/meta');
  });

  it('keeps the Bot host message for a refusal of the committee check (its own 403 code)', async () => {
    const res = await call(VIEWER_B, 'GET', '/api/assistant/summary');
    expect(res.status).toBe(403);
    expect(res.json.error).toBe('FORBIDDEN');
    expect(res.json.message).toBe('この操作は委員だけができます。');
  });

  it.each(['unavailable', 'unauthorized', 'not-json'] as const)('answers ASSISTANT_UNAVAILABLE (503) when the Bot host fails: %s', async (fault) => {
    fake.fault = fault;
    const res = await call(EDITOR_A, 'GET', '/api/assistant/meta');
    expect(res.status).toBe(503);
    expect(res.json.error).toBe('ASSISTANT_UNAVAILABLE');
  });

  it('answers 503 when the Bot host is not running at all', async () => {
    await fake.close();
    const res = await call(EDITOR_A, 'GET', '/api/assistant/summary');
    expect(res.status).toBe(503);
    expect(res.json.error).toBe('ASSISTANT_UNAVAILABLE');
  });
});

describe('what the AI was used for (contract §13)', () => {
  const copy = () => {
    const now = new Date();
    return {
      updatedAt: now.toISOString(),
      usdJpy: 160,
      sources: { bot: '2026-07-13', minutes: null },
      rows: [{ date: jstDate(now), use: '/ask', model: 'm1', calls: 2, tokensIn: 30, tokensOut: 4, usd: 0.5, user: '合成 花子' }],
    };
  };

  it('tells what is left of the week, and leaves out only the week when its shape is not known', async () => {
    const week = { at: new Date().toISOString(), used: 0.25, resetsAt: new Date(Date.now() + 86_400_000).toISOString() };
    for (const [given, left] of [[week, 75], [{ ...week, used: '25%' }, undefined], [undefined, undefined]] as const) {
      fake.usage = { ...copy(), week: given };
      const { usage } = (await call(EDITOR_A, 'GET', '/api/assistant/usage')).json;
      expect([usage.week?.left, usage.totals.calls]).toEqual([left, 2]);
    }
  });

  it('answers the figures of the period asked for, 28 days when none is, as the bound actor', async () => {
    fake.usage = copy();
    const res = await call(EDITOR_A, 'GET', '/api/assistant/usage');
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ days: 28, usage: { usdJpy: 160, stale: false, totals: { calls: 2, tokensIn: 30, tokensOut: 4, usd: 0.5 }, uses: [{ key: '/ask', calls: 2 }] } });
    expect(res.json.usage.daily).toHaveLength(28);
    expect(res.raw).not.toContain('花子');
    expect((await call(EDITOR_A, 'GET', '/api/assistant/usage?days=90')).json.usage.daily).toHaveLength(90);
    expect(fake.calls.at(-1)).toMatchObject({ path: '/api/integration/v1/assistant/usage', actor: 'user-member-a1' });
    expect((await call(EDITOR_A, 'GET', '/api/assistant/usage?days=8')).status).toBe(400);
  });

  it('has no figures from a Bot host before this screen, one just started, or an answer of another shape', async () => {
    for (const usage of [undefined, null, { ...copy(), rows: 'x' }]) {
      fake.usage = usage;
      const res = await call(EDITOR_A, 'GET', '/api/assistant/usage');
      expect([res.status, res.json.usage]).toEqual([200, null]);
    }
  });

  it('is for the committee, and says so when the Bot host is down', async () => {
    fake.usage = copy();
    expect((await call(VIEWER_B, 'GET', '/api/assistant/usage')).status).toBe(403);
    fake.fault = 'unavailable';
    expect((await call(EDITOR_A, 'GET', '/api/assistant/usage')).json.error).toBe('ASSISTANT_UNAVAILABLE');
  });
});

describe('input checks (contract §3-2, §3-4)', () => {
  it('rejects empty, overlong and out-of-list input before anything is sent', async () => {
    const bad = [
      askBody('   \u0007  '),
      askBody('あ'.repeat(10_001)),
      askBody('質問', { model: 'GPT 5' }), // the form only: which models exist is the Bot host's list (meta.models)
      askBody('質問', { effort: 'extreme' }),
      askBody('質問', { tone: 'x'.repeat(1001) }),
      { clientOperationId: randomUUID(), kind: 'remind', input: { question: '質問' } },
      { clientOperationId: randomUUID(), kind: 'ask', input: { question: '質問', extra: true } },
      { clientOperationId: 'short', kind: 'ask', input: { question: '質問' } },
    ];
    for (const body of bad) {
      const res = await call(EDITOR_A, 'POST', '/api/assistant/jobs', body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    expect(fake.calls).toHaveLength(0);
  });

  it('removes control characters before counting, and keeps tabs and line breaks', async () => {
    const res = await call(EDITOR_A, 'POST', '/api/assistant/jobs', askBody(`${'a'.repeat(9999)}\u0007\u0007`));
    expect(res.status).toBe(202);
    expect(res.json.job.input.question).toBe('a'.repeat(9999));
    const multi = await call(EDITOR_A, 'POST', '/api/assistant/jobs', askBody('一行目\n\t二行目\u0000'));
    expect(multi.json.job.input.question).toBe('一行目\n\t二行目');
  });

  it('sends the browser operation ID with the ui- prefix, and replays the same job on a retry', async () => {
    const body = askBody('同じ質問');
    const first = await call(EDITOR_A, 'POST', '/api/assistant/jobs', body);
    const again = await call(EDITOR_A, 'POST', '/api/assistant/jobs', body);
    expect(first.status).toBe(202);
    expect(again.json.job.id).toBe(first.json.job.id);
    expect(fake.calls.filter((c) => c.method === 'POST').every((c) => String(c.body?.clientOperationId).startsWith('ui-'))).toBe(true);
    expect(first.json.job.id).toMatch(JOB);
  });

  it('checks the doc, image and remind limits', async () => {
    const id = () => randomUUID();
    const doc = (content: string, extra: Record<string, unknown> = {}) => ({
      clientOperationId: id(),
      kind: 'doc',
      input: { docType: 'notice', content, format: 'docx', useSources: true, ...extra },
    });
    expect((await call(EDITOR_A, 'POST', '/api/assistant/jobs', doc('あ'.repeat(50_000)))).status).toBe(202);
    expect((await call(EDITOR_A, 'POST', '/api/assistant/jobs', doc('あ'.repeat(50_001)))).status).toBe(400);
    expect((await call(EDITOR_A, 'POST', '/api/assistant/jobs', doc('本文', { docType: 'letter' }))).status).toBe(400);
    expect((await call(EDITOR_A, 'POST', '/api/assistant/jobs', doc('本文', { format: 'pdf' }))).status).toBe(400);
    const image = (aspect: string) => ({ clientOperationId: id(), kind: 'image', input: { prompt: '医薬祭のポスター', aspect } });
    expect((await call(EDITOR_A, 'POST', '/api/assistant/jobs', image('16:9'))).status).toBe(202);
    expect((await call(EDITOR_A, 'POST', '/api/assistant/jobs', image('2:1'))).status).toBe(400);
    const reminder = (extra: Record<string, unknown>) => ({ clientOperationId: id(), text: '資料を印刷', due: '2026-10-20T18:00:00+09:00', ...extra });
    expect((await call(EDITOR_A, 'POST', '/api/assistant/reminders', reminder({ text: 'x'.repeat(1501) }))).status).toBe(400);
    expect((await call(EDITOR_A, 'POST', '/api/assistant/reminders', reminder({ targetId: '1000000000000000001' }))).status).toBe(400);
    expect((await call(EDITOR_A, 'POST', '/api/assistant/reminders', reminder({ repeat: 'hourly' }))).status).toBe(400);
    const noDue = { clientOperationId: id(), text: '資料を印刷' };
    expect((await call(EDITOR_A, 'POST', '/api/assistant/reminders', noDue)).status).toBe(400);
    expect((await call(EDITOR_A, 'POST', '/api/assistant/reminders', reminder({ targetId: 'discord-1000000000000000001', repeat: 'weekly', channelId: '1000000000000000001' }))).status).toBe(200);
  });

  it('accepts a ten-thousand-character return comment and needs no comment for ok', async () => {
    const act = (action: string, body: Record<string, unknown>) => call(EDITOR_A, 'POST', `/api/assistant/candidates/3/${action}`, { clientOperationId: randomUUID(), ...body });
    expect((await act('return', {})).status).toBe(400);
    expect((await act('return', { comment: '   ' })).status).toBe(400);
    expect((await act('return', { comment: '済'.repeat(10_001) })).status).toBe(400);
    expect((await act('return', { comment: '済'.repeat(10_000) })).status).toBe(200);
    expect((await act('ok', {})).status).toBe(200);
    // 完了済みとして閉じる (2026-12-12) goes to the Bot host as its own action, with nothing else to fill in.
    const done = await act('done', {});
    expect(done.status).toBe(200);
    expect(done.json.job.op).toBe('done');
    expect(fake.calls.at(-1)).toMatchObject({ method: 'POST', path: expect.stringMatching(/\/candidates\/3\/done$/) });
    expect((await call(EDITOR_A, 'POST', '/api/assistant/candidates/3/merge', { clientOperationId: randomUUID() })).status).toBe(400);
    expect((await call(EDITOR_A, 'POST', '/api/assistant/candidates/abc/ok', { clientOperationId: randomUUID() })).status).toBe(400);
  });

  it('checks job IDs, similar questions and list paging', async () => {
    expect((await call(EDITOR_A, 'GET', '/api/assistant/jobs/not-a-job')).status).toBe(400);
    expect((await call(EDITOR_A, 'GET', '/api/assistant/similar')).status).toBe(400);
    expect((await call(EDITOR_A, 'GET', '/api/assistant/jobs?kind=remind')).status).toBe(400);
    expect((await call(EDITOR_A, 'GET', '/api/assistant/jobs?limit=500')).status).toBe(400);
    const list = await call(EDITOR_A, 'GET', '/api/assistant/jobs?kind=ask&mine=1&limit=5');
    expect(list.status).toBe(200);
    expect(list.json).toEqual({ jobs: [], next: null });
    expect(fake.calls.at(-1)!.path).toBe('/api/integration/v1/assistant/jobs?kind=ask&mine=1&limit=5');
  });
});

describe('AI model switch (2026-11-21, contract §10)', () => {
  it('sends the model with the ui- operation ID and passes done (200) and pending (202) through', async () => {
    const op = randomUUID().replace(/-/g, '');
    const done = await call(EDITOR_A, 'POST', '/api/assistant/ai-model', { clientOperationId: op, model: 'glm-5.3' });
    expect(done.status).toBe(200);
    expect(done.json.change).toEqual({ id: `ui-${op}`, state: 'done', model: 'glm-5.3', previous: 'gemini-4-argon' });
    const sent = fake.calls.at(-1)!;
    expect([sent.method, sent.path, sent.actor]).toEqual(['POST', '/api/integration/v1/assistant/ai-model', 'user-member-a1']);
    expect(sent.body).toEqual({ clientOperationId: `ui-${op}`, model: 'glm-5.3' });
    const pending = await call(EDITOR_A, 'POST', '/api/assistant/ai-model', { clientOperationId: randomUUID().replace(/-/g, ''), model: 'claude-haiku-5-5' });
    expect(pending.status).toBe(202);
    expect(pending.json.change.state).toBe('pending');
  });

  it('passes a Go model chosen for one question or document to the Bot host (it checks the list)', async () => {
    const ask = await call(EDITOR_A, 'POST', '/api/assistant/jobs', askBody('会場の予約方法', { model: 'glm-5.3' }));
    expect(ask.status).toBe(202);
    expect((fake.calls.at(-1)!.body as { input: { model: string } }).input.model).toBe('glm-5.3');
    const before = fake.calls.length;
    expect((await call(EDITOR_A, 'POST', '/api/assistant/jobs', askBody('会場の予約方法', { model: 'GLM 5.3' }))).status).toBe(400);
    expect(fake.calls.length).toBe(before);
  });

  it('checks the input before anything is sent, and keeps the Bot host refusal for outsiders', async () => {
    const before = fake.calls.length;
    for (const body of [
      { clientOperationId: 'short', model: 'glm-5.3' },
      { clientOperationId: randomUUID().replace(/-/g, ''), model: 'GLM 5.3' },
      { clientOperationId: randomUUID().replace(/-/g, ''), model: 'glm-5.3', extra: 1 },
      { model: 'glm-5.3' },
    ]) {
      expect((await call(EDITOR_A, 'POST', '/api/assistant/ai-model', body)).status).toBe(400);
    }
    expect(fake.calls.length).toBe(before);
    const outsider = await call(VIEWER_B, 'POST', '/api/assistant/ai-model', { clientOperationId: randomUUID().replace(/-/g, ''), model: 'glm-5.3' });
    expect(outsider.status).toBe(403);
  });
});

describe('job results and links', () => {
  it('rebuilds file links, keeps only allowed files and drops badly named ones', async () => {
    const created = await call(EDITOR_A, 'POST', '/api/assistant/jobs', askBody('資料の質問'));
    const jobId = created.json.job.id as string;
    fake.complete(jobId, {
      text: '-# 参照: 資料\n**結論**',
      files: [
        { name: '回答 (1).docx', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', size: 12, url: `/assistant/files/${jobId}/x` },
        { name: 'draw.svg', mime: 'image/svg+xml', size: 1, url: `/assistant/files/${jobId}/draw.svg` },
        { name: '../secret.txt', mime: 'text/plain', size: 1, url: '/assistant/files/x' },
      ],
    });
    const res = await call(EDITOR_A, 'GET', `/api/assistant/jobs/${jobId}`);
    expect(res.status).toBe(200);
    expect(res.json.job.state).toBe('done');
    expect(res.json.job.result.text).toBe('-# 参照: 資料\n**結論**');
    expect(res.json.job.result.files).toEqual([
      {
        name: '回答 (1).docx',
        mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        size: 12,
        url: `/api/assistant/files/${jobId}/${encodeURIComponent('回答 (1).docx')}`,
      },
    ]);
  });
});

describe('files (contract §4: Content-Type allow-list, attachment, 20 MB)', () => {
  const FILE = `j_${'0'.repeat(20)}`;
  const cases: [string, string, string][] = [
    ['image.png', 'image/png', 'image/png'],
    ['photo.jpg', 'image/jpeg', 'image/jpeg'],
    ['card.webp', 'image/webp', 'image/webp'],
    ['回答.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
    ['memo.md', 'text/markdown; charset=utf-8', 'text/markdown; charset=utf-8'],
    ['memo.txt', 'text/plain', 'text/plain; charset=utf-8'],
  ];

  it.each(cases)('passes %s as %s with attachment headers and nosniff', async (name, sent, expected) => {
    fake.files.set(`${FILE}/${name}`, { type: sent, body: Buffer.from('synthetic') });
    const res = await call(EDITOR_A, 'GET', `/api/assistant/files/${FILE}/${encodeURIComponent(name)}`);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe(expected);
    expect(String(res.headers['content-disposition'])).toMatch(/^attachment; filename="/);
    expect(String(res.headers['content-disposition'])).toContain(`filename*=UTF-8''${encodeURIComponent(name)}`);
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['content-security-policy']).toBe("default-src 'none'; sandbox");
    expect(res.raw).toBe('synthetic');
  });

  it.each([
    ['page.html', 'text/html'],
    ['draw.svg', 'image/svg+xml'],
    ['data.json', 'application/json'],
  ])('refuses %s (%s) with 502 ASSISTANT_FILE_REJECTED', async (name, type) => {
    fake.files.set(`${FILE}/${name}`, { type, body: Buffer.from('<script>x</script>') });
    const res = await call(EDITOR_A, 'GET', `/api/assistant/files/${FILE}/${name}`);
    expect(res.status).toBe(502);
    expect(res.json.error).toBe('ASSISTANT_FILE_REJECTED');
    expect(res.raw).not.toContain('<script>');
  });

  it('refuses a file over 20 MB', async () => {
    fake.files.set(`${FILE}/big.png`, { type: 'image/png', body: Buffer.alloc(20 * 1024 * 1024 + 1) });
    const res = await call(EDITOR_A, 'GET', `/api/assistant/files/${FILE}/big.png`);
    expect(res.status).toBe(502);
    expect(res.json.error).toBe('ASSISTANT_FILE_REJECTED');
  });

  it('answers 404 for a file the Bot host does not have', async () => {
    const res = await call(EDITOR_A, 'GET', `/api/assistant/files/${FILE}/missing.png`);
    expect(res.status).toBe(404);
    expect(res.json.error).toBe('NOT_FOUND');
  });
});

describe('timeouts (contract §4: 8 s; 12 s for reminder and candidate writes)', () => {
  it('gives up on a read after its timeout, but waits longer for a reminder write', async () => {
    await app.close();
    await fake.close();
    await start({ timeoutMs: 80, longTimeoutMs: 800 });
    fake.fault = 'slow';
    fake.slowMs = 300;
    const read = await call(EDITOR_A, 'GET', '/api/assistant/meta');
    expect(read.status).toBe(503);
    expect(read.json.error).toBe('ASSISTANT_UNAVAILABLE');
    const write = await call(EDITOR_A, 'POST', '/api/assistant/reminders', { clientOperationId: randomUUID(), text: '資料を印刷', due: '2026-10-20T18:00:00+09:00' });
    expect(write.status).toBe(200);
  });
});

describe('reminders and candidates', () => {
  it('creates a reminder and returns the finished job with its reminder', async () => {
    const res = await call(EDITOR_A, 'POST', '/api/assistant/reminders', {
      clientOperationId: randomUUID(),
      text: '資料を印刷',
      due: '2026-10-20T18:00:00+09:00',
      repeat: 'none',
    });
    expect(res.status).toBe(200);
    expect(res.json.job.result.reminder.text).toBe('資料を印刷');
    expect(res.json.job.result.message).toBe('リマインドを登録しました。');
  });

  it('completes and deletes a reminder by its ID', async () => {
    const done = await call(EDITOR_A, 'POST', '/api/assistant/reminders/7/done', { clientOperationId: randomUUID() });
    expect(done.json.job.result.message).toBe('完了にしました。');
    const del = await call(EDITOR_A, 'POST', '/api/assistant/reminders/7/delete', { clientOperationId: randomUUID() });
    expect(del.json.job.result.message).toBe('削除しました。');
    expect((await call(EDITOR_A, 'POST', '/api/assistant/reminders/seven/done', { clientOperationId: randomUUID() })).status).toBe(400);
  });

  it('lists open candidates, with only https Discord links', async () => {
    const res = await call(EDITOR_A, 'GET', '/api/assistant/candidates?state=open');
    expect(res.status).toBe(200);
    expect(res.json.candidates[0]).toMatchObject({ id: 3, actions: ['ok', 'ng', 'done', 'return'], closedAs: null, discordUrl: 'https://discord.com/channels/1000000000000000010/1000000000000000011/1000000000000000012' });
    expect((await call(EDITOR_A, 'GET', '/api/assistant/candidates?state=all')).status).toBe(400);
  });

  // 完了済みとして閉じる (2026-12-12): the Bot host offers done on a waiting candidate and says how a closed one was closed.
  it('passes on only the candidate actions and the closing word this version knows', async () => {
    try {
      // A newer Bot host with an action this version has no button for: it is left out, the rest stays in order.
      fake.candidatePatch = { actions: ['ok', 'ng', 'done', 'archive', 'return'] };
      expect((await call(EDITOR_A, 'GET', '/api/assistant/candidates')).json.candidates[0].actions).toEqual(['ok', 'ng', 'done', 'return']);
      // An older Bot host: no done, no closedAs at all.
      fake.candidatePatch = { actions: ['ok', 'ng', 'return'], closedAs: undefined };
      const old = (await call(EDITOR_A, 'GET', '/api/assistant/candidates')).json.candidates[0];
      expect(old.actions).toEqual(['ok', 'ng', 'return']);
      expect(old.closedAs).toBeNull();
      // A closed candidate: done is passed on, anything else is not a closing word here.
      fake.candidatePatch = { state: 'rejected', actions: [], closedAs: 'done' };
      expect((await call(EDITOR_A, 'GET', '/api/assistant/candidates?state=recent')).json.candidates[0]).toMatchObject({ state: 'rejected', actions: [], closedAs: 'done' });
      fake.candidatePatch = { state: 'rejected', actions: 'ok', closedAs: 'merged' };
      expect((await call(EDITOR_A, 'GET', '/api/assistant/candidates?state=recent')).json.candidates[0]).toMatchObject({ actions: [], closedAs: null });
    } finally {
      fake.candidatePatch = {};
    }
  });

  it('cancels my queued request through the Bot host; a request that is no longer queued cannot be cancelled', async () => {
    const created = await call(EDITOR_A, 'POST', '/api/assistant/jobs', askBody('取り消す依頼'));
    const id = created.json.job.id as string;
    const cancelled = await call(EDITOR_A, 'POST', `/api/assistant/jobs/${id}/cancel`, {});
    expect(cancelled.status).toBe(200);
    expect(cancelled.json.job.state).toBe('canceled');
    const again = await call(EDITOR_A, 'POST', `/api/assistant/jobs/${id}/cancel`, {});
    expect(again.status).toBe(409);
    expect(again.json.error).toBe('CONFLICT');
  });

  // The AI's RACI suggestion (2026-12-19): passed on in the known shape only; 起票する carries what was taken off.
  it('passes the RACI suggestion in the known shape and sends the unticked entries with ok only', async () => {
    const entry = (key: string, basis: unknown[]) => ({ key, kind: 'user', id: 'discord-1000000000000000001', name: '編集担当A', facts: '企画課｜主担当 1・副担当 0', basis });
    try {
      fake.candidatePatch = { raci: { responsible: entry('R:user:discord-1000000000000000001', ['dept', 'newer-mark']), accountable: [], consulted: [], informed: [] } };
      const shown = (await call(EDITOR_A, 'GET', '/api/assistant/candidates')).json.candidates[0];
      expect(shown.raci.responsible.basis).toEqual(['dept']);
      // The facts and the others (2026-12-27); odd ones are left out and the suggestion stays.
      const suggested = { responsible: { ...entry('R:user:discord-1000000000000000001', ['post']), details: ['会計課長'] }, accountable: [], consulted: [], informed: [] };
      const others = { responsible: [], accountable: [entry('A:user:discord-1000000000000000002', ['task'])], consulted: [], informed: [] };
      fake.candidatePatch = { raci: { ...suggested, alternatives: others } };
      expect((await call(EDITOR_A, 'GET', '/api/assistant/candidates')).json.candidates[0].raci).toEqual({ ...suggested, alternatives: others });
      fake.candidatePatch = { raci: { ...suggested, alternatives: { responsible: 'x' } } };
      expect((await call(EDITOR_A, 'GET', '/api/assistant/candidates')).json.candidates[0].raci).toEqual(suggested);
      // 副担当, and what a return asked for that could not be settled (2026-12-28).
      const returned = { ...suggested, helpers: [entry('H:user:discord-1000000000000000002', ['comment'])], missed: [{ role: 'A', name: '不明', why: 'none' }] };
      fake.candidatePatch = { raci: returned, assigneeKnown: false };
      const back = (await call(EDITOR_A, 'GET', '/api/assistant/candidates')).json.candidates[0];
      expect(back.raci).toEqual(returned);
      expect(back.assigneeKnown).toBe(false);
      fake.candidatePatch = { raci: { ...suggested, missed: [{ role: 'X', name: '', why: 'none' }] }, assigneeKnown: 'no' };
      const odd = (await call(EDITOR_A, 'GET', '/api/assistant/candidates')).json.candidates[0];
      expect(odd.raci).toEqual(suggested);
      expect(odd).not.toHaveProperty('assigneeKnown');
      // A shape this version does not know is left out whole, never half shown.
      fake.candidatePatch = { raci: { responsible: entry('R:user:<b>', ['dept']), accountable: [], consulted: [], informed: [] } };
      expect((await call(EDITOR_A, 'GET', '/api/assistant/candidates')).json.candidates[0]).not.toHaveProperty('raci');
      fake.candidatePatch = { raci: 'R: 編集担当A' };
      expect((await call(EDITOR_A, 'GET', '/api/assistant/candidates')).json.candidates[0]).not.toHaveProperty('raci');
    } finally {
      fake.candidatePatch = {};
    }
    const act = (action: string, body: Record<string, unknown>) => call(EDITOR_A, 'POST', `/api/assistant/candidates/3/${action}`, { clientOperationId: randomUUID(), ...body });
    expect((await act('ok', { raci: { skip: ['C:dept:kaikei', 'R:user:discord-1000000000000000001'] } })).status).toBe(200);
    expect(fake.calls.at(-1)?.body).toMatchObject({ raci: { skip: ['C:dept:kaikei', 'R:user:discord-1000000000000000001'] } });
    // 副担当 (2026-12-28) has its own letter.
    expect((await act('ok', { raci: { skip: ['H:user:discord-1000000000000000001'] } })).status).toBe(200);
    // The others picked (2026-12-27) go with them, in the same keys.
    expect((await act('ok', { raci: { skip: [], pick: ['C:dept:kaikei'] } })).status).toBe(200);
    expect(fake.calls.at(-1)?.body).toMatchObject({ raci: { skip: [], pick: ['C:dept:kaikei'] } });
    expect((await act('ok', { raci: { skip: [], pick: ['C:dept:'] } })).status).toBe(400);
    expect((await act('ng', { raci: { skip: [] } })).status).toBe(400);
    expect((await act('ok', { raci: { skip: ['X:dept:kaikei'] } })).status).toBe(400);
    expect((await act('ok', { raci: { add: ['A:dept:kaikei'] } })).status).toBe(400);
    const many = Array.from({ length: 21 }, (_, n) => `C:user:discord-${n}`);
    expect((await act('ok', { raci: { skip: many } })).status).toBe(200);
    expect(fake.calls.at(-1)?.body).toMatchObject({ raci: { skip: many } });
  });

  it('keeps a suggestion with a long name and many words behind it', async () => {
    const wordy = { key: 'R:user:discord-1000000000000000001', kind: 'user', id: 'discord-1000000000000000001', name: '合'.repeat(100), facts: '企画課'.repeat(80), basis: Array.from({ length: 14 }, () => 'task'), details: Array.from({ length: 10 }, () => '似たタスクの主担当'.repeat(20)) };
    const raci = { responsible: wordy, accountable: [], consulted: [], informed: [], missed: [{ role: 'C', name: '名'.repeat(120), why: 'none' }] };
    fake.candidatePatch = { raci };
    expect((await call(EDITOR_A, 'GET', '/api/assistant/candidates')).json.candidates[0].raci).toEqual(raci);
  });

  it('approves a candidate and shows the task message from the Bot host', async () => {
    const res = await call(EDITOR_A, 'POST', '/api/assistant/candidates/3/ok', { clientOperationId: randomUUID() });
    expect(res.status).toBe(200);
    expect(res.json.job.result.message).toBe('起票しました。');
    expect(res.json.job.result.taskNumber).toBe(42);
  });
});

// Finding task candidates by hand (2026-12-07): the list carries the run's state, and a button starts a run.
describe('finding task candidates by hand', () => {
  it('passes the run state in the known shape only', async () => {
    const res = await call(EDITOR_A, 'GET', '/api/assistant/candidates?state=open');
    expect(res.status).toBe(200);
    expect(res.json.screening).toEqual({
      canRun: true,
      state: 'idle',
      requestedAt: null,
      requestedBy: null,
      lastRun: { startedAt: '2026-12-07T09:00:05+00:00', finishedAt: '2026-12-07T09:01:10+00:00', status: 'ok', messages: 12, candidates: 3, auto: 1, review: 1 },
      backlog: 4,
    });
  });

  it('keeps the run state for a display name of decorated letters (two UTF-16 units each), and drops only an odd name', async () => {
    const fancy = '𝕋'.repeat(20) + '🎪'.repeat(12);
    fake.screening = { canRun: true, state: 'requested', requestedAt: '2026-12-07T10:00:00+00:00', requestedBy: fancy, lastRun: null, backlog: 0 };
    const res = await call(EDITOR_A, 'GET', '/api/assistant/candidates');
    expect(res.json.screening.state).toBe('requested');
    expect(res.json.screening.requestedBy).toBe(fancy);
    fake.screening = { canRun: true, state: 'requested', requestedAt: '2026-12-07T10:00:00+00:00', requestedBy: '𝕋'.repeat(50), lastRun: null, backlog: 0 };
    expect((await call(EDITOR_A, 'GET', '/api/assistant/candidates')).json.screening.requestedBy).toBe('𝕋'.repeat(40));
    fake.screening = { canRun: true, state: 'requested', requestedAt: '2026-12-07T10:00:00+00:00', requestedBy: 7, lastRun: null, backlog: 0 };
    const odd = (await call(EDITOR_A, 'GET', '/api/assistant/candidates')).json.screening;
    expect(odd.state).toBe('requested');
    expect(odd.requestedBy).toBeNull();
  });

  it('hides the run state when the Bot host says something unknown or nothing (an older Bot)', async () => {
    fake.screening = { canRun: true, state: 'paused', requestedAt: null, requestedBy: null, lastRun: null, backlog: 0 };
    expect((await call(EDITOR_A, 'GET', '/api/assistant/candidates')).json.screening).toBeNull();
    fake.screening = undefined;
    const old = await call(EDITOR_A, 'GET', '/api/assistant/candidates');
    expect(old.status).toBe(200);
    expect(old.json.screening).toBeNull();
    expect(old.json.candidates).toHaveLength(1);
  });

  it('starts a run through the Bot host with the prefixed operation id only', async () => {
    const operation = randomUUID();
    const res = await call(EDITOR_A, 'POST', '/api/assistant/screening/run', { clientOperationId: operation });
    expect(res.status).toBe(200);
    expect(res.json.job.op).toBe('run');
    expect(res.json.job.result.message).toBe('タスク候補の抽出を依頼しました。');
    const sent = fake.calls.find((c) => c.method === 'POST' && c.path.endsWith('/screening/run'));
    expect(sent?.body).toEqual({ clientOperationId: `ui-${operation}` });
    expect((await call(EDITOR_A, 'POST', '/api/assistant/screening/run', { clientOperationId: randomUUID(), lookbackHours: 72 })).status).toBe(400);
    expect((await call(EDITOR_A, 'POST', '/api/assistant/screening/run', { clientOperationId: randomUUID(), withRoster: 'yes' })).status).toBe(400);
    // Asked for the RACI roster (2026-12-19) on a server without the Task service: the run starts without it.
    const bare = randomUUID();
    expect((await call(EDITOR_A, 'POST', '/api/assistant/screening/run', { clientOperationId: bare, withRoster: true })).status).toBe(200);
    expect(fake.calls.filter((c) => c.path.endsWith('/screening/run')).at(-1)?.body).toEqual({ clientOperationId: `ui-${bare}` });
    expect((await call(EDITOR_A, 'POST', '/api/assistant/screening/run', {})).status).toBe(400);
  });

  it('does not let a person without a Bot identity start a run', async () => {
    const before = fake.calls.length;
    const res = await call(EDITOR_C, 'POST', '/api/assistant/screening/run', { clientOperationId: randomUUID() });
    expect(res.status).toBe(403);
    expect(fake.calls.length).toBe(before);
  });
});
