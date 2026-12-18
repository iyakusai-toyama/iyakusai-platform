import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { MCP_SCOPES, isMcpScope, type McpScope } from '../../shared/mcp.js';
import { ConfigError } from '../auth.js';
import { listedKeys } from '../config-names.js';

// Connections from AI assistants (MCP, 2026-12-18, ../../../docs/mcp.md): an operator file `mcp.json` next to the
// mailbox configuration (SMM_MAIL_CONFIG), like push.json. Present and valid, the app answers at /mcp and signs
// assistants in; absent, none of it exists (every route answers 404).
//
//   { "version": 1, "clientHosts": ["claude.ai"] }
//
// - clientHosts: the hosts whose client metadata documents are accepted as an assistant's identity (the `client_id` of
//   an MCP client is the https URL of such a document). Nothing is fetched from any other host.
// - members (optional): Discord user IDs; when not empty, only these members can connect (a trial before everyone).
// - scopes (optional): the parts offered; all of them when left out.
// - connectionDays (optional, 1-365, default 90): how long a connection lasts before the member signs it in again.
// - accessTokenMinutes (optional, 5-1440, default 60): how long one access token lasts before it is renewed.

export const MCP_CONFIG_FILE = 'mcp.json';

const KNOWN = new Set(['version', 'clientHosts', 'members', 'scopes', 'connectionDays', 'accessTokenMinutes']);
const HOST = /^(?=.{1,253}$)(?!-)[a-z0-9-]{1,63}(?<!-)(\.(?!-)[a-z0-9-]{1,63}(?<!-))+$/;
const DISCORD_ID = /^\d{5,25}$/;

export interface McpConfig {
  clientHosts: string[];
  /** Empty: every committee member (with a second factor). */
  members: string[];
  scopes: McpScope[];
  connectionDays: number;
  accessTokenMinutes: number;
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
  const clientHosts = strings('clientHosts', o.clientHosts, 20);
  if (clientHosts.length === 0 || clientHosts.some((h) => !HOST.test(h))) {
    throw new ConfigError(`${name} の clientHosts には、AI の接続元として認めるホスト名（小文字。例 claude.ai）を 1 つ以上入れてください。URL やワイルドカードは使えません。`);
  }
  const members = o.members === undefined ? [] : strings('members', o.members, 500);
  if (members.some((m) => !DISCORD_ID.test(m))) throw new ConfigError(`${name} の members は Discord のユーザー ID（数字）の配列にしてください。`);
  const scopes = o.scopes === undefined ? [...MCP_SCOPES] : strings('scopes', o.scopes, MCP_SCOPES.length);
  if (scopes.length === 0 || scopes.some((s) => !isMcpScope(s))) throw new ConfigError(`${name} の scopes は次から 1 つ以上にしてください: ${MCP_SCOPES.join('・')}`);
  const whole = (key: string, value: unknown, min: number, max: number, fallback: number): number => {
    if (value === undefined) return fallback;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) throw new ConfigError(`${name} の ${key} は ${min}〜${max} の整数にしてください。`);
    return value;
  };
  return {
    clientHosts: [...new Set(clientHosts)],
    members: [...new Set(members)],
    // In the screens' order, whatever the file's.
    scopes: MCP_SCOPES.filter((s) => scopes.includes(s)),
    connectionDays: whole('connectionDays', o.connectionDays, 1, 365, 90),
    accessTokenMinutes: whole('accessTokenMinutes', o.accessTokenMinutes, 5, 1440, 60),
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
