import { MASTER_KINDS, spreadsheetIdOf, type MasterKind } from '../../../shared/books-master.js';
import type { BooksStore } from '../store.js';

// Which spreadsheet holds which fiscal year's 会計帳簿（原本・控え） (2026-12-25), in the books' settings table: a list for
// each kind, with one version against an older screen. An earlier image ignores these keys.

const KEYS: Record<MasterKind, string> = { original: 'masterFiles', backup: 'masterBackups' };
const VERSION_KEY = 'masterFilesVersion';

export interface MasterFile {
  kind: MasterKind;
  fiscalYear: number;
  spreadsheetId: string;
  setAt: string;
  setBy: string;
}

/** The files, oldest year first, a year's original before its backup. */
export function masterFiles(store: BooksStore): { files: MasterFile[]; version: number } {
  const files = MASTER_KINDS.flatMap((kind) => {
    const saved = store.setting<unknown>(KEYS[kind], []);
    return (Array.isArray(saved) ? (saved as Omit<MasterFile, 'kind'>[]) : []).filter((f) => Number.isInteger(f?.fiscalYear) && typeof f.spreadsheetId === 'string' && spreadsheetIdOf(f.spreadsheetId) !== null).map((f): MasterFile => ({ ...f, kind }));
  });
  return { files: files.sort((a, b) => a.fiscalYear - b.fiscalYear || MASTER_KINDS.indexOf(a.kind) - MASTER_KINDS.indexOf(b.kind)), version: store.setting<number>(VERSION_KEY, 1) };
}

/** Inside a transaction, after the version was checked. */
export function saveMasterFiles(store: BooksStore, files: readonly MasterFile[], version: number): void {
  for (const kind of MASTER_KINDS) {
    store.setSetting(
      KEYS[kind],
      files.filter((f) => f.kind === kind).map(({ fiscalYear, spreadsheetId, setAt, setBy }) => ({ fiscalYear, spreadsheetId, setAt, setBy })),
    );
  }
  store.setSetting(VERSION_KEY, version);
}
