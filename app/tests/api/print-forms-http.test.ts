import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrintFormsResponse } from '../../src/shared/print-forms.js';
import { loadConfig } from '../../src/server/config.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp, SESSION_COOKIE } from '../../src/server/http/app.js';
import { seedState, TEST_HOST, TEST_PORT } from '../helpers.js';

// 印刷 › 申請用紙 (2026-12-25): the blank forms in a folder of the server, for signed-in committee members. The demo
// composition (persona cookie) and synthetic forms.

const MEMBER = 'u-editor-a';
const TEMP = 'u-temp-staff';
const PDF = Buffer.from('%PDF-1.4\nsynthetic form\n%%EOF');
const FORM = { id: 'sample', title: '見本の申請書', note: '表と裏', file: 'sample.pdf', sides: 'long' };

let root: string;
let dir: string;
let app: FastifyInstance;

async function build(printFormsDir: string | null = dir) {
  const seed = await seedState();
  seed.users.push({ id: TEMP, displayName: '合成 臨時', roleLabel: '臨時スタッフ', email: 'temp@example.invalid', canManageAccess: false });
  app = await buildApp({ store: new StateStore(seed, null), listenPort: TEST_PORT, printFormsDir });
}

const get = (userId: string | null, url: string) =>
  app.inject({ method: 'GET', url, headers: { host: TEST_HOST, ...(userId ? { cookie: `${SESSION_COOKIE}=${userId}` } : {}) } });
const list = async () => (await get(MEMBER, '/api/print-forms')).json<PrintFormsResponse>();
const put = (forms: unknown[]) => writeFileSync(path.join(dir, 'forms.json'), JSON.stringify({ version: 1, forms }));

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'iyakusai-print-forms-'));
  dir = path.join(root, 'print-forms');
  mkdirSync(dir);
  writeFileSync(path.join(dir, 'sample.pdf'), PDF);
  // Beside the folder and beside the listed file: never reachable.
  writeFileSync(path.join(root, 'outside.pdf'), '%PDF-outside-7d20');
  writeFileSync(path.join(dir, 'unlisted.pdf'), '%PDF-unlisted-7d20');
  put([FORM]);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await app?.close();
  rmSync(root, { recursive: true, force: true });
});

describe('the blank forms over HTTP', () => {
  it('lists the forms and gives a member the PDF under its title', async () => {
    await build();
    expect(await list()).toEqual({ forms: [{ id: 'sample', title: '見本の申請書', note: '表と裏', sides: 'long', fill: null }], broken: false });
    const res = await get(MEMBER, '/api/print-forms/sample/file');
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('application/pdf');
    expect(res.headers['content-disposition']).toContain(`filename*=UTF-8''${encodeURIComponent('見本の申請書.pdf')}`);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.rawPayload.equals(PDF)).toBe(true);
  });

  it('refuses someone who is not signed in and temporary staff, for the list and the file', async () => {
    await build();
    for (const url of ['/api/print-forms', '/api/print-forms/sample/file', '/api/print-forms/no-such/file']) {
      expect((await get(null, url)).statusCode, url).toBe(401);
      expect((await get(TEMP, url)).statusCode, url).toBe(403);
    }
  });

  it('gives only the listed files', async () => {
    await build();
    for (const id of ['unlisted', 'no-such', 'sample.pdf', '..%2foutside', '..%5coutside', '%2e%2e', 'forms.json']) {
      const res = await get(MEMBER, `/api/print-forms/${id}/file`);
      expect([400, 404], id).toContain(res.statusCode);
      expect(res.body, id).not.toContain('7d20');
    }
  });

  it('leaves out an entry that cannot be used, says so, and keeps the others', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    writeFileSync(path.join(dir, 'text.pdf'), 'not a pdf');
    put([
      FORM,
      { ...FORM, id: 'escape', file: '../outside.pdf' },
      { ...FORM, id: 'escape-2', file: '..\\outside.pdf' },
      { ...FORM, id: 'missing', file: 'missing.pdf' },
      { ...FORM, id: 'text', file: 'text.pdf' },
      { ...FORM, id: 'sides', sides: 'both' },
      { ...FORM, title: 'same id' },
      null,
    ]);
    await build();
    const res = await list();
    expect(res.forms.map((f) => f.title)).toEqual(['見本の申請書']);
    expect(res.broken).toBe(true);
    // The reason goes to the log once, not on every opening of the tab.
    await list();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]![0])).toContain('missing.pdf');
    for (const id of ['escape', 'escape-2', 'missing', 'text', 'sides']) expect((await get(MEMBER, `/api/print-forms/${id}/file`)).statusCode, id).toBe(404);
  });

  it('gives what can be typed on a form; when that is wrong, the form is still there to print blank', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const fill = { fields: [{ id: 'org', label: '団体名', type: 'text', page: 1, box: [100, 30, 100, 14] }] };
    put([{ ...FORM, fill }, { ...FORM, id: 'wrong', fill: { fields: [{ ...fill.fields[0], box: '100,30' }] } }]);
    await build();
    const res = await list();
    expect(res.forms[0]!.fill).toEqual({ fields: [{ ...fill.fields[0], align: 'left', multiline: false, unit: null, initial: null, everySheet: false }], days: null, lines: null });
    expect(res.forms[1]).toMatchObject({ id: 'wrong', fill: null });
    expect(res.broken).toBe(true);
    expect(String(warn.mock.calls[0]![0])).toContain('wrong');
    expect((await get(MEMBER, '/api/print-forms/wrong/file')).statusCode).toBe(200);
  });

  it('shows a form added or replaced without a restart', async () => {
    await build();
    writeFileSync(path.join(dir, 'second.pdf'), PDF);
    put([FORM, { id: 'second', title: '2 枚目', file: 'second.pdf', sides: 'single' }]);
    expect((await list()).forms.map((f) => [f.id, f.note])).toEqual([['sample', '表と裏'], ['second', null]]);
    writeFileSync(path.join(dir, 'sample.pdf'), '%PDF-1.7 newer');
    expect((await get(MEMBER, '/api/print-forms/sample/file')).body).toBe('%PDF-1.7 newer');
  });

  it('has none, and nothing wrong, without the folder or its list; a list that is not JSON is wrong', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await build(null);
    expect(await list()).toEqual({ forms: [], broken: false });
    await app.close();
    await build(path.join(root, 'no-such-folder'));
    expect(await list()).toEqual({ forms: [], broken: false });
    await app.close();
    writeFileSync(path.join(dir, 'forms.json'), '{');
    await build();
    expect(await list()).toEqual({ forms: [], broken: true });
  });

  it('has no members to choose from without the Discord login, and tells nobody else', async () => {
    await build();
    expect((await get(MEMBER, '/api/print-forms/members')).json()).toEqual({ members: [] });
    expect((await get(TEMP, '/api/print-forms/members')).statusCode).toBe(403);
    expect((await get(null, '/api/print-forms/members')).statusCode).toBe(401);
  });

  it('is off in the demo unless a folder is given', () => {
    expect(loadConfig({}).printFormsDir).toBeNull();
    expect(loadConfig({ SMM_PRINT_FORMS_DIR: dir }).printFormsDir).toBe(path.resolve(dir));
  });
});
