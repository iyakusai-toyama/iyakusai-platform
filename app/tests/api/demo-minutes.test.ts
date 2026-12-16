import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import type { MinutesDetail, MinutesListResponse, MinutesMeta } from '../../src/shared/minutes.js';
import { loadConfig } from '../../src/server/config.js';
import { DEMO_MINUTES_DIR, FULL_USER_ID } from '../../src/server/demo-extras/context.js';
import { DEMO_MINUTES_IDS } from '../../src/server/demo-extras/minutes.js';
import { SESSION_COOKIE } from '../../src/server/http/app.js';
import { WORKER_PATHS } from '../../src/server/minutes/routes.js';
import { composeServer, type ServerRuntime } from '../../src/server/runtime.js';
import { ADMIN, EDITOR_A, EDITOR_C, NOACCESS_D, TEST_HOST, VIEWER_B } from '../helpers.js';

// 議事録のデモ（2026-12-16, src/server/demo-extras/minutes.ts）: the demo with its full data has the Bot tab's minutes on a
// folder of its own, with a mock worker in this process that answers with fixed synthetic text as the screen reads. The
// real routes and store; nothing goes out (the global fetch is watched and must never be called). The basic demo has no
// minutes at all, and the access-only administrator is answered as if there were none. The real composition.

let dir: string;
let globalFetch: MockInstance<typeof fetch>;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'iyakusai-demo-minutes-'));
  globalFetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('the demo must not call the global fetch'));
});
afterEach(() => {
  globalFetch.mockRestore();
  rmSync(dir, { recursive: true, force: true });
});

const start = (data: 'full' | 'basic') => composeServer(loadConfig({ SMM_AUTH_MODE: 'demo', SMM_DATA_FILE: join(dir, 'state.json') }, { demoData: data }));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Res = { status: number; body: string; json: any; headers: Record<string, unknown>; raw: Buffer };

async function call(runtime: ServerRuntime, userId: string | null, method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, body?: unknown): Promise<Res> {
  const bytes = Buffer.isBuffer(body);
  const res = await runtime.app.inject({
    method,
    url,
    headers: {
      host: TEST_HOST,
      ...(userId ? { cookie: `${SESSION_COOKIE}=${userId}` } : {}),
      ...(bytes ? { 'content-type': 'application/octet-stream' } : body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(bytes ? { payload: body } : body !== undefined ? { payload: JSON.stringify(body) } : {}),
  });
  let json: unknown = null;
  try {
    json = res.json();
  } catch {
    // not JSON (the recording)
  }
  return { status: res.statusCode, body: res.body, json, headers: res.headers, raw: res.rawPayload };
}

const list = async (runtime: ServerRuntime, userId: string) => ((await call(runtime, userId, 'GET', '/api/minutes')).json as MinutesListResponse).items;
const detail = async (runtime: ServerRuntime, userId: string, id: string) => {
  const res = await call(runtime, userId, 'GET', `/api/minutes/${id}`);
  expect(res.status, res.body).toBe(200);
  return res.json as MinutesDetail;
};

/** Sends a few bytes standing in for a recording, as the screen does (open, one piece, make the meeting). */
async function upload(runtime: ServerRuntime, userId: string, title: string): Promise<MinutesDetail> {
  const audio = Buffer.from('RIFF0000WAVEfmt synthetic recording for the demo');
  const opened = await call(runtime, userId, 'POST', '/api/minutes/uploads', { filename: '会議.wav', type: 'audio/wav', bytes: audio.length });
  expect(opened.status, opened.body).toBe(201);
  const id = opened.json.uploadId as string;
  const piece = await call(runtime, userId, 'PUT', `/api/minutes/uploads/${id}?offset=0`, audio);
  expect(piece.status, piece.body).toBe(200);
  expect(piece.json).toEqual({ received: audio.length });
  const made = await call(runtime, userId, 'POST', '/api/minutes', { uploadId: id, title, heldOn: '2026-12-16', visibility: 'members', viewers: [] });
  expect(made.status, made.body).toBe(201);
  return made.json as MinutesDetail;
}

describe('議事録 in the demo with its full data', () => {
  it('starts with six synthetic meetings, shown to the synthetic current members by who may read each', async () => {
    const runtime = await start('full');
    try {
      const meta = await call(runtime, FULL_USER_ID, 'GET', '/api/minutes/meta');
      expect(meta.status, meta.body).toBe(200);
      expect(meta.json as MinutesMeta).toMatchObject({ enabled: true, mock: true, canAdminister: true, audioRetentionDays: 90 });
      expect(meta.json.consentText).toContain('確定から90日');
      // The people who may be chosen: the synthetic current members, not the access-only administrator.
      expect((meta.json as MinutesMeta).people.map((p) => p.id).sort()).toEqual([EDITOR_A, EDITOR_C, FULL_USER_ID, NOACCESS_D, VIEWER_B].sort());
      // The demo's minutes record in the browser too.
      expect(String(meta.headers['permissions-policy'])).toContain('microphone=(self)');

      const ids = DEMO_MINUTES_IDS;
      const all = await list(runtime, FULL_USER_ID);
      expect(Object.fromEntries(all.map((m) => [m.id, m.stage]))).toEqual({
        [ids.assembly]: 'confirmed',
        [ids.publicity]: 'confirmed',
        [ids.relations]: 'confirmed',
        [ids.regular]: 'confirmed',
        [ids.board]: 'draft',
        [ids.failed]: 'failed',
      });
      // Who may read what: the board's minutes and the failed meeting are for the people chosen.
      expect((await list(runtime, NOACCESS_D)).map((m) => m.id).sort()).toEqual([ids.assembly, ids.publicity, ids.relations, ids.regular].sort());
      expect((await list(runtime, EDITOR_A)).map((m) => m.id)).toContain(ids.board);
      expect((await list(runtime, VIEWER_B)).map((m) => m.id)).toContain(ids.failed);
      expect((await call(runtime, NOACCESS_D, 'GET', `/api/minutes/${ids.board}`)).status).toBe(404);

      // The board's draft: the AI's guesses, one comment sent back and answered, one segment checked, quotes found.
      const board = await detail(runtime, FULL_USER_ID, ids.board);
      expect(board.transcript?.model).toBe('デモの模擬（定型文）');
      expect(board.suggest).toMatchObject({ status: 'done', changed: 1, requestedByName: '下書きのあと自動' });
      expect(board.transcript?.segments[7]?.suggestion).toBe('巡回は午前と午後で入れ替えて、昼の時間帯だけ五人にします。');
      expect(board.transcript?.segments[8]?.checked?.byName).toBe('全権限デモ');
      expect(board.reviews).toHaveLength(1);
      expect(board.reviews[0]).toMatchObject({ status: 'done', byName: '編集担当A' });
      expect(board.reviews[0]?.reply).toContain('申込書');
      expect(board.draft?.decisions).toHaveLength(3);
      expect(board.draft?.decisions.every((d) => d.evidence.every((e) => e.verified))).toBe(true);
      expect(board.can).toMatchObject({ edit: true, confirm: true, listen: true });

      // A correction after confirming: two versions, the second with its note.
      const relations = await detail(runtime, FULL_USER_ID, ids.relations);
      expect(relations.versions.map((v) => [v.no, v.note])).toEqual([
        [1, ''],
        [2, '看板の大きさの決定に、金額の目安は渉外課で別に決めることを書き足した。'],
      ]);
      expect(relations.body).toContain('金額の目安は渉外課で別に決める');
      // The recording confirmed long ago is gone; the others are kept for 90 days after the first confirmation.
      const assembly = await detail(runtime, FULL_USER_ID, ids.assembly);
      expect(assembly.audio.present).toBe(false);
      expect(assembly.can.listen).toBe(false);
      // An item the AI quoted that is not in the transcript is marked for checking (要確認).
      expect(assembly.draft?.topics[0]?.evidence.map((e) => e.verified)).toEqual([true, false]);
      const regular = await detail(runtime, FULL_USER_ID, ids.regular);
      expect(regular.audio.present).toBe(true);
      expect(regular.audio.deletesAt).not.toBeNull();
      const audio = await call(runtime, EDITOR_A, 'GET', `/api/minutes/${ids.regular}/audio`);
      expect(audio.status).toBe(200);
      expect(audio.headers['content-type']).toBe('audio/wav');
      expect(audio.raw.subarray(0, 4).toString('ascii')).toBe('RIFF');
      // The recordings are in the demo's own folder (the four kept, and the failed meeting's).
      expect(readdirSync(join(dir, DEMO_MINUTES_DIR, 'minutes-audio')).filter((f) => f.endsWith('.wav'))).toHaveLength(5);

      // The decision register takes the items of the confirmed minutes every member reads.
      const registered = await call(runtime, FULL_USER_ID, 'POST', `/api/minutes/${ids.regular}/decisions`, { items: [0], departments: ['board'], venue: 'regular' });
      expect(registered.status, registered.body).toBe(200);
      expect(registered.json.results).toHaveLength(1);

      // The access-only administrator has no minutes (as if they were off), and the worker's signed routes do not exist.
      expect((await call(runtime, ADMIN, 'GET', '/api/minutes/meta')).status).toBe(404);
      expect((await call(runtime, ADMIN, 'GET', '/api/minutes')).status).toBe(404);
      expect((await call(runtime, null, 'POST', WORKER_PATHS.claim, { stages: ['transcribe'] })).status).toBe(404);
      expect(globalFetch).not.toHaveBeenCalled();
    } finally {
      await runtime.app.close();
    }
  }, 60_000);

  it('makes a draft of an uploaded recording as the screen reads, reworks it after a comment and confirms it', async () => {
    const runtime = await start('full');
    try {
      const made = await upload(runtime, EDITOR_A, 'デモで取り込んだ会議');
      expect(made.stage).toBe('transcribe_wait');
      expect(existsSync(join(dir, DEMO_MINUTES_DIR, 'minutes-audio', `${made.id}.wav`))).toBe(true);
      // Each read moves the mock worker one step: the transcript, then the draft and the AI's guesses.
      expect((await detail(runtime, EDITOR_A, made.id)).stage).toBe('summarize_wait');
      const drafted = await detail(runtime, EDITOR_A, made.id);
      expect(drafted.stage).toBe('draft');
      expect(drafted.transcript?.segments.length).toBeGreaterThan(5);
      expect(drafted.body).toContain('# デモで取り込んだ会議');
      expect(drafted.draft?.decisions[0]?.evidence[0]?.verified).toBe(true);
      expect(drafted.suggest).toMatchObject({ status: 'done', changed: 1 });

      const sent = await call(runtime, EDITOR_A, 'POST', `/api/minutes/${made.id}/review`, { expectedVersion: drafted.version, comment: '要点をもう少し短くしてください。' });
      expect(sent.status, sent.body).toBe(200);
      expect(sent.json.stage).toBe('summarize_wait');
      const reworked = await detail(runtime, EDITOR_A, made.id);
      expect(reworked.stage).toBe('draft');
      expect(reworked.reviews[0]).toMatchObject({ status: 'done' });
      expect(reworked.reviews[0]?.reply).toContain('デモの模擬の手直し');
      expect(reworked.draft?.summary.startsWith('（デモの模擬の手直し）')).toBe(true);

      const confirmed = await call(runtime, EDITOR_A, 'POST', `/api/minutes/${made.id}/confirm`, { expectedVersion: reworked.version });
      expect(confirmed.status, confirmed.body).toBe(200);
      expect(confirmed.json.stage).toBe('confirmed');
      expect(confirmed.json.audio.deletesAt).not.toBeNull();

      // The failed meeting goes on with the fixed transcript once its recorder retries it.
      const retried = await call(runtime, EDITOR_C, 'POST', `/api/minutes/${DEMO_MINUTES_IDS.failed}/retry`);
      expect(retried.status, retried.body).toBe(200);
      expect(retried.json.stage).toBe('transcribe_wait');
      await detail(runtime, EDITOR_C, DEMO_MINUTES_IDS.failed);
      expect((await detail(runtime, EDITOR_C, DEMO_MINUTES_IDS.failed)).stage).toBe('draft');
      expect(globalFetch).not.toHaveBeenCalled();
    } finally {
      await runtime.app.close();
    }
  }, 60_000);

  it('keeps the recordings for the days of 設定 › 機能の設定, and counts the real recordings in its preview', async () => {
    const runtime = await start('full');
    try {
      const preview = async (days: number) => (await call(runtime, FULL_USER_ID, 'GET', `/api/feature-settings/minutes-retention/preview?days=${days}`)).json.deleted as number;
      // Confirmed 8, 27 and 60 days ago, the recordings still kept.
      expect(await preview(7)).toBe(3);
      expect(await preview(30)).toBe(1);
      expect(await preview(89)).toBe(0);
      const settings = (await call(runtime, FULL_USER_ID, 'GET', '/api/feature-settings')).json as { version: number };
      const saved = await call(runtime, FULL_USER_ID, 'PUT', '/api/feature-settings/minutes-retention', { value: 30, expectedVersion: settings.version });
      expect(saved.status, saved.body).toBe(200);
      const meta = (await call(runtime, EDITOR_A, 'GET', '/api/minutes/meta')).json as MinutesMeta;
      expect(meta.audioRetentionDays).toBe(30);
      expect(meta.consentText).toContain('確定から30日');
    } finally {
      await runtime.app.close();
    }
  }, 60_000);

  it('keeps what people did across a restart, and does not put back a synthetic meeting that was deleted', async () => {
    let runtime = await start('full');
    try {
      const board = await detail(runtime, FULL_USER_ID, DEMO_MINUTES_IDS.board);
      const removed = await call(runtime, FULL_USER_ID, 'DELETE', `/api/minutes/${DEMO_MINUTES_IDS.board}?expectedVersion=${board.version}`);
      expect(removed.status, removed.body).toBe(204);
    } finally {
      await runtime.app.close();
    }
    runtime = await start('full');
    try {
      const ids = (await list(runtime, FULL_USER_ID)).map((m) => m.id);
      expect(ids).toHaveLength(5);
      expect(ids).not.toContain(DEMO_MINUTES_IDS.board);
    } finally {
      await runtime.app.close();
    }
  }, 60_000);
});

describe('議事録 in the basic demo', () => {
  it('does not exist, and the pages may not use the microphone', async () => {
    const runtime = await start('basic');
    try {
      for (const user of [FULL_USER_ID, EDITOR_A, ADMIN]) {
        expect((await call(runtime, user, 'GET', '/api/minutes/meta')).status).toBe(404);
        expect((await call(runtime, user, 'GET', '/api/minutes')).status).toBe(404);
      }
      const meta = await call(runtime, EDITOR_A, 'GET', '/api/minutes/meta');
      expect(String(meta.headers['permissions-policy'])).toContain('microphone=()');
      expect((await call(runtime, null, 'POST', WORKER_PATHS.claim, { stages: ['transcribe'] })).status).toBe(404);
      expect(existsSync(join(dir, DEMO_MINUTES_DIR))).toBe(false);
    } finally {
      await runtime.app.close();
    }
  }, 60_000);
});
