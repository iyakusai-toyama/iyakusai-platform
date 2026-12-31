/**
 * As a ref: what has just taken the place of a longer form is seen from its start. The window keeps how far it was
 * scrolled, so a preview otherwise opens somewhere in its middle.
 */
export const intoView = (el: HTMLElement | null) => el?.scrollIntoView({ block: 'start' });
