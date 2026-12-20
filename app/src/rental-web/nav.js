// The row of tabs on the rental screens (index.html, supplies.html), as on the common screens
// (src/client/components/AppShell.tsx, GlobalNav; 2026-12-05): one tab for every module. Where the row is wider than
// the screen (900px and narrower, styles.css) it scrolls sideways, and this brings this screen's tab into view with a
// little of its neighbour, scrolling only the row. Where the row goes on past an edge, that edge fades and shows ‹ or ›
// (data-more-left / data-more-right on the nav, 2026-12-19), as GlobalNav does.
(() => {
  const row = document.querySelector('.global-nav > ul');
  if (!row) return;
  const show = () => {
    const tab = row.querySelector('a[aria-current="page"]');
    if (!tab || row.scrollWidth <= row.clientWidth) return;
    const box = row.getBoundingClientRect();
    const at = tab.getBoundingClientRect();
    const peek = 32;
    if (at.left < box.left + peek) row.scrollLeft -= box.left + peek - at.left;
    else if (at.right > box.right - peek) row.scrollLeft += at.right - (box.right - peek);
  };
  show();
  const nav = row.parentElement;
  const edges = () => {
    if (!nav) return;
    nav.toggleAttribute('data-more-left', row.scrollLeft > 2);
    nav.toggleAttribute('data-more-right', row.scrollLeft + row.clientWidth < row.scrollWidth - 2);
  };
  edges();
  row.addEventListener('scroll', edges, { passive: true });
  if (typeof ResizeObserver !== 'undefined') new ResizeObserver(edges).observe(row);
  // パスワード帳 and Webサイト appear once the server says so, which moves this screen's tab along the row.
  new MutationObserver(() => {
    show();
    edges();
  }).observe(row, { subtree: true, attributes: true, attributeFilter: ['hidden'] });
})();
