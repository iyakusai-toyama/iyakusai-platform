import type { LiveShot } from '../../shared/live-view';

// A member's screen put together again from its copy (shot.ts), in a frame that runs no program (Mirror.tsx: sandbox
// without allow-scripts, and this page's own Content-Security-Policy, which such a frame takes over). The copy comes
// from another person's browser, so it is cleaned here as well: nothing that runs, nothing read from elsewhere.

export const EMPTY_PAGE = '<!doctype html><html lang="ja"><head><meta charset="utf-8"></head><body></body></html>';

const GONE = 'script, noscript, template, meta, base, object, embed, video, audio, source, track, frame, frameset, portal';
const STYLESHEET = /^\/assets\/[\w-][\w.-]*\.css$/;
const PICTURE = /^data:image\/(?:jpeg|png|webp|gif);/;
const ACTS = /^on|^(?:autofocus|srcset|ping|target|action|formaction|nonce|http-equiv|integrity|sandbox|allow|is)$/i;
const ADDRESS = /^(?:src|poster|background|data|href|xlink:href)$/i;

const LOOKS = `
*, *::before, *::after { animation: none !important; transition: none !important; caret-color: transparent; }
[data-on] { outline: 3px solid #f08c00 !important; outline-offset: 1px; }
dialog[data-modal] { position: fixed; inset: 0; margin: auto; z-index: 2147483000; box-shadow: 0 0 0 200vmax rgb(0 0 0 / .45); }
.live-none { display: flex; align-items: center; justify-content: center; box-sizing: border-box; min-height: 80px; margin: 0; padding: 12px; text-align: center; white-space: normal; background: #8884; }
`;

/** Ways a style reads something from elsewhere. */
const localStyle = (css: string): string => css.replace(/@import[^;]*;?/gi, '').replace(/(?:-webkit-)?image-set\([^)]*\)/gi, 'none').replace(/url\((?!\s*['"]?(?:#|data:image\/))[^)]*\)/gi, 'none');

function cleanTree(page: Document): void {
  for (const e of page.querySelectorAll(GONE)) e.remove();
  for (const e of page.querySelectorAll('link')) {
    const href = e.getAttribute('href') ?? '';
    for (const { name } of [...e.attributes]) e.removeAttribute(name);
    if (!STYLESHEET.test(href)) {
      e.remove();
      continue;
    }
    e.setAttribute('rel', 'stylesheet');
    e.setAttribute('href', href);
  }
  for (const e of page.querySelectorAll('iframe')) {
    const mail = e.hasAttribute('data-live-mail') ? (e.getAttribute('srcdoc') ?? '') : null;
    if (mail === null) {
      e.remove();
      continue;
    }
    const kept = { class: e.getAttribute('class'), style: e.getAttribute('style') };
    for (const { name } of [...e.attributes]) e.removeAttribute(name);
    for (const [name, value] of Object.entries(kept)) if (value !== null) e.setAttribute(name, value);
    const body = new DOMParser().parseFromString(mail, 'text/html');
    for (const inner of body.querySelectorAll('iframe')) inner.remove();
    cleanTree(body);
    e.setAttribute('sandbox', '');
    e.setAttribute('srcdoc', `<!doctype html>${body.documentElement.outerHTML}`);
  }
  for (const e of page.querySelectorAll('style')) e.textContent = localStyle(e.textContent ?? '');
  for (const e of [page.documentElement, ...page.querySelectorAll('*')]) {
    if (e.localName === 'link' || e.localName === 'iframe') continue;
    for (const { name, value } of [...e.attributes]) {
      if (ACTS.test(name) || (ADDRESS.test(name) && !value.startsWith('#') && !PICTURE.test(value))) e.removeAttribute(name);
      else if (name === 'style') {
        const local = localStyle(value);
        if (local !== value) e.setAttribute(name, local);
      }
    }
  }
}

function clean(shot: LiveShot): HTMLElement {
  const page = new DOMParser().parseFromString(shot.html, 'text/html');
  cleanTree(page);
  const looks = page.createElement('style');
  looks.textContent = LOOKS + (shot.bareScroll ? '* { scrollbar-width: none; }' : '');
  page.head.append(looks);
  return page.documentElement;
}

/** Only what changed is written: put in anew as a whole, the page would flicker and lose where it is scrolled to. */
function sync(shown: Element, next: Element): void {
  for (const { name } of [...shown.attributes]) {
    if (next.hasAttribute(name)) continue;
    shown.removeAttribute(name);
    if (name === 'data-sy') shown.scrollTop = 0;
    if (name === 'data-sx') shown.scrollLeft = 0;
  }
  for (const { name, value } of next.attributes) if (shown.getAttribute(name) !== value) shown.setAttribute(name, value);
  if (next.localName === 'iframe') return;
  const here = shown.ownerDocument;
  [...next.childNodes].forEach((want, i) => {
    const have = shown.childNodes[i];
    if (!have) shown.appendChild(here.importNode(want, true));
    else if (!alike(have, want)) have.replaceWith(here.importNode(want, true));
    else if (want.nodeType === Node.ELEMENT_NODE) sync(have as Element, want as Element);
    else if (have.nodeValue !== want.nodeValue) have.nodeValue = want.nodeValue;
  });
  while (shown.childNodes.length > next.childNodes.length) shown.lastChild!.remove();
  // What is in a field is no attribute of it once it was set.
  const field = shown as Element & { type?: string; value?: string; checked?: boolean; selectedIndex?: number };
  if (next.localName === 'input') {
    const value = next.getAttribute('value') ?? '';
    if (field.type !== 'file' && field.value !== value) field.value = value;
    field.checked = next.hasAttribute('checked');
  } else if (next.localName === 'textarea') field.value = next.textContent ?? '';
  else if (next.localName === 'select') field.selectedIndex = [...next.querySelectorAll('option')].findIndex((o) => o.hasAttribute('selected'));
}

const alike = (a: Node, b: Node): boolean =>
  a.nodeType === b.nodeType && a.nodeName === b.nodeName && (a.nodeType !== Node.ELEMENT_NODE || ['id', 'data-testid', 'type'].every((name) => (a as Element).getAttribute(name) === (b as Element).getAttribute(name)));

const YES = '(min-width: 0px)';
const NO = '(max-width: 0px)';
/** What depends on a finger or a mouse follows the member's device, not the viewer's. */
function suit(rules: CSSRuleList, touch: boolean): void {
  for (const rule of rules) {
    const { media, cssRules } = rule as CSSMediaRule;
    if (media && /pointer|hover/.test(media.mediaText)) {
      media.mediaText = media.mediaText.replace(/\((?:any-)?(pointer|hover)\s*:\s*(\w+)\)/g, (_all, kind: string, value: string) =>
        (kind === 'pointer' ? value === (touch ? 'coarse' : 'fine') : value === (touch ? 'none' : 'hover')) ? YES : NO,
      );
    }
    if (cssRules) suit(cssRules, touch);
  }
}

const suited = new WeakSet<CSSStyleSheet>();
const STYLES_MS = 8_000;
const loads = new WeakMap<HTMLLinkElement, { href: string; arrived: Promise<boolean> }>();

/** Whether the stylesheet arrived; asked once for each, so a missing one holds nothing up again. */
function styled(link: HTMLLinkElement): Promise<boolean> {
  const known = loads.get(link);
  if (known?.href === link.href) return known.arrived;
  const arrived = new Promise<boolean>((resolve) => {
    link.addEventListener('load', () => resolve(true), { once: true });
    link.addEventListener('error', () => resolve(false), { once: true });
    window.setTimeout(() => resolve(link.sheet !== null), STYLES_MS);
  });
  loads.set(link, { href: link.href, arrived });
  return arrived;
}

/** `old`: the page is of a version whose stylesheet the server no longer has (an update since it was opened). */
export type Drawn = 'ok' | 'old';

export async function draw(page: Document, shot: LiveShot): Promise<Drawn> {
  sync(page.documentElement, clean(shot));
  const arrived = await Promise.all([...page.querySelectorAll('link')].map(styled));
  for (const sheet of page.styleSheets) {
    if (!sheet.href || suited.has(sheet)) continue;
    suited.add(sheet);
    suit(sheet.cssRules, shot.touch);
  }
  for (const e of page.querySelectorAll('[data-sy], [data-sx]')) {
    e.scrollTop = Number(e.getAttribute('data-sy') ?? 0);
    e.scrollLeft = Number(e.getAttribute('data-sx') ?? 0);
  }
  return arrived.every(Boolean) ? 'ok' : 'old';
}
