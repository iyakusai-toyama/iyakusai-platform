import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

// The check that stops the public demo (scripts/pages-demo/screen.mjs) when something other than synthetic data is in
// what it would publish. Run as the build runs it, on a folder with one recording.

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function screen(recording: unknown): { code: number | null; out: string } {
  const dir = mkdtempSync(path.join(tmpdir(), 'pages-screen-'));
  dirs.push(dir);
  mkdirSync(path.join(dir, 'demo-data'));
  writeFileSync(path.join(dir, 'index.html'), '<!doctype html><title>demo</title>');
  writeFileSync(path.join(dir, 'demo-data', 'u-full.json'), JSON.stringify(recording));
  const run = spawnSync(process.execPath, [path.resolve('scripts/pages-demo/screen.mjs'), dir], { encoding: 'utf8' });
  return { code: run.status, out: `${run.stdout}${run.stderr}` };
}

// Built from parts, so that this file itself holds no such path.
const home = (rest: string) => ['', 'home', rest].join('/');
const winHome = ['C:', 'Users', 'someone'].join('\\');

describe('the public demo’s check for anything but synthetic data', () => {
  it('lets the app’s own /api/home/ routes through', () => {
    const { code, out } = screen({ get: { '/api/home/books': { status: 200 }, '/api/home/master-files?x=1': { status: 200 } }, note: 'GET /api/home/books' });
    expect(out).toContain('ありませんでした');
    expect(code).toBe(0);
  });

  it('still stops a folder of a person, also one that has /api above it', () => {
    for (const text of [home('someone/app'), `file://${home('someone')}`, `/srv/api${home('someone')}`, `x/api${home('someone')}`, ['', 'Users', 'someone', 'x'].join('/'), winHome]) {
      const { code, out } = screen({ get: { '/api/home/books': { text } } });
      expect(out, text).toContain('個人のフォルダのパス');
      expect(code, text).toBe(1);
    }
  });

  it('still stops an address and a link outside the names kept for synthetic data', () => {
    expect(screen({ a: 'someone@example.co.jp' }).code).toBe(1);
    expect(screen({ a: 'https://www.example.co.jp/x' }).code).toBe(1);
    expect(screen({ a: 'someone@partner.example https://partner.example/x' }).code).toBe(0);
  });
});
