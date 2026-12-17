import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp, SESSION_COOKIE } from '../../src/server/http/app.js';
import { EDITOR_A, seedState, TEST_HOST, TEST_PORT } from '../helpers.js';

// The built client (dist/client) as the server hands it out: what @fastify/static serves, and the headers that go with
// it. A synthetic built client in a temporary folder.

let dir: string;
let app: FastifyInstance;

beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-static-files-'));
  writeFileSync(path.join(dir, 'index.html'), '<!doctype html><html lang="ja"><head><script type="module" src="/assets/index-AbCd12_-.js"></script></head><body><div id="root"></div></body></html>');
  mkdirSync(path.join(dir, 'assets'));
  writeFileSync(path.join(dir, 'assets', 'index-AbCd12_-.js'), 'console.log("app");');
  app = await buildApp({ store: new StateStore(await seedState(), null), listenPort: TEST_PORT, staticDir: dir });
});
afterEach(async () => {
  await app?.close();
  rmSync(dir, { recursive: true, force: true });
});

const request = (method: 'GET' | 'HEAD', url: string, headers: Record<string, string> = {}) =>
  app.inject({ method, url, headers: { host: TEST_HOST, cookie: `${SESSION_COOKIE}=${EDITOR_A}`, ...headers } });

describe('files whose name starts with a dot', () => {
  it('are not served, and the miss is not kept (@fastify/static 11 ignores them by default)', async () => {
    writeFileSync(path.join(dir, '.env'), 'SECRET=synthetic');
    mkdirSync(path.join(dir, '.git'));
    writeFileSync(path.join(dir, '.git', 'config'), '[core]');
    writeFileSync(path.join(dir, 'assets', '.hidden.js'), 'x');
    for (const url of ['/.env', '/.git/config', '/assets/.hidden.js']) {
      const res = await request('GET', url);
      expect(res.statusCode, url).toBe(404);
      expect(res.body, url).not.toContain('synthetic');
      expect(res.headers['cache-control'], url).toBe('no-store');
    }
  });

  it('do not stop the screen itself from being served', async () => {
    for (const url of ['/', '/login', '/register', '/assets/index-AbCd12_-.js']) expect((await request('GET', url)).statusCode, url).toBe(200);
  });
});
