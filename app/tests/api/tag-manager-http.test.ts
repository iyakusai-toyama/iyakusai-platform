import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { StateStore } from '../../src/server/domain/store.js';
import { APP_CSP, buildApp, SESSION_COOKIE } from '../../src/server/http/app.js';
import { RentalStore } from '../../src/server/rental/store.js';
import type { TagManagerConfig } from '../../src/server/tag-manager/config.js';
import { withTagManager } from '../../src/server/tag-manager/routes.js';
import { EDITOR_A, seedState, TEST_HOST, TEST_PORT } from '../helpers.js';

// Google Tag Manager over HTTP (2026-12-11): /tag-manager.js and the policies of the pages, with the container off (no
// tag-manager.json, as on every server until now) and on. Synthetic container IDs only.

const ROOT = path.resolve(import.meta.dirname, '../..');
const ID = 'GTM-TEST0001';
const RENTAL_POLICY_START = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' blob: data:; connect-src 'self' http://127.0.0.1:48731;";

let dir: string;
let app: FastifyInstance;
let rental: RentalStore | null = null;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-tag-manager-http-'));
  // A built client of one page, as dist/client is.
  writeFileSync(path.join(dir, 'index.html'), '<!doctype html><html lang="ja"><head><script src="/tag-manager.js" async></script></head><body><div id="root"></div></body></html>');
});
afterEach(async () => {
  await app?.close();
  rental?.close();
  rental = null;
  rmSync(dir, { recursive: true, force: true });
});

async function build(tagManager: TagManagerConfig | null) {
  rental = new RentalStore(path.join(dir, 'rental'), { demo: true });
  app = await buildApp({
    store: new StateStore(await seedState(), null),
    listenPort: TEST_PORT,
    staticDir: dir,
    rental: { store: rental, itemOrigin: null, webDir: path.join(ROOT, 'src', 'rental-web') },
    ...(tagManager ? { tagManager } : {}),
  });
}

const get = (url: string, headers: Record<string, string> = {}) => app.inject({ method: 'GET', url, headers: { host: TEST_HOST, cookie: `${SESSION_COOKIE}=${EDITOR_A}`, ...headers } });

describe('with the container off (no tag-manager.json)', () => {
  beforeEach(() => build(null));

  it('serves a file that does nothing, and the policies as they were', async () => {
    const file = await get('/tag-manager.js');
    expect(file.statusCode).toBe(200);
    expect(file.headers['content-type']).toBe('text/javascript; charset=utf-8');
    expect(file.body).toBe('// Google Tag Manager: off on this server (no tag-manager.json).\n');
    for (const url of ['/', '/login', '/api/mailboxes', '/tag-manager.js']) expect((await get(url)).headers['content-security-policy'], url).toBe(APP_CSP);
    for (const url of ['/rental', '/rental/supplies', '/rental/print']) {
      const policy = String((await get(url)).headers['content-security-policy']);
      expect(policy.startsWith(RENTAL_POLICY_START), url).toBe(true);
      expect(policy, url).not.toContain('googletagmanager');
    }
  });
});

describe('with the container on', () => {
  beforeEach(() => build({ containerId: ID }));

  it('serves the snippet for the container, revalidated by its ETag', async () => {
    const file = await get('/tag-manager.js');
    expect(file.statusCode).toBe(200);
    expect(file.body).toContain(`script.src = 'https://www.googletagmanager.com/gtm.js?id=${ID}';`);
    expect(file.headers['cache-control']).toBe('no-cache');
    const again = await get('/tag-manager.js', { 'if-none-match': String(file.headers.etag) });
    expect(again.statusCode).toBe(304);
    // Signed out too: the sign-in page loads it.
    expect((await app.inject({ method: 'GET', url: '/tag-manager.js', headers: { host: TEST_HOST } })).statusCode).toBe(200);
  });

  it("lets Google Analytics 4 in on the common app's pages", async () => {
    for (const url of ['/', '/login', '/register', '/api/mailboxes']) {
      const res = await get(url);
      expect(res.headers['content-security-policy'], url).toBe(withTagManager(APP_CSP));
    }
    const page = await get('/');
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain('/tag-manager.js');
  });

  it('on the rental screen and the supplies screen, not on the print sheet', async () => {
    for (const url of ['/rental', '/rental/supplies']) {
      const res = await get(url);
      expect(res.statusCode, url).toBe(200);
      expect(res.body, url).toContain('/tag-manager.js');
      const policy = String(res.headers['content-security-policy']);
      expect(policy, url).toContain("script-src 'self' https://www.googletagmanager.com;");
      expect(policy, url).toContain("connect-src 'self' http://127.0.0.1:48731 https://www.googletagmanager.com https://*.google-analytics.com https://*.analytics.google.com https://www.google.com;");
    }
    const print = await get('/rental/print');
    expect(print.statusCode).toBe(200);
    expect(String(print.headers['content-security-policy'])).not.toContain('googletagmanager');
  });
});
