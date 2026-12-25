import { spreadsheetIdOf } from '../../../shared/books-master.js';
import type { BooksStore } from '../store.js';

// Which spreadsheet holds which fiscal year's 会計帳簿（原本） (2026-12-25), in the books' settings table: `masterFiles`
// with a version against an older screen. An earlier image ignores both keys.

const KEY = 'masterFiles';
const VERSION_KEY = 'masterFilesVersion';

export interface MasterFile {
  fiscalYear: number;
  spreadsheetId: string;
  setAt: string;
  setBy: string;
}

/** The files, oldest year first. */
export function masterFiles(store: BooksStore): { files: MasterFile[]; version: number } {
  const saved = store.setting<unknown>(KEY, []);
  const files = (Array.isArray(saved) ? (saved as MasterFile[]) : []).filter((f) => Number.isInteger(f?.fiscalYear) && typeof f.spreadsheetId === 'string' && spreadsheetIdOf(f.spreadsheetId) !== null);
  return { files: files.sort((a, b) => a.fiscalYear - b.fiscalYear), version: store.setting<number>(VERSION_KEY, 1) };
}

/** Inside a transaction, after the version was checked. */
export function saveMasterFiles(store: BooksStore, files: MasterFile[], version: number): void {
  store.setSetting(KEY, files);
  store.setSetting(VERSION_KEY, version);
}
