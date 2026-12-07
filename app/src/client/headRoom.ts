/**
 * Room under the end of the panes that scroll on their own (2026-12-07). Such a pane is as tall as the window less
 * the row of tabs and sticks under the row, but until the page has scrolled the header (and anything else above the
 * pane) away, it sits lower and its end is below the window: its last lines could only be seen after scrolling the
 * whole page first. Each pane gets --head-room, how far its end reaches below the window while the page is at the
 * top, and the ::after rules beside each pane's own rule add that much space under its end.
 *
 * The panes: the same as those ::after rules (styles.css, components/help.css,
 * components/organizations/organizations.css; tests/unit/head-room.test.ts holds the two lists together).
 */
export const HEAD_ROOM_PANES = ['.sidebar', '.list-pane', '.orgs-list-pane', '.settings-nav', '.minutes-columns > .minutes-ai'] as const;

const SELECTOR = HEAD_ROOM_PANES.join(', ');

/** Where the element sits in the page while nothing is stuck: offsetTop leaves out the offset of a sticky box. */
function restingTop(el: HTMLElement): number {
  let top = 0;
  for (let node: HTMLElement | null = el; node; ) {
    top += node.offsetTop;
    const parent = node.offsetParent as HTMLElement | null;
    if (!parent || parent === document.body) break;
    top += parent.clientTop;
    node = parent;
  }
  return top;
}

/** Keeps --head-room on the panes under `root` measured while it is shown. Returns the function that stops it. */
export function followHeadRoom(root: HTMLElement): () => void {
  let frame = 0;
  const measure = () => {
    frame = 0;
    const windowHeight = document.documentElement.clientHeight;
    for (const pane of root.querySelectorAll<HTMLElement>(SELECTOR)) {
      const style = getComputedStyle(pane);
      const maxHeight = parseFloat(style.maxHeight);
      // Not sticky (a narrow screen, or a screen where the page itself scrolls), hidden, or not limited to the window:
      // no room.
      const room = style.position === 'sticky' && pane.offsetParent && Number.isFinite(maxHeight) ? Math.max(0, Math.ceil(restingTop(pane) + maxHeight - windowHeight)) : 0;
      const value = `${room}px`;
      if (pane.style.getPropertyValue('--head-room') !== value) pane.style.setProperty('--head-room', value);
    }
  };
  const later = () => {
    if (!frame) frame = requestAnimationFrame(measure);
  };
  // A pane comes with another screen or is shown; a notice above it opens or closes; the window changes size.
  const changes = new MutationObserver(later);
  changes.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'hidden'] });
  const sizes = new ResizeObserver(later);
  sizes.observe(document.body);
  window.addEventListener('resize', later);
  measure();
  return () => {
    if (frame) cancelAnimationFrame(frame);
    changes.disconnect();
    sizes.disconnect();
    window.removeEventListener('resize', later);
  };
}
