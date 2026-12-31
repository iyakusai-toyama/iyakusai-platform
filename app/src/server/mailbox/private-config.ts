import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { ConfigError } from '../auth.js';
import { listedKeys } from '../config-names.js';
import type { SmtpSettings } from './smtp.js';

// 個人情報送信モード (2026-12-31, ../../../docs/mail-private.md): an operator file `mail-private.json` next to the mailbox
// configuration (SMM_MAIL_CONFIG), like push.json. It names the mail server such mail goes through instead of `send`'s:
// one that keeps no copy in the account's sent mail (Google Workspace's SMTP relay). Absent, the mode is not offered.
//
//   { "version": 1, "smtpHost": "smtp-relay.gmail.com", "smtpPort": 587 }
//
// The account and its app password are `send`'s. A file of its own, not a key of `send`: a version of the app from before
// refuses an unknown key there and would not start, while it never looks at this file.

export const MAIL_PRIVATE_CONFIG_FILE = 'mail-private.json';

const KNOWN = new Set(['version', 'smtpHost', 'smtpPort']);
const HOST = /^(?=.{4,190}$)[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/;
/** Gmail's own submission servers put every mail into the account's sent mail: the copy this mode exists to avoid. */
const KEEPS_A_COPY = new Set(['smtp.gmail.com', 'smtp.googlemail.com']);

/** Where the mail goes; the account and its password are the ones of `send`. */
export type MailPrivateConfig = Pick<SmtpSettings, 'host' | 'port' | 'security'>;

export function validateMailPrivateConfig(raw: unknown): MailPrivateConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ConfigError(`${MAIL_PRIVATE_CONFIG_FILE} はオブジェクトにしてください。`);
  const o = raw as Record<string, unknown>;
  const unknown = Object.keys(o).filter((k) => !KNOWN.has(k));
  if (unknown.length > 0) throw new ConfigError(`${MAIL_PRIVATE_CONFIG_FILE} に知らない項目があります: ${listedKeys(unknown)}`);
  if (o.version !== 1) throw new ConfigError(`${MAIL_PRIVATE_CONFIG_FILE} の version は 1 にしてください。`);
  if (typeof o.smtpHost !== 'string' || !HOST.test(o.smtpHost)) throw new ConfigError(`${MAIL_PRIVATE_CONFIG_FILE} の smtpHost は、送信に使うメールサーバーの小文字のホスト名にしてください。`);
  if (KEEPS_A_COPY.has(o.smtpHost)) {
    throw new ConfigError(`${MAIL_PRIVATE_CONFIG_FILE} の smtpHost には、Gmail の通常の送信サーバーは使えません（送信済みに本文と添付が残ります）。Google Workspace の SMTP リレーなど、写しを残さないサーバーにしてください。`);
  }
  const port = o.smtpPort ?? 465;
  if (port !== 465 && port !== 587) throw new ConfigError(`${MAIL_PRIVATE_CONFIG_FILE} の smtpPort は 465（TLS）か 587（STARTTLS）にしてください。`);
  return { host: o.smtpHost, port, security: port === 465 ? 'tls' : 'starttls' };
}

/** mail-private.json next to the mailbox configuration, or null when there is none (the mode is off). */
export function loadMailPrivateConfig(mailConfigFile: string): MailPrivateConfig | null {
  const file = join(dirname(resolve(mailConfigFile)), MAIL_PRIVATE_CONFIG_FILE);
  if (!existsSync(file)) return null;
  let raw: unknown;
  try {
    const text = readFileSync(file, 'utf8');
    raw = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  } catch {
    throw new ConfigError(`${MAIL_PRIVATE_CONFIG_FILE} を JSON として読み込めません。`);
  }
  return validateMailPrivateConfig(raw);
}
