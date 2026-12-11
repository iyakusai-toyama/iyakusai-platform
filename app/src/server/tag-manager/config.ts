import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { ConfigError } from '../auth.js';
import { listedKeys } from '../config-names.js';

// Google Tag Manager (2026-12-11, ../../../docs/tag-manager.md): an operator file `tag-manager.json` next to the mailbox
// configuration (SMM_MAIL_CONFIG), like push.json. Present and valid, the app's pages load the container and the
// Content-Security-Policy lets in what Google Analytics 4 needs; absent, nothing about it exists (the pages ask for
// /tag-manager.js, which then does nothing).
//
//   { "version": 1, "containerId": "GTM-XXXXXXX" }

export const TAG_MANAGER_CONFIG_FILE = 'tag-manager.json';

const KNOWN = new Set(['version', 'containerId']);
/** A web container's ID as Google shows it: GTM- and capital letters or digits (7 or 8 of them in practice). */
export const CONTAINER_ID = /^GTM-[A-Z0-9]{4,20}$/;

export interface TagManagerConfig {
  containerId: string;
}

export function validateTagManagerConfig(raw: unknown): TagManagerConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ConfigError(`${TAG_MANAGER_CONFIG_FILE} はオブジェクトにしてください。`);
  const o = raw as Record<string, unknown>;
  const unknown = Object.keys(o).filter((k) => !KNOWN.has(k));
  if (unknown.length > 0) throw new ConfigError(`${TAG_MANAGER_CONFIG_FILE} に知らない項目があります: ${listedKeys(unknown)}`);
  if (o.version !== 1) throw new ConfigError(`${TAG_MANAGER_CONFIG_FILE} の version は 1 にしてください。`);
  if (typeof o.containerId !== 'string' || !CONTAINER_ID.test(o.containerId)) {
    throw new ConfigError(`${TAG_MANAGER_CONFIG_FILE} の containerId は、タグ マネージャーのコンテナ ID（GTM- で始まる大文字の英数字。例 GTM-XXXXXXX）にしてください。Google アナリティクスの測定 ID（G-）は、コンテナの中のタグで設定します。`);
  }
  return { containerId: o.containerId };
}

/** tag-manager.json next to the mailbox configuration, or null when there is none (the container is not loaded). */
export function loadTagManagerConfig(mailConfigFile: string): TagManagerConfig | null {
  const file = join(dirname(resolve(mailConfigFile)), TAG_MANAGER_CONFIG_FILE);
  if (!existsSync(file)) return null;
  let raw: unknown;
  try {
    const text = readFileSync(file, 'utf8');
    raw = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  } catch {
    throw new ConfigError(`${TAG_MANAGER_CONFIG_FILE} を JSON として読み込めません。`);
  }
  return validateTagManagerConfig(raw);
}
