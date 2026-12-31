import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { ConfigError } from '../auth.js';
import { listedKeys } from '../config-names.js';
import { readServiceAccountKey, type ServiceAccountKey } from '../google/service-account.js';

// Sending to the people of a table (2026-12-31, ../../../docs/connect.md): an operator file `connect.json` next to the
// mailbox configuration (SMM_MAIL_CONFIG). Absent, the feature is off (no screen offers it).
//
//   { "version": 1, "serviceAccountKeyFile": "<a JSON key>" }
//
// The key is a Google Cloud service account's JSON key (the Sheets API enabled in its project), for reading only: a
// member shares a spreadsheet with the account's address as a viewer, and whoever may send here can then read it by its
// address. So it must be an account of its own: the books' account can open the books (mailbox/config.ts refuses the
// same one). Without a key only pasted tables are read.

export const CONNECT_CONFIG_FILE = 'connect.json';
const KNOWN = new Set(['version', 'serviceAccountKeyFile']);

export interface ConnectConfig {
  /** Reads the spreadsheets shared with it; null: pasted tables only. */
  sheetKey: ServiceAccountKey | null;
}

/** Validates the document; the key is passed by the caller (tests give a generated one). */
export function validateConnectConfig(raw: unknown, sheetKey: ServiceAccountKey | null): ConnectConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ConfigError(`${CONNECT_CONFIG_FILE} はオブジェクトで指定してください。`);
  const o = raw as Record<string, unknown>;
  const unknown = Object.keys(o).filter((k) => !KNOWN.has(k));
  if (unknown.length > 0) throw new ConfigError(`${CONNECT_CONFIG_FILE} に不明な項目があります: ${listedKeys(unknown)}`);
  if (o.version !== 1) throw new ConfigError(`${CONNECT_CONFIG_FILE} の version は 1 にしてください。`);
  return { sheetKey };
}

/** connect.json next to the mailbox configuration, or null when there is none (the feature is off). */
export function loadConnectConfig(mailConfigFile: string): ConnectConfig | null {
  const file = join(dirname(resolve(mailConfigFile)), CONNECT_CONFIG_FILE);
  if (!existsSync(file)) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    throw new ConfigError(`${CONNECT_CONFIG_FILE} を JSON として読み込めません。`);
  }
  const keyFile = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>).serviceAccountKeyFile : undefined;
  return validateConnectConfig(raw, keyFile === undefined ? null : readServiceAccountKey(keyFile));
}
