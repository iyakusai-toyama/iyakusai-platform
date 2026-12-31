/**
 * As a ref: what has just taken the place of a longer form is seen from its start. The window keeps how far it was
 * scrolled, so a preview otherwise opens somewhere in its middle. The button that was pressed is gone by then: the
 * keyboard goes on from here (the element has tabIndex -1).
 */
export const intoView = (el: HTMLElement | null) => {
  el?.scrollIntoView({ block: 'start' });
  el?.focus({ preventScroll: true });
};
