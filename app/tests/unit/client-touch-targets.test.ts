import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// Buttons and selects on a touch screen are 44px high (../docs/ui-guidelines.md §5). The touch rule for all of them in
// styles.css, `button, select { min-height: 44px }`, names the element only: any rule with a class in it wins over it, and
// 41 such rules (36 of buttons, 5 of selects) kept theirs at 24–40px until 2026-12-25. This reads the stylesheets in the
// order of the build and asks, for every rule that makes one lower than 44px, for a touch rule that wins over it. The heights as drawn are in
// tests/e2e/touch-targets.spec.ts (the browser tests are not part of CI; this one is).
const CLIENT = path.resolve(__dirname, '../../src/client');
const TOUCH_PX = 44;

/** Lower on purpose: the × inside a chip. At least 24px all the same (WCAG 2.5.8). */
const LOW_ON_PURPOSE: Readonly<Record<string, number>> = {
  '.chip-remove': 32,
  '.helper-remove': 32,
};
/** Their height comes from somewhere else, 44px or more on touch. */
const SIZED_ELSEWHERE: readonly string[] = [
  '.bowtie-col button', // fills its row, placed in px by TaskBowtie.tsx (COARSE: 46px and more)
  '.task-row.has-buttons > .status-buttons > .status-button', // --row-status-h, 44px in the touch rules (ux-layout.spec.ts measures it)
];
/** Stylesheets whose every element is inside one other: their touch rule names it (`.cal button`). */
const INSIDE: Readonly<Record<string, string>> = { './components/calendar/calendar.css': '.cal' };

interface Rule {
  file: string;
  selector: string;
  media: string[];
  minHeight: string;
  order: number;
}

/** The rules that name a min-height, one per selector of a list, with the media queries around them. */
function rulesOf(file: string, css: string, from: number): Rule[] {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const rules: Rule[] = [];
  const open: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === ';' && !open.some((o) => !o.startsWith('@'))) start = i + 1; // @import, @charset
    if (text[i] === '{') {
      open.push(text.slice(start, i).trim());
      start = i + 1;
    } else if (text[i] === '}') {
      const head = open.pop() ?? '';
      const minHeight = /(?:^|[;\s])min-height:\s*([^;]+)/.exec(text.slice(start, i))?.[1]?.trim();
      if (!head.startsWith('@') && minHeight) {
        const media = open.filter((o) => o.startsWith('@media')).map((o) => o.slice('@media'.length).trim());
        for (const selector of head.split(/,(?![^()]*\))/)) rules.push({ file, selector: selector.replace(/\s+/g, ' ').trim(), media, minHeight, order: from + rules.length });
      }
      start = i + 1;
    }
  }
  return rules;
}

/** `a > b.c[d]:e` as its parts, each a set of what it names (`b`, `.c`, `[d]`); states like :hover are left out. */
const partsOf = (selector: string): Set<string>[] =>
  selector
    .split(/\s*[>+~]\s*|\s+/)
    .filter(Boolean)
    .map((part) => new Set(part.replace(/::?[\w-]+(\([^)]*\))?/g, '').match(/^[a-z][\w-]*|[.#][\w-]+|\[[^\]]+\]/g) ?? []));

/** Classes and attributes, then elements: enough here (no ids, no !important; a rule with a state counts it as a class). */
function weight(selector: string): number {
  const names = partsOf(selector).flatMap((p) => [...p]);
  const elements = names.filter((n) => /^[a-z]/.test(n)).length;
  return (names.length - elements + (selector.match(/(?<!:):(?!:)[\w-]+/g)?.length ?? 0)) * 100 + elements;
}

/** Whether every element `low` names is also one that `answer` names: its button or select, and what is around it, in order. */
function covers(answer: string, low: string): boolean {
  const a = partsOf(answer);
  const l = partsOf(low);
  const within = (x: Set<string>, y: Set<string>) => [...x].every((n) => y.has(n));
  if (!within(a.pop()!, l.pop()!)) return false;
  let at = 0;
  return a.every((part) => {
    while (at < l.length && !within(part, l[at]!)) at += 1;
    at += 1;
    return at <= l.length;
  });
}

/** The classes the screens give to a <button> or a <select> (or to the links and labels drawn as a button, .button). */
function controlClasses(dir: string, found = new Set(['button'])): Set<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) controlClasses(full, found);
    else if (entry.name.endsWith('.tsx')) {
      const text = readFileSync(full, 'utf8');
      for (const { index: i } of text.matchAll(/<(?:button|select)\b/g)) {
        // To the end of the tag: the first > outside the braces of its attributes.
        let depth = 0;
        let end = i;
        for (; end < text.length; end += 1) {
          if (text[end] === '{') depth += 1;
          else if (text[end] === '}') depth -= 1;
          else if (text[end] === '>' && depth === 0) break;
        }
        const tag = text.slice(i, end);
        const value = /\sclassName=("[^"]*"|\{)/.exec(tag);
        if (!value) continue;
        let words = value[1]!;
        if (words === '{') {
          const from = value.index + value[0].length;
          let to = from;
          for (let d = 1; d > 0 && to < tag.length; to += 1) d += tag[to] === '{' ? 1 : tag[to] === '}' ? -1 : 0;
          words = tag.slice(from, to);
        }
        for (const w of words.match(/[a-zA-Z][\w-]*/g) ?? []) found.add(w);
      }
    }
  }
  return found;
}

const px = (value: string) => (value.endsWith('px') || value === '0' ? parseFloat(value) : NaN);
const isTouch = (r: Rule) => r.media.length > 0 && r.media.every((m) => m.split(',').some((q) => q.trim() === '(pointer: coarse)'));

/** The rules that leave a button or a select lower than 44px on a touch screen, as `file selector (px)`. */
function lowControls(rules: Rule[], classes: ReadonlySet<string>): string[] {
  const answers = rules.filter((r) => isTouch(r) && px(r.minHeight) >= TOUCH_PX);
  return rules
    .filter((r) => !r.media.some((m) => /\bprint\b|pointer: fine/.test(m)) && !/::/.test(r.selector) && !(px(r.minHeight) >= TOUCH_PX))
    .filter((r) => {
      const last = [...partsOf(r.selector).at(-1)!];
      const element = last.find((n) => /^[a-z]/.test(n));
      return element ? element === 'button' || element === 'select' : last.some((n) => n.startsWith('.') && classes.has(n.slice(1)));
    })
    .filter((r) => {
      // In a stylesheet of one place, `.cal-day` is a button inside `.cal`.
      const low = INSIDE[r.file] ? `${INSIDE[r.file]} ${r.selector.replace(/(^|\s)(\.\S+)$/, '$1button$2')}` : r.selector;
      return !answers.some((a) => covers(a.selector, low) && (weight(a.selector) > weight(r.selector) || (weight(a.selector) === weight(r.selector) && a.order > r.order)));
    })
    .map((r) => `${r.file} ${r.selector} (${r.minHeight})`);
}

function clientRules(): Rule[] {
  const files = [...readFileSync(path.join(CLIENT, 'stylesheets.ts'), 'utf8').matchAll(/^import '([^']+\.css)';$/gm)].map((m) => m[1]!);
  const rules: Rule[] = [];
  for (const file of files) rules.push(...rulesOf(file, readFileSync(path.join(CLIENT, file), 'utf8'), rules.length));
  return rules;
}

describe('buttons and selects on a touch screen', () => {
  const rules = clientRules();
  const classes = controlClasses(CLIENT);

  it('answers every rule that makes a button or a select lower than 44px with a touch rule that wins over it', () => {
    const known = [...Object.keys(LOW_ON_PURPOSE), ...SIZED_ELSEWHERE];
    const low = lowControls(rules, classes);
    // One that is no longer low leaves the lists above.
    expect(known.filter((s) => !low.some((l) => l.includes(` ${s} (`))), 'no longer low').toEqual([]);
    expect(
      low.filter((l) => !known.some((s) => l.includes(` ${s} (`))),
      `add the same selector with min-height: ${TOUCH_PX}px to a @media (pointer: coarse) after the rule`,
    ).toEqual([]);
  });

  it('keeps the × of a chip at the size written down, never under 24px', () => {
    for (const [selector, height] of Object.entries(LOW_ON_PURPOSE)) {
      expect(height).toBeGreaterThanOrEqual(24);
      const own = rules.filter((r) => r.selector === selector);
      expect(px((own.findLast(isTouch) ?? own.at(-1))!.minHeight), selector).toBe(height);
    }
  });

  it('sees the shapes the low ones had', () => {
    const touch = '@media (pointer: coarse) { button, select { min-height: 44px; } }';
    const check = (css: string) => lowControls(rulesOf('x.css', css, 0), new Set(['button', 'more']));
    // A class wins over the element, wherever the touch rule stands.
    expect(check(`${touch} .bar button { min-height: 36px; }`)).toEqual(['x.css .bar button (36px)']);
    expect(check(`.more { min-height: 2rem; } ${touch}`)).toEqual(['x.css .more (2rem)']);
    // The same selector answers it, but only after it; a wider window's or a narrow screen's rule does not.
    expect(check(`.bar button { min-height: 36px; } @media (pointer: coarse) { .bar button { min-height: 44px; } }`)).toEqual([]);
    expect(check(`@media (pointer: coarse) { .bar button { min-height: 44px; } } .bar button { min-height: 36px; }`)).toHaveLength(1);
    expect(check(`.bar button { min-height: 36px; } @media (max-width: 900px) { .bar button { min-height: 44px; } }`)).toHaveLength(1);
    expect(check(`.menu .more { min-height: 40px; } @media (max-width: 900px), (pointer: coarse) { .more { min-height: 44px; } }`)).toHaveLength(1);
    // A select is held the same way; the rule for every select, before the touch rule, is answered by it.
    expect(check(`select { min-height: 40px; } ${touch} .sort select { min-height: 32px; }`)).toEqual(['x.css .sort select (32px)']);
    // Neither of the two, or not on a screen.
    expect(check('.row { min-height: 30px; } .bar button > span { min-height: 10px; } @media print { .more { min-height: 0; } }')).toEqual([]);
  });
});
