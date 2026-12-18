import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { build } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// The client build (2026-12-18, #315): the tabs' screens are files of their own, loaded when first opened; the page
// lists every file of the build for the service worker (src/pwa/sw.js); the stylesheet stays one file.
const APP = path.resolve(__dirname, '../..');
let out = '';
let html = '';
let assets: string[] = [];

beforeAll(async () => {
  out = mkdtempSync(path.join(tmpdir(), 'client-build-'));
  await build({ configFile: path.join(APP, 'vite.config.ts'), logLevel: 'silent', build: { outDir: out, emptyOutDir: true } });
  html = readFileSync(path.join(out, 'index.html'), 'utf8');
  assets = readdirSync(path.join(out, 'assets'));
}, 120_000);

afterAll(() => {
  if (out) rmSync(out, { recursive: true, force: true });
});

const read = (file: string) => readFileSync(path.join(out, 'assets', file), 'utf8');

describe('the client build', () => {
  it('names every file of the build in the page, as the service worker reads them', () => {
    const list = /<script type="application\/json" id="iyakusai-build-files">([^<]*)<\/script>/.exec(html);
    expect(list).not.toBeNull();
    expect((JSON.parse(list![1]!) as string[]).sort()).toEqual(assets.map((file) => `/assets/${file}`).sort());
  });

  it('has one stylesheet, linked from the page', () => {
    const sheets = assets.filter((file) => file.endsWith('.css'));
    expect(sheets).toHaveLength(1);
    expect(html).toContain(`href="/assets/${sheets[0]}"`);
  });

  it('leaves the tabs out of the first file, and loads them when opened', () => {
    const entry = /<script type="module" crossorigin src="\/assets\/([^"]+)"><\/script>/.exec(html)![1]!;
    const first = read(entry);
    for (const screen of ['TasksView', 'BooksView', 'SettingsView', 'BotView', 'CalendarTab']) {
      const file = assets.find((name) => name.startsWith(`${screen}-`) && name.endsWith('.js'));
      expect(file, screen).toBeDefined();
      expect(first).toContain(`${file}`);
    }
    // A line of 会計 and one of the settings are in their own files only.
    expect(first).not.toContain('銀行の明細を取り込んで 1 行ずつ帳簿と結び付け');
    expect(first).not.toContain('自分の設定');
    expect(assets.filter((name) => name.endsWith('.js')).map(read).some((code) => code.includes('銀行の明細を取り込んで 1 行ずつ帳簿と結び付け'))).toBe(true);
  });
});
