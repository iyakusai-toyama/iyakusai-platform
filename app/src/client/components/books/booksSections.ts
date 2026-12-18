// 会計's address part (2026-12-18, #315): apart from the books' screens, so the app's routes read it without loading
// the tab's code. Every section of BOOKS_SECTIONS (BooksView.tsx) has its key here; the type of its key says so.

/** A section's key: the URL (#/books/<key>) and the switch's test id (books-section-<key>). */
export type BooksSection = string;

/** The keys of BOOKS_SECTIONS. */
export const BOOKS_SECTION_KEYS = ['todo', 'accounts', 'statements', 'filebox', 'claims', 'payments', 'deposits', 'ledger', 'reports', 'settings', 'yayoi', 'conversion'] as const;
export type BooksSectionKey = (typeof BOOKS_SECTION_KEYS)[number];

/** Keys of screens that moved into another tab (2026-12-11): the links to them (Discord, bookmarks) still open it. */
const MOVED_SECTIONS: Readonly<Record<string, BooksSection>> = {
  cash: 'accounts',
};

export function parseBooksSection(value: string | undefined): BooksSection | null {
  const key = value !== undefined && Object.hasOwn(MOVED_SECTIONS, value) ? MOVED_SECTIONS[value] : value;
  return BOOKS_SECTION_KEYS.some((k) => k === key) ? (key as BooksSection) : null;
}
