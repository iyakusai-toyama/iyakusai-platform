import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../../src/server/config.js';
import { FULL_USER_ID } from '../../src/server/demo-extras/context.js';
import { createSeedState } from '../../src/server/domain/seed.js';
import { SESSION_COOKIE } from '../../src/server/http/app.js';
import { composeServer, type ServerRuntime } from '../../src/server/runtime.js';
import { ADMIN, EDITOR_A, TEST_HOST } from '../helpers.js';

// The demo's extra layer (2026-12-16, src/server/demo-extras/): the persona with every permission (u-full) and more
// synthetic data in every feature, on with SMM_DEMO_DATA=full (the default of `npm start`). The real composition.

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'iyakusai-demo-extras-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const start = (data: 'full' | 'basic', env: Record<string, string> = {}) =>
  composeServer(loadConfig({ SMM_AUTH_MODE: 'demo', SMM_DATA_FILE: join(dir, 'state.json'), ...env }, { demoData: data }));

async function get(runtime: ServerRuntime, userId: string | null, url: string) {
  const res = await runtime.app.inject({ method: 'GET', url, headers: { host: TEST_HOST, ...(userId ? { cookie: `${SESSION_COOKIE}=${userId}` } : {}) } });
  return { status: res.statusCode, body: res.body, json: () => res.json() };
}

/** Every e-mail address in a text: the synthetic data uses reserved domains only. */
function foreignAddresses(text: string): string[] {
  return [...text.matchAll(/[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g)].map((m) => m[1]!).filter((d) => !/\.(example|invalid|test)$/i.test(d));
}

describe('the demo with its full data', () => {
  it('lists the persona with every permission last, and opens the tasks and the rental beside the data file', async () => {
    const runtime = await start('full');
    try {
      const personas = (await get(runtime, null, '/api/personas')).json() as Array<{ id: string; displayName: string }>;
      expect(personas.map((p) => p.id)).toEqual(['u-editor-a', 'u-viewer-b', 'u-editor-c', 'u-noaccess-d', 'u-admin', FULL_USER_ID]);
      expect(existsSync(join(dir, 'demo-tasks.json'))).toBe(true);
      expect(existsSync(join(dir, 'demo-rental'))).toBe(true);
    } finally {
      await runtime.app.close();
    }
  }, 30_000);

  it('lets u-full read and handle every shared mailbox, and keeps the access-only administrator out of mail', async () => {
    const runtime = await start('full');
    try {
      const full = (await get(runtime, FULL_USER_ID, '/api/session')).json();
      expect(full.user).toMatchObject({ id: FULL_USER_ID, canManageAccess: true, sharedMailReader: true });
      const boxes = (await get(runtime, FULL_USER_ID, '/api/mailboxes')).json() as Array<{ id: string; access: string }>;
      expect(boxes.map((b) => b.access)).toEqual(['edit', 'edit', 'edit']);
      expect((await get(runtime, FULL_USER_ID, '/api/admin/access')).status).toBe(200);

      // R13 unchanged: the demo administrator manages access only, and no other persona is marked.
      const admin = (await get(runtime, ADMIN, '/api/session')).json();
      expect(admin.user.canManageAccess).toBe(true);
      expect(admin.user).not.toHaveProperty('sharedMailReader');
      expect((await get(runtime, ADMIN, '/api/mailboxes')).status).toBe(403);
      expect((await get(runtime, EDITOR_A, '/api/session')).json().user).not.toHaveProperty('sharedMailReader');
    } finally {
      await runtime.app.close();
    }
  }, 30_000);

  it('adds nothing twice when started again, keeps u-full through the sample reset, and writes reserved addresses only', async () => {
    let runtime = await start('full');
    await runtime.app.close();
    const first = readFileSync(join(dir, 'state.json'), 'utf8');
    runtime = await start('full');
    try {
      const state = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'));
      expect(state.users.filter((u: { id: string }) => u.id === FULL_USER_ID)).toHaveLength(1);
      expect(state.grants.filter((g: { userId: string }) => g.userId === FULL_USER_ID)).toHaveLength(3);
      expect(state.receipts.length).toBe(JSON.parse(first).receipts.length);

      const reset = await runtime.app.inject({ method: 'POST', url: '/api/demo/reset', headers: { host: TEST_HOST, cookie: `${SESSION_COOKIE}=${FULL_USER_ID}` } });
      expect(reset.statusCode, reset.body).toBe(200);
      expect((await get(runtime, FULL_USER_ID, '/api/mailboxes')).json()).toHaveLength(3);

      for (const file of ['state.json', 'state.line.json', 'demo-tasks.json']) {
        expect(foreignAddresses(readFileSync(join(dir, file), 'utf8')), file).toEqual([]);
      }
    } finally {
      await runtime.app.close();
    }
  }, 60_000);

  it('runs every feature\'s extra data without a failure, and gives u-full the tasks, the LINE and the books', async () => {
    const errors: string[] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => void errors.push(args.map(String).join(' ')));
    let runtime: ServerRuntime;
    try {
      runtime = await start('full');
    } finally {
      spy.mockRestore();
    }
    try {
      expect(errors.filter((e) => e.includes('デモの追加データ'))).toEqual([]);
      const context = (await get(runtime, FULL_USER_ID, '/api/tasks/context')).json() as { bound: boolean; memberships: Array<{ role: string; workspace: { id: string } }> };
      expect(context.bound).toBe(true);
      expect(context.memberships.map((m) => [m.workspace.id, m.role]).sort()).toEqual([['ws-planning', 'admin'], ['ws-publicity', 'admin']]);
      let count = 0;
      for (const ws of ['ws-planning', 'ws-publicity']) {
        const list = await get(runtime, FULL_USER_ID, `/api/tasks/workspaces/${ws}/tasks`);
        expect(list.status, list.body).toBe(200);
        count += (list.json() as unknown[]).length;
      }
      expect(count).toBeGreaterThanOrEqual(25);
      // The home's coming deadlines read each committee's list where the Task service in this process has no combined one.
      const upcoming = (await get(runtime, FULL_USER_ID, '/api/calendar/upcoming')).json() as { tasks: string; items: Array<{ kind: string }> };
      expect(upcoming.tasks).toBe('ok');
      expect(upcoming.items.some((i) => i.kind === 'task')).toBe(true);
      // 機能の設定: the demo's own values, for the access administrators (the others are answered 404).
      const features = await get(runtime, FULL_USER_ID, '/api/feature-settings');
      expect(features.status, features.body).toBe(200);
      expect(features.json()).toMatchObject({ canEdit: true, line: expect.anything(), minutes: expect.anything() });
      expect((await get(runtime, EDITOR_A, '/api/feature-settings')).status).toBe(404);
      // The Webサイト tab: synthetic roles, a launcher to the demo's page in place of WebGenEngine, and the roles screen.
      const site = (await get(runtime, FULL_USER_ID, '/api/oidc/launchers')).json();
      expect(site).toMatchObject({ role: 'admin', manageRoles: true, mfaEnrolled: true, launchers: [{ url: '/demo/website' }] });
      expect((await get(runtime, EDITOR_A, '/api/oidc/launchers')).json()).toMatchObject({ role: 'editor', manageRoles: false });
      expect((await get(runtime, ADMIN, '/api/oidc/launchers')).json()).toMatchObject({ role: null, launchers: [], manageRoles: true });
      expect((await get(runtime, FULL_USER_ID, '/demo/website')).body).toContain('デモでは、Webサイトの編集画面（WebGenEngine）は開けません');
      const roles = (await get(runtime, FULL_USER_ID, '/api/oidc/site-roles')).json() as { version: number };
      const put = await runtime.app.inject({ method: 'PUT', url: '/api/oidc/site-roles', headers: { host: TEST_HOST, cookie: `${SESSION_COOKIE}=${FULL_USER_ID}` }, payload: { account: 'u-viewer-b', role: 'writer', expectedVersion: roles.version } });
      expect(put.statusCode, put.body).toBe(200);
      expect((await get(runtime, 'u-viewer-b', '/api/oidc/launchers')).json()).toMatchObject({ role: 'writer' });
      expect((await get(runtime, EDITOR_A, '/api/oidc/site-roles')).status).toBe(404);
      const line = (await get(runtime, FULL_USER_ID, '/api/line/accounts')).json() as Array<{ access: string }>;
      expect(line.map((a) => a.access)).toEqual(['edit', 'edit', 'edit']);
      expect((await get(runtime, ADMIN, '/api/line/accounts')).json()).toEqual([]);
    } finally {
      await runtime.app.close();
    }
  }, 60_000);

  it('puts u-full into a demo file kept from before', async () => {
    writeFileSync(join(dir, 'state.json'), JSON.stringify(await createSeedState(new Date().toISOString())));
    const runtime = await start('full');
    try {
      expect((await get(runtime, FULL_USER_ID, '/api/mailboxes')).json()).toHaveLength(3);
    } finally {
      await runtime.app.close();
    }
  }, 30_000);
});

describe('the demo with SMM_DEMO_DATA=basic', () => {
  it('is the demo as before: no u-full, no tasks and no rental unless they are set', async () => {
    const runtime = await start('basic');
    try {
      const personas = (await get(runtime, null, '/api/personas')).json() as Array<{ id: string }>;
      expect(personas.map((p) => p.id)).not.toContain(FULL_USER_ID);
      expect(existsSync(join(dir, 'demo-tasks.json'))).toBe(false);
      expect(existsSync(join(dir, 'demo-rental'))).toBe(false);
      // The features the full data opens in the demo stay closed.
      expect((await get(runtime, ADMIN, '/api/feature-settings')).status).toBe(404);
      expect((await get(runtime, ADMIN, '/api/oidc/launchers')).status).toBe(404);
      expect((await get(runtime, ADMIN, '/demo/website')).status).toBe(404);
    } finally {
      await runtime.app.close();
    }
  }, 30_000);

  it('refuses SMM_DEMO_DATA outside the demo, and a value it does not know', () => {
    expect(() => loadConfig({ SMM_AUTH_MODE: 'demo', SMM_DEMO_DATA: 'rich' })).toThrow(/full か basic/);
    expect(() => loadConfig({ SMM_AUTH_MODE: 'account-mock', SMM_DEMO_DATA: 'full' })).toThrow(/demo モードでのみ/);
    expect(loadConfig({ SMM_AUTH_MODE: 'demo' }).demoData).toBe('basic');
    expect(loadConfig({ SMM_AUTH_MODE: 'demo' }, { demoData: 'full' }).demoData).toBe('full');
    expect(loadConfig({ SMM_AUTH_MODE: 'demo', SMM_DEMO_DATA: 'basic' }, { demoData: 'full' }).demoData).toBe('basic');
  });
});
