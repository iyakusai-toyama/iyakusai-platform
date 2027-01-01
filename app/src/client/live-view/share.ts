import { useEffect, useSyncExternalStore } from 'react';
import { LIVE_PAGE_PATH, LIVE_SHOT_MAX_BYTES, LIVE_SHOT_PATH, type LivePageAnswer, type LivePageHello } from '../../shared/live-view';
import { isTouch, takeShot } from './shot';

// This page's side of 設定 › みんなの画面 (2027-01-01, ../../../docs/live-view.md). While the page is in view, one request waits at
// the server; it is answered when a master administrator starts or stops looking. Only between the two does the page
// send copies of itself, and the person is told (LiveViewNotice.tsx).

/** At most this often a changed page is copied; a page slow to copy rests longer (REST_TIMES its copying time). */
const SEND_EVERY_MS = 900;
const REST_TIMES = 8;
/** Touched again after this long, the page says so at once. */
const IDLE_SECONDS = 60;
const RETRY_MS = 5_000;
const RETRY_MAX_MS = 30_000;

const PAGE = Array.from(crypto.getRandomValues(new Uint8Array(12)), (n) => n.toString(16).padStart(2, '0')).join('');

/** Null: this page does not take part. */
let watched: boolean | null = null;
const readers = new Set<() => void>();
function setWatched(next: boolean | null): void {
  if (watched === next) return;
  watched = next;
  for (const read of readers) read();
}
const subscribe = (read: () => void) => {
  readers.add(read);
  return () => readers.delete(read);
};

/** Whether a master administrator is looking at this page now; null when it does not take part. */
export const useWatched = (): boolean | null => useSyncExternalStore(subscribe, () => watched);

/** This page takes part as this person's (the session says so); null: it does not. */
export function useShareScreen(userId: string | null): void {
  useEffect(() => (userId === null ? undefined : share()), [userId]);
}

/** The screen's name: the browser tab's, without the app's. */
const titleNow = () => document.title.replace(/｜医薬祭 委員会アプリ$/, '').slice(0, 400);

const wait = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = window.setTimeout(resolve, ms);
    signal.addEventListener('abort', () => (window.clearTimeout(timer), resolve()), { once: true });
  });

async function gzip(text: string): Promise<{ body: Blob | string; type: string }> {
  if (typeof CompressionStream === 'undefined') return { body: text, type: 'application/json' };
  const packed = new Response(new Blob([text]).stream().pipeThrough(new CompressionStream('gzip')));
  return { body: await packed.blob(), type: 'application/gzip' };
}

function share(): () => void {
  const end = new AbortController();
  const { signal } = end;
  let asking: AbortController | null = null;
  let touchedAt = Date.now();
  let saidTitle = '';
  let tooLarge = false;
  let sent = '';
  let sending: Promise<void> | null = null;
  let changedSince = false;
  let rest = SEND_EVERY_MS;
  let timer: number | undefined;

  /** The request that waits is of no use any more (another screen, out of view): the loop below asks anew. */
  const askAnew = () => asking?.abort();

  const post = (url: string, body: BodyInit, type: string, stop: AbortSignal) =>
    fetch(url, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': type, 'X-SMM-CSRF': '1' }, body, signal: stop });

  /** Copies the page and sends it, unless it is as it was (`always`: the server has none). */
  async function send(always: boolean): Promise<void> {
    const from = performance.now();
    let text = JSON.stringify(takeShot());
    const tooMuch = () => new Blob([text]).size > LIVE_SHOT_MAX_BYTES;
    if (tooMuch()) text = JSON.stringify(takeShot(false));
    rest = Math.max(SEND_EVERY_MS, (performance.now() - from) * REST_TIMES);
    if (tooMuch() !== tooLarge) {
      tooLarge = !tooLarge;
      askAnew();
    }
    if (tooLarge || (!always && text === sent)) return;
    const { body, type } = await gzip(text);
    const res = await post(`${LIVE_SHOT_PATH}?page=${PAGE}`, body, type, signal);
    // Nobody looks any more.
    if (res.status === 409) setWatched(false);
    else if (!res.ok) throw new Error(String(res.status));
    else sent = text;
  }

  /** One copy at a time. */
  async function sendNow(always: boolean): Promise<void> {
    await sending?.catch(() => undefined);
    window.clearTimeout(timer);
    timer = undefined;
    changedSince = false;
    sending = send(always).finally(() => {
      sending = null;
      if (changedSince) changed();
    });
    return sending;
  }

  function changed(): void {
    if (!watched || signal.aborted) return;
    if (sending) changedSince = true;
    else
      timer ??= window.setTimeout(() => {
        sendNow(false).catch(() => {
          rest = RETRY_MS;
          changed();
        });
      }, rest);
  }

  const touched = () => {
    const before = touchedAt;
    touchedAt = Date.now();
    if (touchedAt - before > IDLE_SECONDS * 1000) askAnew();
  };

  async function run(): Promise<void> {
    let failures = 0;
    while (!signal.aborted) {
      if (document.visibilityState !== 'visible') {
        setWatched(false);
        // Until it is in view again.
        await new Promise<void>((resolve) => {
          const seen = () => {
            if (document.visibilityState !== 'visible' && !signal.aborted) return;
            document.removeEventListener('visibilitychange', seen);
            resolve();
          };
          document.addEventListener('visibilitychange', seen, { signal });
          signal.addEventListener('abort', seen, { once: true });
        });
        continue;
      }
      asking = new AbortController();
      const { signal: anew } = asking;
      saidTitle = titleNow();
      const hello: LivePageHello = {
        page: PAGE,
        title: saidTitle,
        width: window.innerWidth,
        height: window.innerHeight,
        touch: isTouch(),
        idleSeconds: Math.round((Date.now() - touchedAt) / 1000),
        watched: watched === true,
        tooLarge,
      };
      try {
        const res = await post(LIVE_PAGE_PATH, JSON.stringify(hello), 'application/json', anew);
        // Not for this sign-in, or not on this server. (401 is asked again: the session has a new key after a confirmation.)
        if (res.status === 403 || res.status === 404) break;
        if (!res.ok) throw new Error(String(res.status));
        const { state } = (await res.json()) as LivePageAnswer;
        failures = 0;
        setWatched(state !== 'idle');
        if (state === 'send') await sendNow(true);
      } catch {
        if (anew.aborted || signal.aborted) continue;
        setWatched(false);
        failures += 1;
        await wait(Math.min(RETRY_MS * failures, RETRY_MAX_MS) * (0.75 + Math.random() / 2), signal);
      }
    }
    if (!signal.aborted) setWatched(false);
  }

  const observer = new MutationObserver(() => {
    if (titleNow() !== saidTitle) askAnew();
    changed();
  });
  observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
  // What a field holds, where a list is scrolled to and a picture's arrival change no element.
  for (const kind of ['input', 'change', 'click', 'keyup', 'scroll', 'focusin', 'focusout', 'load']) document.addEventListener(kind, changed, { capture: true, passive: true, signal });
  window.addEventListener('resize', changed, { signal });
  for (const kind of ['pointerdown', 'keydown', 'wheel', 'touchmove', 'input']) document.addEventListener(kind, touched, { capture: true, passive: true, signal });
  document.addEventListener('visibilitychange', () => document.visibilityState !== 'visible' && askAnew(), { signal });

  setWatched(false);
  void run();
  return () => {
    end.abort();
    askAnew();
    window.clearTimeout(timer);
    observer.disconnect();
    setWatched(null);
  };
}
