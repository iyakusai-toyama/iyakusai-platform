import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { BOOKS_SECTION_KEYS } from '../../src/client/components/books/booksSections.js';

// The screens load when first opened (2026-12-18, #315); what keeps them as they looked and opened before.
const CLIENT = path.resolve(__dirname, '../../src/client');

function cssFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return cssFiles(full);
    return entry.name.endsWith('.css') ? [`./${path.relative(CLIENT, full).replaceAll('\\', '/')}`] : [];
  });
}

describe('the order of the stylesheets', () => {
  it('lists every stylesheet of the screens once, and main.tsx reads the list before anything else', () => {
    const listed = [...readFileSync(path.join(CLIENT, 'stylesheets.ts'), 'utf8').matchAll(/^import '([^']+\.css)';$/gm)].map((m) => m[1]);
    expect(new Set(listed).size).toBe(listed.length);
    expect([...listed].sort()).toEqual(cssFiles(CLIENT).sort());
    // The app's own rules come last, as they did when main.tsx imported them after the app.
    expect(listed.at(-1)).toBe('./styles.css');
    const main = readFileSync(path.join(CLIENT, 'main.tsx'), 'utf8');
    expect(main.split('\n').find((line) => line.startsWith('import '))).toBe("import './stylesheets';");
  });
});

describe("会計's address", () => {
  it('knows the key of every section of the books, and no other', () => {
    // The type of a section's key keeps a new section to a known key; this keeps a known key to a section.
    const view = readFileSync(path.join(CLIENT, 'components/books/BooksView.tsx'), 'utf8');
    const list = view.slice(view.indexOf('const BOOKS_SECTIONS: readonly BooksSectionDef[] = ['), view.indexOf('\n];\n'));
    const keys = new Set([...list.matchAll(/^\s*(?:\{ )?key: '([a-z-]+)'/gm)].map((m) => m[1]));
    expect([...keys].sort()).toEqual([...BOOKS_SECTION_KEYS].sort());
  });
});
