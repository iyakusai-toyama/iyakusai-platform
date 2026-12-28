import { printFormFileUrl } from '../../../shared/print-forms.js';
import { FILL_FONT_URL } from './fillPdf.js';

/**
 * What 入力して印刷 needs before it can draw: the blank form, and the letters (a font of 2.4 MB, by far the larger part:
 * on a slow line it takes longer than the typing, 2026-12-28). The font is loaded once and kept while the page is open,
 * and goes on loading when the screen is left, so coming back does not start it over.
 */

export interface Parts {
  blank: ArrayBuffer;
  font: ArrayBuffer;
}

/** The font's size, for how far it has come (the server sends it packed, without a length). tests/unit/print-form-fill.test.ts */
export const FILL_FONT_BYTES = 2_360_248;
/** Nothing at all for this long: the line is stuck, and it is said, with a button to try again. */
const STUCK_MS = 20_000;

async function bytesOf(url: string, given: { signal?: AbortSignal; cache?: RequestCache; onBytes?: (bytes: number) => void } = {}): Promise<ArrayBuffer> {
  const stop = new AbortController();
  const end = () => stop.abort();
  given.signal?.addEventListener('abort', end, { once: true });
  let timer = window.setTimeout(end, STUCK_MS);
  try {
    const res = await fetch(url, { credentials: 'same-origin', cache: given.cache, signal: stop.signal });
    if (!res.ok || !res.body) throw new Error(`${url}: ${res.status}`);
    const chunks: Uint8Array[] = [];
    let length = 0;
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      window.clearTimeout(timer);
      timer = window.setTimeout(end, STUCK_MS);
      chunks.push(value);
      length += value.length;
      given.onBytes?.(length);
    }
    const all = new Uint8Array(length);
    let at = 0;
    for (const chunk of chunks) {
      all.set(chunk, at);
      at += chunk.length;
    }
    return all.buffer;
  } finally {
    window.clearTimeout(timer);
    given.signal?.removeEventListener('abort', end);
  }
}

let font: Promise<ArrayBuffer> | null = null;
let percent = 0;
/** After a failure, past the browser's own copy: it may be what is stuck. */
let cache: RequestCache = 'default';
const watchers = new Set<() => void>();

function setPercent(next: number): void {
  if (next === percent) return;
  percent = next;
  for (const watcher of [...watchers]) watcher();
}

function loadFont(): Promise<ArrayBuffer> {
  if (!font) {
    setPercent(0);
    font = bytesOf(FILL_FONT_URL, { cache, onBytes: (bytes) => setPercent(Math.min(100, Math.floor((bytes / FILL_FONT_BYTES) * 100))) });
    font.catch(() => {
      font = null;
      cache = 'reload';
    });
  }
  return font;
}

export async function loadParts(formId: string, signal: AbortSignal): Promise<Parts> {
  const [blank, letters] = await Promise.all([bytesOf(printFormFileUrl(formId), { signal }), loadFont()]);
  return { blank, font: letters };
}

/** How much of the font has come, for useSyncExternalStore. */
export const fontPercent = (): number => percent;
export function watchFont(watcher: () => void): () => void {
  watchers.add(watcher);
  return () => watchers.delete(watcher);
}
