import { useEffect, useRef } from 'react';
import { useWatched } from './share';

/**
 * While a master administrator looks at this page (2027-01-01): said on the page itself. It takes no clicks. It is a
 * popover, so that no menu or dialog of the page is in front of it; where the browser has none, it is fixed at its place.
 */
export function LiveViewNotice() {
  const watched = useWatched();
  const words = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const box = words.current;
    if (!watched || !box?.showPopover) return;
    box.showPopover();
    // A dialog opened later comes in front of what is there: shown again, it is the last one.
    const opened = new MutationObserver((changes) => {
      if (!changes.some(({ target }) => target instanceof HTMLDialogElement && target.open)) return;
      box.hidePopover();
      box.showPopover();
    });
    opened.observe(document.body, { subtree: true, attributes: true, attributeFilter: ['open'] });
    return () => opened.disconnect();
  }, [watched]);
  if (watched === null) return null;
  return (
    <div id="live-view-notice" role="status" data-testid="live-view-notice">
      {watched && (
        <span ref={words} popover="manual">
          管理者がこの画面を見ています
        </span>
      )}
    </div>
  );
}
