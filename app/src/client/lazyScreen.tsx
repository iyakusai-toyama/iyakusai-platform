import { Component, lazy, Suspense, useState, type ComponentType, type ReactNode } from 'react';

// The tabs' screens are loaded when first opened (2026-12-18, #315): the first load carries the home, the sign-in, the
// header and the mail, and each other tab comes as its own file. Those files carry the build's hash in their name, so a
// release takes the old ones away: a tab left open from before cannot load a screen it has not opened yet. ScreenSlot
// says so and offers a reload; it never reloads by itself (a mail being written would be lost), and the header, the
// other tabs and the compose window stay usable.

/** A screen's code could not be loaded (the file is gone after a release, or the network failed). */
export class ScreenLoadError extends Error {
  constructor(cause: unknown) {
    super('画面を読み込めませんでした。', { cause });
    this.name = 'ScreenLoadError';
  }
}

// The screens whose load failed, each with the way to make a new try. React.lazy keeps its failure, and a screen given a
// new one while it waits would start another load at once (and fail again, without end): a new one is given only when
// a screen's place starts afresh (再試行, or the tab opened again; ScreenSlot).
const failedScreens = new Set<() => void>();

function retryFailedScreens(): void {
  for (const renew of [...failedScreens]) renew();
}

/** A screen whose code is loaded when it is first shown; once loaded, it shows at once. */
export function lazyScreen<P extends object>(load: () => Promise<ComponentType<P>>): ComponentType<P> {
  const make = () =>
    lazy(() =>
      load().then(
        (screen) => ({ default: screen }),
        (error: unknown) => {
          failedScreens.add(renew);
          throw new ScreenLoadError(error);
        },
      ),
    );
  let current = make();
  function renew() {
    failedScreens.delete(renew);
    current = make();
  }
  return function LazyScreen(props: P) {
    const Shown = current;
    return <Shown {...props} />;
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

interface BoundaryProps {
  children: ReactNode;
  onRetry: () => void;
}

/** Catches a screen that could not be loaded; any other error goes on as before. */
class ScreenBoundary extends Component<BoundaryProps, { error: unknown; failure: Failure | null }> {
  override state: { error: unknown; failure: Failure | null } = { error: null, failure: null };
  private alive = false;

  static getDerivedStateFromError(error: unknown): { error: unknown; failure: Failure } {
    return { error, failure: 'checking' };
  }

  override componentDidMount() {
    this.alive = true;
  }

  override componentWillUnmount() {
    this.alive = false;
  }

  override componentDidCatch(error: unknown) {
    if (!(error instanceof ScreenLoadError)) return;
    void newVersionOut().then((out) => {
      if (this.alive) this.setState({ failure: out ? 'new-version' : 'network' });
    });
  }

  override render() {
    const { error, failure } = this.state;
    if (!failure) return this.props.children;
    if (!(error instanceof ScreenLoadError)) throw error;
    return (
      <ScreenFrame>
        {failure === 'checking' ? (
          <div className="status loading" role="status" aria-live="polite" data-testid="screen-load-failed">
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
              onClick={this.props.onRetry}
            >
              再試行
            </button>
          </div>
        )}
      </ScreenFrame>
    );
  }
}

/** Where a screen's wait and failure stand: the content area under the header and the tabs, at the screens' height. */
function ScreenFrame({ children }: { children: ReactNode }) {
  return (
    <div className="layout home-layout">
      <main className="main">
        {children}
      </main>
    </div>
  );
}

/**
 * A lazily loaded screen's place: the wait while its code loads (the first time only), and a failure to load it.
 * Give it `key` = the screen, so another tab starts afresh.
 */
export function ScreenSlot({ children }: { children: ReactNode }) {
  // A place that starts afresh tries a failed screen again (once, before its first paint).
  const [attempt, setAttempt] = useState(() => {
    retryFailedScreens();
    return 0;
  });
  return (
    <ScreenBoundary
      key={attempt}
      onRetry={() => {
        retryFailedScreens();
        setAttempt((n) => n + 1);
      }}
    >
      <Suspense
        fallback={
          <ScreenFrame>
            <div className="status loading" role="status" aria-live="polite">
              <span className="spinner" aria-hidden="true" />
              画面を読み込み中…
            </div>
          </ScreenFrame>
        }
      >
        {children}
      </Suspense>
    </ScreenBoundary>
  );
}
