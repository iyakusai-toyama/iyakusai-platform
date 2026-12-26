// 会計's address part (2026-12-18, #315 / v2 再構成): apart from the books' screens, so the app's routes read it
// without loading the tab's code. Every section of BOOKS_SECTIONS (BooksView.tsx) has its key here.

/** A section's key: the URL (#/books/<key>) and the switch's test id (books-section-<key>). */
export type BooksSection = string;

/** The keys of BOOKS_SECTIONS. The public demo's recording visits each (scripts/pages-demo/record.mjs, which Node runs without a build: only `import type` in this file). */
export const BOOKS_SECTION_KEYS = ['todo', 'accounts', 'statements', 'cash', 'cash-witness', 'filebox', 'claims', 'claims-review', 'payments', 'deposits', 'open-items', 'ledger', 'ledger-view', 'backup-import', 'month-close', 'month-report', 'reports', 'settings', 'yayoi', 'conversion'] as const;
export type BooksSectionKey = (typeof BOOKS_SECTION_KEYS)[number];

/** Keys of screens that moved into another key (aliases for existing links / bookmarks). */
const MOVED_SECTIONS: Readonly<Record<string, BooksSection>> = {
  home: 'todo',
  bank: 'accounts',
  invoices: 'payments',
};

/**
 * 編集・記帳／閲覧／申請 (2026-12-21, the chair): one record has a screen to change it and one to read it. A link to the
 * one this person does not have opens the other (a 閲覧 member's #/books/ledger opens 帳簿（取引一覧）, 会計課's
 * #/books/claims-review left for a member opens 立替の申請).
 */
export const STAND_IN_SECTIONS: Readonly<Record<string, BooksSection>> = {
  ledger: 'ledger-view',
  'ledger-view': 'ledger',
  'month-close': 'month-report',
  'month-report': 'month-close',
  'claims-review': 'claims',
  cash: 'cash-witness',
  'cash-witness': 'cash',
};

export function parseBooksSection(value: string | undefined): BooksSection | null {
  const key = value !== undefined && Object.hasOwn(MOVED_SECTIONS, value) ? MOVED_SECTIONS[value] : value;
  return BOOKS_SECTION_KEYS.some((k) => k === key) ? (key as BooksSection) : null;
}
