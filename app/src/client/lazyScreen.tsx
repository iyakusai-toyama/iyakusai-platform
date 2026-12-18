import { useEffect, useState, type ComponentType, type ReactNode } from 'react';

// The tabs' screens are loaded when first opened (2026-12-18, #315): the first load carries the home, the sign-in, the
// header and the mail, and each other tab comes as its own file. Those files carry the build's hash in their name, so a
// release takes the old ones away: a tab left open from before cannot load a screen it has not opened yet. ScreenSlot
// says so and offers a reload; it never reloads by itself (a mail being written would be lost), and the header, the
// other tabs and the compose window stay usable.
//
// Not React.lazy with Suspense: React holds a screen back about 300 ms after showing a Suspense fallback, so every tab
// opened the first time took 0.3 s even with its file at hand (measured: 印刷 20–29 ms before the split, 306–322 ms with
// React.lazy). ScreenSlot shows the wait itself and the screen as soon as its file is in.

/** A screen whose code is loaded when it is first shown. */
export interface LazyScreen<P> {
  /** The screen once its file is in (then it shows at once), else null. */
  readonly loaded: ComponentType<P> | null;
  /** Loads its file once; a failure is not kept, so the next call tries again. */
  load: () => Promise<ComponentType<P>>;
}

export function lazyScreen<P extends object>(importScreen: () => Promise<ComponentType<P>>): LazyScreen<P> {
  let loaded: ComponentType<P> | null = null;
  let pending: Promise<ComponentType<P>> | null = null;
  return {
    get loaded() {
      return loaded;
    },
    load: () =>
      (pending ??= importScreen().then(
        (screen) => (loaded = screen),
        (error: unknown) => {
          pending = null;
          throw error;
        },
      )),
  };
}

/** The entry script a page names (the build's index-<hash>.js), as an absolute URL. */
function entryOf(html: string, base: string): string | null {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const src = doc.querySelector('script[type="module"][src]')?.getAttribute('src');
  return src ? new URL(src, base).href : null;
}

/**
 * Whether the server now has another build than this page: its page names another entry script. Unknown (the server
 * does not answer, the development server) is "no": the screen then offers to try again.
 */
export async function newVersionOut(): Promise<boolean> {
  const own = document.querySelector<HTMLScriptElement>('script[type="module"][src]')?.src;
  if (!own) return false;
  try {
    const response = await fetch(window.location.pathname, { cache: 'no-store', credentials: 'same-origin' });
    if (!response.ok) return false;
    const entry = entryOf(await response.text(), response.url);
    return entry !== null && entry !== own;
  } catch {
    return false;
  }
}

type Failure = 'checking' | 'new-version' | 'network';

/** Where a screen's wait and failure stand: the content area under the header and the tabs, at the screens' height (.layout). */
function ScreenFrame({ children }: { children: ReactNode }) {
  return (
    <div className="layout">
      <main className="main">{children}</main>
    </div>
  );
}

/**
 * A lazily loaded screen's place: the wait while its file loads (the first time only), a failure to load it, then the
 * screen as `children` draws it. Give it `key` = the tab, so another tab starts afresh (and tries a failed file again).
 */
export function ScreenSlot<P extends object>({ screen, children }: { screen: LazyScreen<P>; children: (Screen: ComponentType<P>) => ReactNode }) {
  const [shown, setShown] = useState<ComponentType<P> | null>(() => screen.loaded);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (shown) return;
    let live = true;
    screen.load().then(
      (loaded) => {
        if (live) setShown(() => loaded);
      },
      () => {
        if (!live) return;
        setFailure('checking');
        void newVersionOut().then((out) => {
          if (live) setFailure(out ? 'new-version' : 'network');
        });
      },
    );
    return () => {
      live = false;
    };
  }, [screen, shown, attempt]);

  if (shown) return children(shown);
  return (
    <ScreenFrame>
      {failure === null || failure === 'checking' ? (
        <div className="status loading" role="status" aria-live="polite">
          <span className="spinner" aria-hidden="true" />
          画面を読み込み中…
        </div>
      ) : failure === 'new-version' ? (
        <div className="status warning" role="alert" data-testid="screen-load-failed">
          新しい版が出ています。再読み込みしてください。
          <button type="button" onClick={() => window.location.reload()}>
            再読み込み
          </button>
        </div>
      ) : (
        <div className="status error" role="alert" data-testid="screen-load-failed">
          画面を読み込めませんでした。通信を確認して、再試行してください。
          <button
            type="button"
            onClick={() => {
              setFailure(null);
              setAttempt((n) => n + 1);
            }}
          >
            再試行
          </button>
        </div>
      )}
    </ScreenFrame>
  );
}
