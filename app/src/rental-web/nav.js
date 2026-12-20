// The row of tabs on the rental screens (index.html, supplies.html), as on the common screens
// (src/client/components/AppShell.tsx, GlobalNav; 2026-12-05): one tab for every module. Where the row is wider than
// the screen (900px and narrower, styles.css) it scrolls sideways, and this brings this screen's tab into view with a
// little of its neighbour, scrolling only the row. Where the row is wider than the nav, ‹ and › buttons at its ends
// move it about a screen (2026-12-20; from 2026-12-19 a drawn ‹ › that took no tap), as GlobalNav does. They are made
// here, so that the two HTML files keep the same row as the common screens. The one at the row's end is dimmed
// (aria-disabled) and keeps the focus. data-scrolls / data-more-left / data-more-right on the nav say which.
(() => {
  const row = document.querySelector('.global-nav > ul');
  if (!row) return;
  const nav = row.parentElement;
  const show = () => {
    const tab = row.querySelector('a[aria-current="page"]');
    if (!tab || row.scrollWidth <= row.clientWidth) return;
    const box = row.getBoundingClientRect();
    const at = tab.getBoundingClientRect();
    const peek = 32;
    if (at.left < box.left + peek) row.scrollLeft -= box.left + peek - at.left;
    else if (at.right > box.right - peek) row.scrollLeft += at.right - (box.right - peek);
  };
  const button = (way, label, mark) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'nav-scroll-btn';
    b.hidden = true;
    b.setAttribute('aria-label', label);
    b.title = label;
    b.setAttribute('data-testid', way < 0 ? 'nav-scroll-prev' : 'nav-scroll-next');
    const span = document.createElement('span');
    span.setAttribute('aria-hidden', 'true');
    span.textContent = mark;
    b.append(span);
    b.addEventListener('click', () => {
      if (b.getAttribute('aria-disabled') === 'true') return;
      // About a screen, a whole tab at the edge: › brings the tab cut at the right edge to the left edge, ‹ the one cut
      // at the left edge to the right edge.
      const box = row.getBoundingClientRect();
      const tabs = [...row.querySelectorAll(':scope > li:not([hidden]) > a')].map((a) => a.getBoundingClientRect());
      const cut = way > 0 ? tabs.find((t) => t.right > box.right + 1) : tabs.reverse().find((t) => t.left < box.left - 1);
      let step = cut ? (way > 0 ? cut.left - box.left : cut.right - box.right) : way * row.clientWidth;
      if (step * way < 24) step = way * Math.max(row.clientWidth - 56, 56);
      const still = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
      row.scrollBy({ left: step, behavior: still ? 'auto' : 'smooth' });
    });
    return b;
  };
  const prev = button(-1, '前の機能を表示', '‹');
  const next = button(1, '次の機能を表示', '›');
  if (nav) {
    nav.insertBefore(prev, row);
    nav.append(next);
  }
  let over = false;
  const edges = () => {
    if (!nav) return;
    const was = over;
    // Wider than the nav itself (not the row, which the buttons narrow): the buttons come and go at one width.
    over = row.scrollWidth > nav.clientWidth + 1;
    const left = over && row.scrollLeft > 2;
    const right = over && row.scrollLeft + row.clientWidth < row.scrollWidth - 2;
    nav.toggleAttribute('data-scrolls', over);
    nav.toggleAttribute('data-more-left', left);
    nav.toggleAttribute('data-more-right', right);
    prev.hidden = !over;
    next.hidden = !over;
    prev.setAttribute('aria-disabled', String(!left));
    next.setAttribute('aria-disabled', String(!right));
    // The buttons came (the row narrows by their width): this screen's tab is brought into view again.
    if (over && !was) show();
  };
  show();
  edges();
  row.addEventListener('scroll', edges, { passive: true });
  if (typeof ResizeObserver !== 'undefined') {
    const resized = new ResizeObserver(edges);
    resized.observe(row);
    if (nav) resized.observe(nav);
  }
  // パスワード帳 and Webサイト appear once the server says so (and app.js may keep 物品貸出 alone), which moves this
  // screen's tab along the row.
  new MutationObserver(() => {
    show();
    edges();
  }).observe(row, { subtree: true, childList: true, attributes: true, attributeFilter: ['hidden'] });
})();
