// 会計's address part (2026-12-18, #315 / v2 再構成): apart from the books' screens, so the app's routes read it
// without loading the tab's code. Every section of BOOKS_SECTIONS (BooksView.tsx) has its key here.

/** A section's key: the URL (#/books/<key>) and the switch's test id (books-section-<key>). */
export type BooksSection = string;

/** The keys of BOOKS_SECTIONS. */
export const BOOKS_SECTION_KEYS = ['todo', 'accounts', 'statements', 'cash', 'filebox', 'claims', 'payments', 'deposits', 'open-items', 'ledger', 'month-close', 'reports', 'settings', 'yayoi', 'conversion'] as const;
export type BooksSectionKey = (typeof BOOKS_SECTION_KEYS)[number];

/** Keys of screens that moved into another key (aliases for existing links / bookmarks). */
const MOVED_SECTIONS: Readonly<Record<string, BooksSection>> = {
  home: 'todo',
  bank: 'accounts',
  invoices: 'payments',
};

export function parseBooksSection(value: string | undefined): BooksSection | null {
  const key = value !== undefined && Object.hasOwn(MOVED_SECTIONS, value) ? MOVED_SECTIONS[value] : value;
  return BOOKS_SECTION_KEYS.some((k) => k === key) ? (key as BooksSection) : null;
}
