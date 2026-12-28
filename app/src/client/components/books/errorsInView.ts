// 赤字のエラーの所へ画面を動かす (2026-12-28, 練習場の声「赤字のエラーが出たら、その文字の所に画面を移動させてほしい」):
// a form of 会計 is longer than a laptop's window, and one refused at its button said why above the top edge — the button
// seemed to do nothing. The whole of 会計 is watched in one place (BooksView), so that every form does it, one added later
// too: after a press, the first error that appears is brought into view, and the field it is about gets the keyboard.
// An error that appears by itself (a list read again in the background) moves nothing.

/** The page's header stays over the top of the window. */
const HEAD = 72;
/** How long after a press an error is taken as its answer (a slow network). */
const WAIT_MS = 20_000;
const ALERT = '[role="alert"]';
const INVALID = '[aria-invalid="true"]:not(:disabled)';

/** An alert among what a change of the page added or rewrote. */
function alertIn(records: MutationRecord[]): Element | null {
  for (const r of records) {
    for (const n of r.addedNodes) {
      const el = n instanceof Element ? n : n.parentElement;
      const found = el?.closest(ALERT) ?? el?.querySelector(ALERT);
      if (found?.isConnected) return found;
    }
    if (r.type === 'characterData') {
      const found = r.target.parentElement?.closest(ALERT);
      if (found?.isConnected) return found;
    }
  }
  return null;
}

const inWindow = (el: Element) => {
  const r = el.getBoundingClientRect();
  return r.top >= HEAD && r.bottom <= window.innerHeight;
};

function show(alert: Element) {
  const field = alert.closest('form')?.querySelector<HTMLElement>(INVALID) ?? null;
  if (!inWindow(alert) || (field && !inWindow(field))) (field ?? alert).scrollIntoView({ block: 'center' });
  if (field && document.activeElement !== field) field.focus({ preventScroll: true });
}

/** The ref of the element whose forms are watched. */
export function errorsInView(root: HTMLElement | null): (() => void) | undefined {
  if (!root) return undefined;
  let timer = 0;
  let frame = 0;
  const observer = new MutationObserver((records) => {
    const alert = alertIn(records);
    if (!alert) return;
    stop();
    show(alert);
  });
  const stop = () => {
    observer.disconnect();
    window.clearTimeout(timer);
    window.cancelAnimationFrame(frame);
  };
  const watch = () => {
    stop();
    observer.observe(root, { childList: true, subtree: true, characterData: true });
    timer = window.setTimeout(stop, WAIT_MS);
  };
  /** Sent again with the same thing wrong: the same words stay where they are, and nothing on the page changes. */
  const sentAgain = (form: Element) => {
    frame = window.requestAnimationFrame(() => {
      frame = window.requestAnimationFrame(() => {
        const alert = form.isConnected ? form.querySelector(ALERT) : null;
        if (!alert) return;
        stop();
        show(alert);
      });
    });
  };
  const onPress = (e: Event) => {
    const target = e.target instanceof Element ? e.target : null;
    if (!target || (e instanceof KeyboardEvent && e.key !== 'Enter')) return;
    watch();
    const form = target.closest('form');
    const sends = e.type === 'submit' || (e instanceof KeyboardEvent && (e.ctrlKey || e.metaKey)) || (e.type === 'click' && target.closest('[data-submits]') !== null);
    if (form && sends) sentAgain(form);
  };
  const events = ['click', 'change', 'submit', 'keydown'] as const;
  for (const name of events) root.addEventListener(name, onPress, true);
  return () => {
    stop();
    for (const name of events) root.removeEventListener(name, onPress, true);
  };
}
