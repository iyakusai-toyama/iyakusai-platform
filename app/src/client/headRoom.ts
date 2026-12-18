/**
 * Room under the end of the panes that scroll on their own (2026-12-07). Such a pane is as tall as the window less
 * the row of tabs and sticks under the row, but until the page has scrolled the header (and anything else above the
 * pane) away, it sits lower and its end is below the window: its last lines could only be seen after scrolling the
 * whole page first. Each pane gets --head-room, how far its end reaches below the window while the page is at the
 * top, and the ::after rules beside each pane's own rule add that much space under its end.
 *
 * The panes: the same as those ::after rules (styles.css, components/help.css,
 * components/organizations/organizations.css, components/payments/payments.css,
 * components/books/ui/books-v2.css; tests/unit/head-room.test.ts holds the two lists together).
 */
export const HEAD_ROOM_PANES = ['.sidebar', '.list-pane', '.orgs-list-pane', '.settings-nav', '.minutes-columns > .minutes-ai', '.pay-list', '.books-v2-sidenav'] as const;

const SELECTOR = HEAD_ROOM_PANES.join(', ');

/** Keeps --head-room on the panes under `root` measured while it is shown. Returns the function that stops it. */
export function followHeadRoom(root: HTMLElement): () => void {
  let frame = 0;
  // A pane was stuck when last measured: measured again once the page scrolls it loose.
  let stuck = false;
  const measure = () => {
    frame = 0;
    stuck = false;
    const windowHeight = document.documentElement.clientHeight;
    for (const pane of root.querySelectorAll<HTMLElement>(SELECTOR)) {
      const style = getComputedStyle(pane);
      const maxHeight = parseFloat(style.maxHeight);
      let room = 0;
      // Not sticky (a narrow screen, or a screen where the page itself scrolls), hidden, or not limited to the window:
      // no room.
      if (style.position === 'sticky' && pane.offsetParent && Number.isFinite(maxHeight)) {
        const top = pane.getBoundingClientRect().top;
        // While it sticks, where it rests in the page cannot be read (offsetTop moves with it too): keep the room.
        if (top <= parseFloat(style.top) + 0.5 && window.scrollY > 0) {
          stuck = true;
          continue;
        }
        room = Math.max(0, Math.ceil(top + window.scrollY + maxHeight - windowHeight));
      }
      const value = `${room}px`;
      if (pane.style.getPropertyValue('--head-room') !== value) pane.style.setProperty('--head-room', value);
    }
  };
  const later = () => {
    if (!frame) frame = requestAnimationFrame(measure);
  };
  const scrolled = () => {
    if (stuck) later();
  };
  // A pane comes with another screen or is shown; a notice above it opens or closes; the window changes size.
  const changes = new MutationObserver(later);
  changes.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'hidden'] });
  const sizes = new ResizeObserver(later);
  sizes.observe(document.body);
  window.addEventListener('resize', later);
  window.addEventListener('scroll', scrolled, { passive: true });
  measure();
  return () => {
    if (frame) cancelAnimationFrame(frame);
    changes.disconnect();
    sizes.disconnect();
    window.removeEventListener('resize', later);
    window.removeEventListener('scroll', scrolled);
  };
}
