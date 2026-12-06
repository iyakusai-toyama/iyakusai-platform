import { describe, expect, it } from 'vitest';
import { siteEditionsManageable } from '../../src/shared/site-editions-manage.js';

// 年のサイトの管理 on the Webサイト tab: since 2026-12-07 only the way in to the editor's own screen 「年のサイト」, where
// the years' sites are made, switched and taken off, and each one's theme and data types are changed (WebGenEngine
// de0d431). The tab reads, from the list of editions, whether the editor's server has that screen. Synthetic only.

const LIST = {
  ok: true,
  switching: false,
  lastSwitch: { n: 3, from: '2025', to: '2026', archivePath: '2025', at: 1_790_000_000_000, undone: false, undoneAt: null },
  editions: [
    { id: '2027', label: '合成 2027', state: 'preparing', url: 'https://preview.example.invalid/2027/', createdAt: 1_796_000_000_000, switchedAt: null },
    { id: '2026', label: '合成 2026', state: 'live', url: 'https://site.example.invalid/', createdAt: 1_780_000_000_000, switchedAt: 1_790_000_000_000 },
  ],
};

describe('whether the editor’s server has the screen of the years’ sites', () => {
  it('reads a list that says `switching` as from one that has it, whether a switch runs or not', () => {
    expect(siteEditionsManageable(LIST)).toBe(true);
    expect(siteEditionsManageable({ ...LIST, switching: true })).toBe(true);
    expect(siteEditionsManageable({ ok: true, editions: [], switching: false })).toBe(true);
  });

  it('reads an older answer without `switching` as from an editor’s server before the ways of managing', () => {
    // WebGenEngine before the ways of managing (8043c0d): its list has no `switching`.
    expect(siteEditionsManageable({ ok: true, editions: [{ id: '2026', label: 'x', state: 'live', url: null }] })).toBe(false);
    expect(siteEditionsManageable({ ok: true, editions: [], switching: 'no' })).toBe(false);
    expect(siteEditionsManageable(null)).toBe(false);
    expect(siteEditionsManageable('switching')).toBe(false);
    expect(siteEditionsManageable([])).toBe(false);
  });
});
