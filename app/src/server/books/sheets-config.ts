import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { ConfigError } from '../auth.js';
import { listedKeys } from '../config-names.js';
import { readServiceAccountKey } from '../google/service-account.js';

// The committee's spreadsheet of the books (2026-11-05): an operator file `books-sheets.json` next to the mailbox
// configuration (SMM_MAIL_CONFIG), like line.json and minutes.json. Present, the books are written to the
// spreadsheet; absent, the books work without it.
//
//   { "version": 1, "spreadsheetId": "<the id in the sheet's URL>", "serviceAccountKeyFile": "<a JSON key>",
//     "tabPrefix": "", "debounceSeconds": 30 }
//
// Version 2 (2026-12-25) is for 会計帳簿（原本） (master/): the key only, since the files — one a fiscal year — are chosen
// on the screen (会計設定 › 外部連携):
//
//   { "version": 2, "serviceAccountKeyFile": "<a JSON key>", "debounceSeconds": 30 }
//
// In version 1, the spreadsheet is the committee's master copy of the books: a file of its own on the shared drive that members read
// and do not write (see sheets.ts). tabPrefix (none by default) goes before every tab's name.
// The key is a Google Cloud service account's JSON key (only client_email and private_key are read). The sheet is
// shared with that service account's address as an editor; the account has no other access. The key file must be
// readable by its owner only (600) and is never logged or copied.

export const BOOKS_SHEETS_FILE = 'books-sheets.json';
const KNOWN = new Set(['version', 'spreadsheetId', 'serviceAccountKeyFile', 'tabPrefix', 'debounceSeconds']);
const KNOWN_2 = new Set(['version', 'serviceAccountKeyFile', 'debounceSeconds']);
const SPREADSHEET_ID = /^[A-Za-z0-9_-]{20,100}$/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

export interface BooksSheetsConfig {
  /** The one file of version 1; null in version 2 (the files are chosen on the screen). */
  spreadsheetId: string | null;
  clientEmail: string;
  privateKey: string;
  tabPrefix: string;
  debounceSeconds: number;
}

/** Validates the document; the key is passed by the caller (tests give a generated one). */
export function validateBooksSheetsConfig(raw: unknown, key: { clientEmail: string; privateKey: string }): BooksSheetsConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ConfigError(`${BOOKS_SHEETS_FILE} はオブジェクトで指定してください。`);
  const o = raw as Record<string, unknown>;
  const files = o.version === 2;
  const unknown = Object.keys(o).filter((k) => !(files ? KNOWN_2 : KNOWN).has(k));
  if (unknown.length > 0) throw new ConfigError(`${BOOKS_SHEETS_FILE} に不明な項目があります: ${listedKeys(unknown)}`);
  if (o.version !== 1 && !files) throw new ConfigError(`${BOOKS_SHEETS_FILE} の version は 1 か 2 にしてください。`);
  if (!files && (typeof o.spreadsheetId !== 'string' || !SPREADSHEET_ID.test(o.spreadsheetId))) throw new ConfigError('spreadsheetId はスプレッドシートの URL の /d/ と /edit の間の文字列で指定してください。');
  const prefix = o.tabPrefix ?? '';
  if (typeof prefix !== 'string' || prefix.length > 20 || CONTROL.test(prefix) || /['!]/.test(prefix)) throw new ConfigError('tabPrefix は 20 文字までで、\' と ! を含めないでください。');
  const debounce = o.debounceSeconds ?? 30;
  if (typeof debounce !== 'number' || !Number.isInteger(debounce) || debounce < 5 || debounce > 3600) throw new ConfigError('debounceSeconds は 5〜3600 の整数にしてください。');
  return { spreadsheetId: files ? null : (o.spreadsheetId as string), clientEmail: key.clientEmail, privateKey: key.privateKey, tabPrefix: prefix, debounceSeconds: debounce };
}

/** books-sheets.json next to the mailbox configuration, or null when there is none (the spreadsheet is off). */
export function loadBooksSheetsConfig(mailConfigFile: string): BooksSheetsConfig | null {
  const file = join(dirname(resolve(mailConfigFile)), BOOKS_SHEETS_FILE);
  if (!existsSync(file)) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    throw new ConfigError(`${BOOKS_SHEETS_FILE} を JSON として読み込めません。`);
  }
  const keyFile = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>).serviceAccountKeyFile : undefined;
  return validateBooksSheetsConfig(raw, readServiceAccountKey(keyFile));
}
