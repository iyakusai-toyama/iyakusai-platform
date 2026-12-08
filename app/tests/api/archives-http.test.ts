import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ArchivesAccessStore } from '../../src/server/archives/access.js';
import { GchatArchive } from '../../src/server/archives/gchat.js';
import { demoArchiveSeed } from '../../src/server/archives/seed.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp, SESSION_COOKIE } from '../../src/server/http/app.js';
import { ADMIN, seedState, T0, TEST_HOST, TEST_PORT } from '../helpers.js';

// The ログ tab's past chat logs over HTTP in the demo composition (persona cookie). Synthetic logs and people only.

const OFFICER = 'u-officer';
const MEMBER = 'u-member';
const TEMP = 'u-temp-staff';

let dir: string;
let app: FastifyInstance;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Res = { status: number; json: any; type: string | undefined; raw: Buffer };

async function build(imported = true) {
  const seed = await seedState();
  seed.users.push(
    { id: OFFICER, displayName: '合成 役員', roleLabel: '役員会', email: 'officer@example.invalid', canManageAccess: false },
    { id: MEMBER, displayName: '合成 委員', roleLabel: '企画課', email: 'member@example.invalid', canManageAccess: false },
    { id: TEMP, displayName: '合成 臨時', roleLabel: '臨時スタッフ', email: 'temp@example.invalid', canManageAccess: false },
  );
  app = await buildApp({
    store: new StateStore(seed, null),
    listenPort: TEST_PORT,
    clock: () => T0,
    archives: { gchat: imported ? GchatArchive.fromSeed(demoArchiveSeed()) : null, access: new ArchivesAccessStore(path.join(dir, 'archives-access.json'), () => T0) },
  });
}

async function call(userId: string, method: 'GET' | 'PUT', url: string, body?: unknown): Promise<Res> {
  const res = await app.inject({
    method,
    url,
    headers: { host: TEST_HOST, ...(method !== 'GET' ? { origin: `http://${TEST_HOST}`, 'x-smm-csrf': '1' } : {}), cookie: `${SESSION_COOKIE}=${userId}` },
    ...(body !== undefined ? { payload: body as object } : {}),
  });
  let json: unknown = null;
  try {
    json = res.json();
  } catch {
    // not JSON
  }
  return { status: res.statusCode, json, type: res.headers['content-type'] as string | undefined, raw: res.rawPayload };
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-archives-http-'));
});
afterEach(async () => {
  await app?.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('past chat logs: who reads them', () => {
  it('at first the 役員会 and the administrators read them; everyone else is answered 404 as if they did not exist', async () => {
    await build();
    expect((await call(OFFICER, 'GET', '/api/archives/meta')).json).toMatchObject({ imported: true, canRead: true, canManage: false });
    expect((await call(ADMIN, 'GET', '/api/archives/meta')).json).toMatchObject({ imported: true, canRead: true, canManage: true });
    expect((await call(MEMBER, 'GET', '/api/archives/meta')).json).toEqual({ imported: true, canRead: false, canManage: false, period: null });
    expect((await call(OFFICER, 'GET', '/api/archives/gchat/spaces')).json.spaces).toHaveLength(2);
    for (const who of [MEMBER, TEMP]) {
      expect((await call(who, 'GET', '/api/archives/gchat/spaces')).status).toBe(404);
      expect((await call(who, 'GET', '/api/archives/gchat/search?q=定例')).status).toBe(404);
      expect((await call(who, 'GET', '/api/archives/gchat/spaces/demo-space-all/messages')).status).toBe(404);
      expect((await call(who, 'GET', '/api/archives/gchat/files/demo-space-all/4/0')).status).toBe(404);
      expect((await call(who, 'GET', '/api/archives/access')).status).toBe(404);
    }
    // The readers' list is the administrators' only.
    expect((await call(OFFICER, 'GET', '/api/archives/access')).status).toBe(404);
  });

  it('the administrators choose more readers; a save on an old version is refused (409)', async () => {
    await build();
    const first = (await call(ADMIN, 'GET', '/api/archives/access')).json;
    expect(first).toMatchObject({ departments: ['役員会'], userIds: [], version: 0, saveable: true });
    const saved = await call(ADMIN, 'PUT', '/api/archives/access', { departments: ['役員会', '企画課'], userIds: [], expectedVersion: 0 });
    expect(saved.status).toBe(200);
    expect(saved.json).toMatchObject({ departments: ['役員会', '企画課'], version: 1 });
    expect((await call(MEMBER, 'GET', '/api/archives/meta')).json.canRead).toBe(true);
    expect((await call(MEMBER, 'GET', '/api/archives/gchat/spaces')).status).toBe(200);
    expect((await call(ADMIN, 'PUT', '/api/archives/access', { departments: [], userIds: [], expectedVersion: 0 })).status).toBe(409);
    // Temporary staff never read them, whatever is chosen.
    await call(ADMIN, 'PUT', '/api/archives/access', { departments: ['臨時スタッフ'], userIds: [TEMP], expectedVersion: 1 });
    expect((await call(TEMP, 'GET', '/api/archives/gchat/spaces')).status).toBe(404);
    // Only the administrators save.
    expect((await call(OFFICER, 'PUT', '/api/archives/access', { departments: [], userIds: [], expectedVersion: 2 })).status).toBe(404);
  });
});

describe('past chat logs: reading', () => {
  it('pages a space oldest first, opens a page around a message, and searches every space newest first', async () => {
    await build();
    const page = (await call(OFFICER, 'GET', '/api/archives/gchat/spaces/demo-space-all/messages')).json;
    expect(page.messages.map((m: { seq: number }) => m.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(page).toMatchObject({ before: null, after: null });
    const around = (await call(OFFICER, 'GET', '/api/archives/gchat/spaces/demo-space-all/messages?around=4')).json;
    expect(around.messages.some((m: { seq: number }) => m.seq === 4)).toBe(true);
    const hits = (await call(OFFICER, 'GET', `/api/archives/gchat/search?q=${encodeURIComponent('定例')}`)).json.hits;
    expect(hits.length).toBeGreaterThan(1);
    expect(hits[0].at >= hits[1].at).toBe(true);
    // Full-width and case are folded.
    expect((await call(OFFICER, 'GET', `/api/archives/gchat/search?q=${encodeURIComponent('ＰＮＧ')}`)).json.hits).toHaveLength(1);
    expect((await call(OFFICER, 'GET', '/api/archives/gchat/spaces/no-such-space/messages')).status).toBe(404);
  });

  it('pages a long space 100 at a time, both ways, and opens a page around a message near its end', async () => {
    await build();
    const url = '/api/archives/gchat/spaces/demo-space-board/messages';
    const seqs = (page: { messages: { seq: number }[] }) => [page.messages[0]!.seq, page.messages.at(-1)!.seq];
    const first = (await call(OFFICER, 'GET', url)).json;
    expect(first.space.messages).toBe(150);
    expect(seqs(first)).toEqual([1, 100]);
    expect(first).toMatchObject({ before: null, after: 101 });
    const second = (await call(OFFICER, 'GET', `${url}?start=101`)).json;
    expect(seqs(second)).toEqual([101, 150]);
    expect(second).toMatchObject({ before: 1, after: null });
    const around = (await call(OFFICER, 'GET', `${url}?around=140`)).json;
    expect(seqs(around)).toEqual([90, 150]);
    expect(around).toMatchObject({ before: 1, after: null });
    // A start past the end shows the last message rather than nothing.
    expect(seqs((await call(OFFICER, 'GET', `${url}?start=999`)).json)).toEqual([150, 150]);
  });

  it('sends a picture and a PDF as their own types, shown in the page, and never as the page itself', async () => {
    await build();
    const image = await call(OFFICER, 'GET', '/api/archives/gchat/files/demo-space-all/4/0');
    expect(image.status).toBe(200);
    expect(image.type).toBe('image/png');
    const pdf = await call(OFFICER, 'GET', '/api/archives/gchat/files/demo-space-all/4/1');
    expect(pdf.type).toBe('application/pdf');
    expect(pdf.raw.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    const res = await app.inject({ method: 'GET', url: '/api/archives/gchat/files/demo-space-all/4/0', headers: { host: TEST_HOST, cookie: `${SESSION_COOKIE}=${OFFICER}` } });
    expect(res.headers['content-disposition']).toMatch(/^inline;/);
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(String(res.headers['content-security-policy'])).toContain('sandbox');
    expect((await call(OFFICER, 'GET', '/api/archives/gchat/files/demo-space-all/4/9')).status).toBe(404);
  });

  it('before the import: the meta says so, the logs do not exist, and the administrators can still choose the readers', async () => {
    await build(false);
    expect((await call(ADMIN, 'GET', '/api/archives/meta')).json).toEqual({ imported: false, canRead: false, canManage: true, period: null });
    expect((await call(ADMIN, 'GET', '/api/archives/gchat/spaces')).status).toBe(404);
    expect((await call(ADMIN, 'GET', '/api/archives/access')).status).toBe(200);
  });
});
