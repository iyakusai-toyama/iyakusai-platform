import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { ConfigError } from '../auth.js';
import { listedKeys } from '../config-names.js';
import { readServiceAccountKey, type ServiceAccountKey } from '../google/service-account.js';

// ログ › Webサイトの閲覧数 (2026-12-25, ../../../docs/site-stats.md): an operator file `site-stats.json` next to the mailbox
// configuration (SMM_MAIL_CONFIG), like availability.json. Absent, the feature is off (ログ does not offer it).
//
//   { "version": 1, "serviceAccountKeyFile": "<a JSON key>", "propertyId": "123456789", "siteHost": "www.example.jp" }
//
// The key is a Google Cloud service account's JSON key (the Google Analytics Data API enabled in its project); the
// account is a viewer (閲覧者) of that one GA4 property. It may be the same account as the calendars' free/busy.
// siteHost: the website's host name — only the pages under it are counted, and the screen's links go there.

export const SITE_STATS_CONFIG_FILE = 'site-stats.json';
const KNOWN = new Set(['version', 'serviceAccountKeyFile', 'propertyId', 'siteHost']);
const PROPERTY_ID = /^[1-9][0-9]{5,14}$/;
const SITE_HOST = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9]$/;

export interface SiteStatsConfig {
  key: ServiceAccountKey;
  propertyId: string;
  siteHost: string;
}

/** Validates the document; the key is passed by the caller (tests give a generated one). */
export function validateSiteStatsConfig(raw: unknown, key: ServiceAccountKey): SiteStatsConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ConfigError(`${SITE_STATS_CONFIG_FILE} はオブジェクトで指定してください。`);
  const o = raw as Record<string, unknown>;
  const unknown = Object.keys(o).filter((k) => !KNOWN.has(k));
  if (unknown.length > 0) throw new ConfigError(`${SITE_STATS_CONFIG_FILE} に知らない項目があります: ${listedKeys(unknown)}`);
  if (o.version !== 1) throw new ConfigError(`${SITE_STATS_CONFIG_FILE} の version は 1 にしてください。`);
  if (typeof o.propertyId !== 'string' || !PROPERTY_ID.test(o.propertyId)) {
    throw new ConfigError('propertyId は、Google アナリティクスの「管理」→「プロパティの詳細」に出るプロパティ ID（数字だけ）を、" で囲んで指定してください。測定 ID（G-）やコンテナ ID（GTM-）ではありません。');
  }
  if (typeof o.siteHost !== 'string' || !SITE_HOST.test(o.siteHost)) throw new ConfigError('siteHost は、Webサイトのホスト名だけを小文字で指定してください（https:// や / は付けません）。');
  return { key, propertyId: o.propertyId, siteHost: o.siteHost };
}

/** site-stats.json next to the mailbox configuration, or null when there is none (the feature is off). */
export function loadSiteStatsConfig(mailConfigFile: string): SiteStatsConfig | null {
  const file = join(dirname(resolve(mailConfigFile)), SITE_STATS_CONFIG_FILE);
  if (!existsSync(file)) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    throw new ConfigError(`${SITE_STATS_CONFIG_FILE} を JSON として読み込めません。`);
  }
  const keyFile = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>).serviceAccountKeyFile : undefined;
  return validateSiteStatsConfig(raw, readServiceAccountKey(keyFile));
}
