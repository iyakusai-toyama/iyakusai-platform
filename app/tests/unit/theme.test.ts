import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { THEME_CHOICES } from '../../src/client/theme.js';

// The dark theme (2026-10-28) is written twice in styles.css: once for a dark device under
// 端末の設定に合わせる, once for ダーク chosen. 若葉 overrides some light names. These checks keep the two
// dark copies equal and every colour name defined.
// 2026-12-10: ライト（やわらか）, 生成り and ダーク（やわらか） were added for eyes that find ライト too bright. Each is
// written on top of the light names, and the letters are measured against every ground they are drawn on.

const css = readFileSync(new URL('../../src/client/styles.css', import.meta.url), 'utf8');

function block(start: string): string {
  const at = css.indexOf(start);
  expect(at, start).toBeGreaterThanOrEqual(0);
  const open = css.indexOf('{', at);
  return css.slice(open + 1, css.indexOf('}', open));
}

const declarations = (text: string): string[] =>
  text
    .split(';')
    .map((d) => d.trim())
    .filter((d) => d.startsWith('--') || d.startsWith('color-scheme'));

const names = (text: string): Set<string> => new Set([...text.matchAll(/(--[\w-]+)\s*:/g)].map((m) => m[1]!));

const values = (text: string): Map<string, string> => new Map([...text.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)].map((m) => [m[1]!, m[2]!.trim()]));

const light = block(':root {');
const themeBlock = (theme: string) => block(`:root[data-theme='${theme}'] {`);
/** The colours a theme shows: the light names with the theme's own on top (ライト is the light names alone). */
const palette = (theme: string): Map<string, string> => new Map([...values(light), ...(theme === 'light' ? [] : values(themeBlock(theme)))]);

// WCAG 2 relative luminance and contrast ratio, for #rrggbb colours.
function luminance(hex: string): number {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  if (!m) throw new Error(`not a #rrggbb colour: ${hex}`);
  const [r, g, b] = [m[1], m[2], m[3]].map((h) => {
    const c = parseInt(h!, 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}
const contrast = (a: string, b: string): number => {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p);
  return (x! + 0.05) / (y! + 0.05);
};

// Letters and the grounds they are drawn on. Ink, muted and the link colours appear on every plain ground; each
// status colour on its own ground and on a panel; white on the filled controls and the header.
const PLAIN_GROUNDS = ['--surface', '--paper', '--surface-sunken', '--hover', '--hover-strong', '--selected', '--selected-hover', '--neutral-bg', '--info-bg'];
const PAIRS: [string, string][] = [
  ...['--ink', '--muted', '--navy', '--blue'].flatMap((fg) => PLAIN_GROUNDS.map((bg): [string, string] => [fg, bg])),
  ...(['green', 'amber', 'red', 'sky', 'mint', 'violet'] as const).flatMap((c): [string, string][] => [
    [`--${c}`, `--${c}-bg`],
    [`--${c}`, '--surface'],
  ]),
  ['#ffffff', '--masthead'],
  ['#ffffff', '--navy-fill'],
  ['#ffffff', '--blue-fill'],
  ['#ffffff', '--blue-fill-hover'],
  ['#ffffff', '--red-fill'],
  ['--on-fill-muted', '--masthead'],
];
const NEW_THEMES = ['light-soft', 'kinari', 'dark-soft'] as const;

describe('colour themes in styles.css', () => {
  const followDevice = block(":root[data-theme='system']");
  const chosen = block(":root[data-theme='dark']");

  it('writes the same dark colours for the device setting and for the choice in 設定', () => {
    expect(declarations(followDevice)).toEqual(declarations(chosen));
    expect(declarations(chosen)).toContain('color-scheme: dark');
  });

  it('has a block for every choice but ライト and 端末の設定に合わせる, using only names the light theme defines', () => {
    const defined = names(light);
    for (const theme of THEME_CHOICES.filter((t) => t !== 'light' && t !== 'system')) {
      expect([...names(themeBlock(theme))].filter((n) => !defined.has(n)), theme).toEqual([]);
    }
  });

  it('writes every name in ダーク（やわらか）, as in ダーク, so no light colour shows through', () => {
    expect([...names(themeBlock('dark-soft'))].sort()).toEqual([...names(chosen)].sort());
    expect(declarations(themeBlock('dark-soft'))).toContain('color-scheme: dark');
  });

  it('gives every choice a dot for the header and the list', () => {
    for (const theme of THEME_CHOICES) expect(css, theme).toContain(`.theme-dot-${theme} {`);
  });

  for (const theme of NEW_THEMES) {
    it(`keeps text at 4.5:1 or more on every ground in ${theme}`, () => {
      const colours = palette(theme);
      const resolve = (name: string) => (name.startsWith('#') ? name : colours.get(name)!);
      const low = PAIRS.map(([fg, bg]) => ({ fg, bg, ratio: Math.round(contrast(resolve(fg), resolve(bg)) * 100) / 100 })).filter((p) => p.ratio < 4.5);
      expect(low).toEqual([]);
    });

    it(`keeps the input border at 3:1 against the panel in ${theme}`, () => {
      const colours = palette(theme);
      expect(contrast(colours.get('--field')!, colours.get('--surface')!)).toBeGreaterThanOrEqual(3);
    });
  }

  it('dims the light panel in ライト（やわらか） and 生成り, and keeps every pale ground below the panel', () => {
    for (const theme of ['light-soft', 'kinari'] as const) {
      const colours = palette(theme);
      const panel = luminance(colours.get('--surface')!);
      expect(panel, theme).toBeLessThan(luminance('#ffffff') * 0.9);
      for (const ground of ['--paper', '--surface-sunken', '--hover', '--hover-strong', '--selected', '--selected-hover']) {
        expect(luminance(colours.get(ground)!), `${theme} ${ground}`).toBeLessThan(panel);
      }
    }
  });

  // Layout names such as --bt-gutter are set on their own rules, so this looks through the whole sheet.
  it('defines every name the rules use', () => {
    const defined = names(css);
    const used = new Set([...css.matchAll(/var\((--[\w-]+)\)/g)].map((m) => m[1]!));
    expect([...used].filter((n) => !defined.has(n))).toEqual([]);
  });
});
