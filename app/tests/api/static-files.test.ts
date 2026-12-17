import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp, SESSION_COOKIE } from '../../src/server/http/app.js';
import { EDITOR_A, seedState, TEST_HOST, TEST_PORT } from '../helpers.js';

// The built client (dist/client) as the server hands it out: what @fastify/static serves, and the headers that go with
// it. A synthetic built client in a temporary folder.

const ROOT = path.resolve(import.meta.dirname, '../..');
const ASSET = '/assets/index-AbCd12_-.js';
const YEAR = 'public, max-age=31536000, immutable';
const STATIC_DEFAULT = 'public, max-age=0';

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

describe('Cache-Control of the built client (2026-12-18, Issue #315)', () => {
  beforeEach(() => {
    writeFileSync(path.join(dir, 'assets', 'pdf.worker.min-CIqJB0yW.mjs'), 'worker');
    writeFileSync(path.join(dir, 'assets', 'index-DczjvUq4.css'), 'body{}');
    writeFileSync(path.join(dir, 'assets', 'plain.js'), 'x');
    mkdirSync(path.join(dir, 'assets', 'sub'));
    writeFileSync(path.join(dir, 'assets', 'sub', 'x-AbCd1234.js'), 'x');
    writeFileSync(path.join(dir, 'manifest.webmanifest'), '{}');
    mkdirSync(path.join(dir, 'icons'));
    writeFileSync(path.join(dir, 'icons', 'app-192.png'), 'png');
    mkdirSync(path.join(dir, 'pdfjs', 'cmaps'), { recursive: true });
    writeFileSync(path.join(dir, 'pdfjs', 'cmaps', '78-EUC-H.bcmap'), 'cmap');
  });

  it('lets the browser keep a file named after its contents for a year: GET, HEAD, a range and a revalidation', async () => {
    for (const url of [ASSET, '/assets/pdf.worker.min-CIqJB0yW.mjs', '/assets/index-DczjvUq4.css']) {
      const res = await request('GET', url);
      expect(res.statusCode, url).toBe(200);
      expect(res.headers['cache-control'], url).toBe(YEAR);
    }
    const head = await request('HEAD', ASSET);
    expect([head.statusCode, head.headers['cache-control']]).toEqual([200, YEAR]);
    const part = await request('GET', ASSET, { range: 'bytes=0-6' });
    expect([part.statusCode, part.body, part.headers['cache-control']]).toEqual([206, 'console', YEAR]);
    const first = await request('GET', ASSET);
    const again = await request('GET', ASSET, { 'if-none-match': String(first.headers.etag) });
    expect([again.statusCode, again.headers['cache-control']]).toEqual([304, YEAR]);
  });

  it('never keeps a miss or an error, even under /assets/', async () => {
    for (const url of ['/assets/index-NOTEXIST.js', '/assets/', '/assets/sub/']) {
      const res = await request('GET', url);
      expect(res.statusCode, url).toBe(404);
      expect(res.headers['cache-control'], url).toBe('no-store');
    }
    const outside = await request('GET', ASSET, { range: 'bytes=999-1000' });
    expect([outside.statusCode, outside.headers['cache-control']]).toEqual([416, 'no-store']);
  });

  it('keeps the headers of everything else as they were, so a release reaches the next page load', async () => {
    // Under /assets/ but not of the hashed shape, or one folder down: as any other static file.
    for (const url of ['/assets/plain.js', '/assets/sub/x-AbCd1234.js', '/', '/index.html', '/login', '/register', '/manifest.webmanifest', '/icons/app-192.png', '/pdfjs/cmaps/78-EUC-H.bcmap']) {
      const res = await request('GET', url);
      expect(res.statusCode, url).toBe(200);
      expect(res.headers['cache-control'], url).toBe(STATIC_DEFAULT);
    }
    const page = await request('GET', '/');
    const again = await request('GET', '/', { 'if-none-match': String(page.headers.etag) });
    expect([again.statusCode, again.headers['cache-control']]).toEqual([304, STATIC_DEFAULT]);
    expect((await request('HEAD', '/login')).headers['cache-control']).toBe(STATIC_DEFAULT);
    expect((await request('GET', '/card')).headers['cache-control']).toBe('no-store');
    for (const url of ['/sw.js', '/rental-sw.js']) expect((await request('GET', url)).headers['cache-control'], url).toBe('no-cache');
  });
});

describe('what the build puts in dist/client/assets', () => {
  // Only Vite writes there, with its default names (<name>-<hash>.<ext>): the long keep above relies on it.
  it('is left to Vite: no file names of its own, no public assets/ folder, no copy step into it', () => {
    const viteConfig = readFileSync(path.join(ROOT, 'vite.config.ts'), 'utf8');
    for (const option of ['assetsDir', 'assetFileNames', 'entryFileNames', 'chunkFileNames']) expect(viteConfig, option).not.toContain(option);
    expect(existsSync(path.join(ROOT, 'src', 'pwa', 'assets'))).toBe(false);
    const build = (JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as { scripts: Record<string, string> }).scripts.build!;
    const steps = Array.from(build.matchAll(/node (scripts\/\S+\.mjs)/g), (m) => m[1]!);
    expect(steps).toContain('scripts/copy-pdfjs.mjs');
    for (const step of steps) expect(readFileSync(path.join(ROOT, step), 'utf8'), step).not.toMatch(/['"]assets['"]|\/assets/);
  });
});
