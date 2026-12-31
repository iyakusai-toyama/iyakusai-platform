import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DEFAULT_MCP_SCOPES, MCP_SCOPES, isMcpScope, type McpScope } from '../../shared/mcp.js';
import { ConfigError } from '../auth.js';
import { listedKeys } from '../config-names.js';

// Connections from AI assistants (MCP, 2026-12-18, ../../../docs/mcp.md): an operator file `mcp.json` next to the
// mailbox configuration (SMM_MAIL_CONFIG), like push.json. Present and valid, the app answers at /mcp and signs
// assistants in; absent, none of it exists (every route answers 404).
//
//   { "version": 1, "clients": ["https://claude.ai/oauth/"] }
//
// - clients: the assistants accepted, by the https URL of their client metadata document (an MCP client's `client_id`):
//   the whole URL, or, ending in "/", every document under that path. Never a whole host: a page anyone could put on
//   the host must not pass for an assistant. Nothing is fetched from any other address.
// - members (optional): Discord user IDs; when not empty, only these members can connect (a trial before everyone).
// - scopes (optional): the parts offered. Left out: mail and tasks. 会計 (books:read, and books:write to book in it) and
//   mail on its way out (mail:outgoing to read it, mail:revise to change the text of what waits for an approval) and
//   事務 (office:read), 物品と当日 (items:read), 連絡先と団体 (contacts:read), 公式LINE (line:read), 会計の帳簿
//   (books:records) and 組織と設定 (admin:read), and the writing ones メールの整理 (mail:triage),
//   予定・決定事項 (office:write), 連絡先と団体 (contacts:write), 公式LINE の整理 (line:write),
//   議事録・証憑・物品の直し (minutes:write, books:filebox, items:write) and 確認待ち (confirm:prepare) are offered only when written here.
// - connectionDays (optional, 1-365, default 90): how long a connection lasts before the member signs it in again.
// - accessTokenMinutes (optional, 5-1440, default 60): how long one access token lasts before it is renewed.
// - registration (optional): the registration endpoint (RFC 7591) for assistants that do not name themselves with a
//   metadata document (Gemini), narrowed to ways back under `redirectPrefixes` (https paths ending in "/", as strict as
//   `clients`). `keepRefreshToken`: the connections of clients registered with a secret keep their refresh token at
//   each renewal (Google asks for it; a client registered without one has its token replaced like any other).
//   `maxClients` (1-500, default 50): registrations kept (when full, the oldest never used make room). Absent: no
//   registration endpoint, and the connections of clients registered before are of no use.

export const MCP_CONFIG_FILE = 'mcp.json';

const KNOWN = new Set(['version', 'clients', 'members', 'scopes', 'connectionDays', 'accessTokenMinutes', 'registration']);
const REGISTRATION_KNOWN = new Set(['redirectPrefixes', 'keepRefreshToken', 'maxClients']);
const DISCORD_ID = /^\d{5,25}$/;

export interface McpRegistrationConfig {
  /** Ways back a registration may name: each must start with one of these (https paths ending in "/"). */
  redirectPrefixes: string[];
  /** The connections of clients registered with a secret keep their refresh token at each renewal (not replaced). */
  keepRefreshToken: boolean;
  /** Registrations kept at most. */
  maxClients: number;
}

export interface McpConfig {
  /** Client IDs accepted: whole URLs, and path prefixes (ending in "/"). */
  clients: string[];
  /** Empty: every committee member (with a second factor). */
  members: string[];
  scopes: McpScope[];
  connectionDays: number;
  accessTokenMinutes: number;
  /** The registration endpoint; absent: there is none. */
  registration?: McpRegistrationConfig;
}

/** An entry of `clients`: an https URL as written (lower-case host, no port, query or fragment) with a path below the root. */
export function isClientEntry(entry: string): boolean {
  // No query or fragment, not even an empty one (the parser gives an empty search and keeps the "?" in href).
  if (entry.includes('?') || entry.includes('#')) return false;
  let url: URL;
  try {
    url = new URL(entry);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash || url.href !== entry || !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(url.hostname)) return false;
  const segments = url.pathname.split('/').filter(Boolean);
  return segments.length > 0 && !segments.some((s) => s === '.' || s === '..') && entry.length <= 512;
}

/**
 * An entry of `registration.redirectPrefixes`: an entry of `clients` that is a path (ends in "/"), with no escapes and
 * no empty segment either (a way back is compared as a string: it must read as the path it is).
 */
export function isRedirectPrefix(entry: string): boolean {
  if (!isClientEntry(entry) || !entry.endsWith('/') || entry.includes('%') || entry.includes('\\')) return false;
  const path = new URL(entry).pathname;
  return !path.slice(1, -1).split('/').some((s) => s === '');
}

export function validateMcpConfig(raw: unknown): McpConfig {
  const name = MCP_CONFIG_FILE;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ConfigError(`${name} はオブジェクトにしてください。`);
  const o = raw as Record<string, unknown>;
  const unknown = Object.keys(o).filter((k) => !KNOWN.has(k));
  if (unknown.length > 0) throw new ConfigError(`${name} に知らない項目があります: ${listedKeys(unknown)}`);
  if (o.version !== 1) throw new ConfigError(`${name} の version は 1 にしてください。`);
  const strings = (key: string, value: unknown, max: number): string[] => {
    if (!Array.isArray(value) || value.length > max || value.some((v) => typeof v !== 'string')) throw new ConfigError(`${name} の ${key} は文字列の配列（${max} 件まで）にしてください。`);
    return value as string[];
  };
  const clients = strings('clients', o.clients, 20);
  if (clients.length === 0 || clients.some((c) => !isClientEntry(c))) {
    throw new ConfigError(`${name} の clients には、認める AI の身元の文書の URL（https。例 https://claude.ai/oauth/claude-code-client-metadata）か、その置き場のパス（/ で終わる。例 https://claude.ai/oauth/）を 1 つ以上入れてください。ホスト全体（https://claude.ai/）や、ポート・?・# の付いた URL は使えません。`);
  }
  const members = o.members === undefined ? [] : strings('members', o.members, 500);
  if (members.some((m) => !DISCORD_ID.test(m))) throw new ConfigError(`${name} の members は Discord のユーザー ID（数字）の配列にしてください。`);
  const scopes = o.scopes === undefined ? [...DEFAULT_MCP_SCOPES] : strings('scopes', o.scopes, MCP_SCOPES.length);
  if (scopes.length === 0 || scopes.some((s) => !isMcpScope(s))) throw new ConfigError(`${name} の scopes は次から 1 つ以上にしてください: ${MCP_SCOPES.join('・')}`);
  const whole = (key: string, value: unknown, min: number, max: number, fallback: number): number => {
    if (value === undefined) return fallback;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) throw new ConfigError(`${name} の ${key} は ${min}〜${max} の整数にしてください。`);
    return value;
  };
  let registration: McpRegistrationConfig | undefined;
  if (o.registration !== undefined) {
    const r = o.registration;
    if (!r || typeof r !== 'object' || Array.isArray(r)) throw new ConfigError(`${name} の registration はオブジェクトにしてください。`);
    const rr = r as Record<string, unknown>;
    const unknownKeys = Object.keys(rr).filter((k) => !REGISTRATION_KNOWN.has(k));
    if (unknownKeys.length > 0) throw new ConfigError(`${name} の registration に知らない項目があります: ${listedKeys(unknownKeys)}`);
    const prefixes = strings('registration.redirectPrefixes', rr.redirectPrefixes, 20);
    if (prefixes.length === 0 || prefixes.some((p) => !isRedirectPrefix(p))) {
      throw new ConfigError(`${name} の registration.redirectPrefixes には、登録で認める戻り先の置き場（https のパスで / で終わる。例 https://oauth-redirect.googleusercontent.com/r/）を 1 つ以上入れてください。ホスト全体や、ポート・%・?・#・空の区切りの付いたものは使えません。`);
    }
    if (rr.keepRefreshToken !== undefined && typeof rr.keepRefreshToken !== 'boolean') throw new ConfigError(`${name} の registration.keepRefreshToken は true か false にしてください。`);
    registration = { redirectPrefixes: [...new Set(prefixes)], keepRefreshToken: rr.keepRefreshToken === true, maxClients: whole('registration.maxClients', rr.maxClients, 1, 500, 50) };
  }
  return {
    clients: [...new Set(clients)],
    members: [...new Set(members)],
    // In the screens' order, whatever the file's.
    scopes: MCP_SCOPES.filter((s) => scopes.includes(s)),
    connectionDays: whole('connectionDays', o.connectionDays, 1, 365, 90),
    accessTokenMinutes: whole('accessTokenMinutes', o.accessTokenMinutes, 5, 1440, 60),
    ...(registration ? { registration } : {}),
  };
}

/** mcp.json next to the mailbox configuration, or null when there is none (nothing of MCP exists). */
export function loadMcpConfig(mailConfigFile: string): McpConfig | null {
  const file = join(dirname(resolve(mailConfigFile)), MCP_CONFIG_FILE);
  if (!existsSync(file)) return null;
  let raw: unknown;
  try {
    const text = readFileSync(file, 'utf8');
    raw = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  } catch {
    throw new ConfigError(`${MCP_CONFIG_FILE} を JSON として読み込めません。`);
  }
  return validateMcpConfig(raw);
}
