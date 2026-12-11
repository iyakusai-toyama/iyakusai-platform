import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp, SESSION_COOKIE } from '../../src/server/http/app.js';
import { UPDATE_LOG_FILE, UpdateLogService } from '../../src/server/ops/update-log.js';
import { ADMIN, seedState, T0, TEST_HOST, TEST_PORT } from '../helpers.js';

// ログ › システムの更新 over HTTP in the demo composition (persona cookie): every committee member reads it, temporary
// staff are answered 404, and there is nothing to write. Synthetic people and versions only.

const MEMBER = 'u-member';
const TEMP = 'u-temp-staff';

let dir: string;
let app: FastifyInstance;

async function build(withLog = true) {
  const seed = await seedState();
  seed.users.push(
    { id: MEMBER, displayName: '合成 委員', roleLabel: '企画課', email: 'member@example.invalid', canManageAccess: false },
    { id: TEMP, displayName: '合成 臨時', roleLabel: '臨時スタッフ', email: 'temp@example.invalid', canManageAccess: false },
  );
  app = await buildApp({
    store: new StateStore(seed, null),
    listenPort: TEST_PORT,
    clock: () => T0,
    updateLog: withLog ? new UpdateLogService({ dir }) : null,
  });
}

async function call(userId: string, method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string) {
  const res = await app.inject({
    method,
    url,
    headers: { host: TEST_HOST, ...(method !== 'GET' ? { origin: `http://${TEST_HOST}`, 'x-smm-csrf': '1' } : {}), cookie: `${SESSION_COOKIE}=${userId}` },
    ...(method !== 'GET' ? { payload: {} } : {}),
  });
  return { status: res.statusCode, json: res.statusCode === 200 ? res.json() : null };
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-update-log-http-'));
});
afterEach(async () => {
  await app?.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('GET /api/update-log', () => {
  it('committee members and administrators read it; temporary staff are answered 404', async () => {
    writeFileSync(path.join(dir, UPDATE_LOG_FILE), JSON.stringify({ version: 1, entries: [{ id: 'a-1', at: '2026-12-01T10:00:00+09:00', target: 'site', title: '合成の変更' }] }));
    await build();
    for (const who of [MEMBER, ADMIN]) {
      const res = await call(who, 'GET', '/api/update-log');
      expect(res.status).toBe(200);
      expect(res.json).toMatchObject({ items: [{ id: 'a-1', target: 'site', title: '合成の変更' }], record: { state: 'ok', count: 1 }, buttonRecorded: false });
    }
    expect((await call(TEMP, 'GET', '/api/update-log')).status).toBe(404);
  });

  it('is read-only: no other method answers', async () => {
    await build();
    for (const method of ['POST', 'PUT', 'DELETE'] as const) expect((await call(ADMIN, method, '/api/update-log')).status).toBe(404);
  });

  it('does not exist without the service', async () => {
    await build(false);
    expect((await call(ADMIN, 'GET', '/api/update-log')).status).toBe(404);
  });
});
