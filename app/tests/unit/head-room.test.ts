import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { HEAD_ROOM_PANES } from '../../src/client/headRoom.js';

// The panes that scroll on their own are named twice: src/client/headRoom.ts measures --head-room on them, and an
// ::after beside each one's rule in the style sheets adds that room under its end (2026-12-07). A pane in one list
// and not the other would hide its last lines until the page is scrolled again.
const CLIENT = resolve(__dirname, '../../src/client');

function cssFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? cssFiles(path) : entry.name.endsWith('.css') ? [path] : [];
  });
}

/** Every rule's selectors and body, media queries opened up (no nesting deeper than one block in these files). */
function rules(css: string): { selectors: string[]; body: string }[] {
  const plain = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const out: { selectors: string[]; body: string }[] = [];
  for (const [, head = '', body = ''] of plain.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selectors = head.split(',').map((s) => s.trim().replace(/\s+/g, ' ')).filter(Boolean);
    out.push({ selectors, body });
  }
  return out;
}

const all = cssFiles(CLIENT).flatMap((file) => rules(readFileSync(file, 'utf8')));

describe('room under the end of the panes that scroll on their own', () => {
  it('gives each measured pane an ::after of --head-room', () => {
    const spacers = new Set(all.filter((r) => /height:\s*var\(--head-room/.test(r.body)).flatMap((r) => r.selectors));
    for (const pane of HEAD_ROOM_PANES) expect(spacers, pane).toContain(`${pane}::after`);
  });

  // Lists that hang over the page from the header (the colour menu, 2026-12-10) are limited to the window too, but
  // they open below the header and scroll away with it, so nothing sticky ever covers their end.
  const OVER_THE_PAGE = new Set(['.theme-menu-panel']);

  it('measures every pane limited to the window that scrolls by itself', () => {
    const limited = all
      .filter((r) => /max-height:\s*calc\(100d?vh/.test(r.body) && /overflow(-y)?:\s*auto/.test(r.body))
      .flatMap((r) => r.selectors)
      .filter((selector) => !OVER_THE_PAGE.has(selector));
    expect(limited.length).toBeGreaterThan(0);
    for (const selector of limited) expect(HEAD_ROOM_PANES.some((pane) => selector === pane || selector.endsWith(` ${pane}`)), selector).toBe(true);
  });
});
