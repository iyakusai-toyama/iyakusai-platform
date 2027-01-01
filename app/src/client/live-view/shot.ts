import { PRIVATE_ATTRIBUTE, type LiveShot } from '../../shared/live-view';

// The copy of this page for 設定 › みんなの画面 (2027-01-01, ../../../docs/live-view.md): its elements with what the fields
// hold now and where each list is scrolled to, never a picture of the device. What must not leave this browser is left
// out here, before anything is sent: what an element marked PRIVATE_ATTRIBUTE holds, passwords and codes (dots), the
// contents of a frame but for a mail's body, and the parts that are not shown (`hidden`).

const DROPPED = new Set(['script', 'noscript', 'template', 'meta', 'base', 'audio', 'source', 'track']);
const FRAMES = new Set(['iframe', 'object', 'embed', 'canvas', 'video']);
const SECRET_FIELDS = ['one-time-code', 'current-password', 'new-password'];

/** A picture's own address opens only for the person it is shown to: a small copy of it goes along instead. */
const PICTURE_WIDTH = 900;
const PICTURE_HEIGHT = 1200;
/** Icons and logos keep their transparency (PNG); photographs are JPEG. */
const ICON_PIXELS = 256 * 256;
const pictures = new WeakMap<HTMLImageElement, { of: string; url: string }>();

function picture(image: HTMLImageElement): string | null {
  const { naturalWidth: w, naturalHeight: h, currentSrc } = image;
  if (!image.complete || !w || !h) return null;
  const known = pictures.get(image);
  if (known?.of === currentSrc) return known.url;
  const scale = Math.min(1, PICTURE_WIDTH / w, PICTURE_HEIGHT / h);
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(w * scale));
  canvas.height = Math.max(1, Math.round(h * scale));
  const draw = canvas.getContext('2d');
  if (!draw) return null;
  const icon = w * h <= ICON_PIXELS;
  if (!icon) {
    draw.fillStyle = '#fff';
    draw.fillRect(0, 0, canvas.width, canvas.height);
  }
  try {
    draw.drawImage(image, 0, 0, canvas.width, canvas.height);
    const url = icon ? canvas.toDataURL('image/png') : canvas.toDataURL('image/jpeg', 0.6);
    pictures.set(image, { of: currentSrc, url });
    return url;
  } catch {
    return null;
  }
}

/** This page now. Without `withPictures`, each picture is an empty space of its size. */
export function takeShot(withPictures = true): LiveShot {
  const root = document.documentElement;
  // Elements made in this document load nothing and run nothing.
  const paper = document.implementation.createHTMLDocument('');
  const active = document.activeElement;

  const note = (text: string): HTMLElement => {
    const p = paper.createElement('p');
    p.className = 'live-none';
    p.textContent = text;
    return p;
  };
  /** The space the element takes now, whatever stands in it. */
  const sized = (to: HTMLElement, from: Element): HTMLElement => {
    const { offsetWidth, offsetHeight } = from as HTMLElement;
    const { width, height } = offsetWidth === undefined ? from.getBoundingClientRect() : { width: offsetWidth, height: offsetHeight };
    if (width && height) to.style.cssText += `;box-sizing:border-box;width:${Math.round(width)}px;height:${Math.round(height)}px`;
    return to;
  };

  function copyOf(from: Element): Node | null {
    const tag = from.localName;
    if (DROPPED.has(tag) || from.id === 'live-view-notice') return null;
    if (tag === 'link' && !(from as HTMLLinkElement).relList.contains('stylesheet')) return null;
    if (tag === 'input' && (from as HTMLInputElement).type === 'hidden') return null;

    if (from.hasAttribute(PRIVATE_ATTRIBUTE)) {
      const box = paper.createElement(tag === 'dialog' ? 'dialog' : 'div');
      for (const name of ['class', 'hidden', 'open']) if (from.hasAttribute(name)) box.setAttribute(name, from.getAttribute(name)!);
      if (!from.hasAttribute('hidden')) box.append(note(`ここは映しません（${from.getAttribute(PRIVATE_ATTRIBUTE)}）`));
      return box;
    }
    if (FRAMES.has(tag)) {
      // A mail's body (components/MailBody.tsx): text this page wrote into a frame that runs nothing.
      const mail = tag === 'iframe' && from.getAttribute('sandbox') === '' ? from.getAttribute('srcdoc') : null;
      if (mail === null) {
        const box = sized(note(tag === 'video' ? 'カメラの映像は映しません' : 'ここの中身（PDF など）は映せません'), from);
        box.className = `${from.getAttribute('class') ?? ''} live-none`.trim();
        return box;
      }
      const frame = paper.createElement('iframe');
      frame.setAttribute('data-live-mail', '');
      frame.className = from.className;
      frame.setAttribute('srcdoc', withPictures ? mail : mail.replace(/data:image\/[^"')\s]+/g, ''));
      return sized(frame, from);
    }

    const to = paper.importNode(from, false);
    if (from.scrollTop) to.setAttribute('data-sy', String(Math.round(from.scrollTop)));
    if (from.scrollLeft) to.setAttribute('data-sx', String(Math.round(from.scrollLeft)));
    // What is not shown stays here: the settings keep every part of theirs in the page.
    if (from.hasAttribute('hidden')) return to;

    switch (tag) {
      case 'input': {
        const field = from as HTMLInputElement;
        if (field === active) to.setAttribute('data-on', '');
        if (field.type === 'checkbox' || field.type === 'radio') to.toggleAttribute('checked', field.checked);
        else if (field.type === 'file') to.removeAttribute('value');
        else if (field.type === 'password' || SECRET_FIELDS.some((kind) => field.getAttribute('autocomplete')?.includes(kind))) to.setAttribute('value', '•'.repeat(field.value.length));
        else to.setAttribute('value', field.value);
        return to;
      }
      case 'textarea': {
        const { value } = from as HTMLTextAreaElement;
        if (from === active) to.setAttribute('data-on', '');
        // The parser takes away a line break at the very start.
        to.textContent = value.startsWith('\n') ? `\n${value}` : value;
        return to;
      }
      case 'img': {
        const url = withPictures ? picture(from as HTMLImageElement) : null;
        to.removeAttribute('srcset');
        if (url) to.setAttribute('src', url);
        else to.removeAttribute('src');
        return sized(to as HTMLElement, from);
      }
      case 'select':
        if (from === active) to.setAttribute('data-on', '');
        break;
      case 'option':
        to.toggleAttribute('selected', (from as HTMLOptionElement).selected);
        break;
      case 'a':
        if (from.hasAttribute('href')) to.setAttribute('href', '#');
        break;
      case 'dialog':
        if (from.matches(':modal')) to.setAttribute('data-modal', '');
        break;
    }
    for (const child of from.childNodes) {
      if (child.nodeType === Node.TEXT_NODE) to.appendChild(paper.createTextNode(child.nodeValue ?? ''));
      else if (child.nodeType === Node.ELEMENT_NODE) {
        const copied = copyOf(child as Element);
        if (copied) to.appendChild(copied);
      }
    }
    return to;
  }

  const copy = copyOf(root) as HTMLElement;
  // 「端末の設定に合わせる」: as this device shows it, not the viewer's.
  if (copy.dataset.theme === 'system') copy.dataset.theme = window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  return {
    width: window.innerWidth,
    height: window.innerHeight,
    touch: isTouch(),
    bareScroll: window.innerWidth === root.clientWidth,
    html: copy.outerHTML,
  };
}

export const isTouch = (): boolean => window.matchMedia('(pointer: coarse)').matches;
