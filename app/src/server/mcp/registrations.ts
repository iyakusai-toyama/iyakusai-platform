import { randomBytes } from 'node:crypto';
import { constants, copyFileSync, existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { writeFileDurable } from '../durable-file.js';
import { secretDigest } from './client-auth.js';
import { cleanClientName, type McpClient } from './client-metadata.js';
import type { McpRegistrationConfig } from './config.js';

// Assistants registered at the registration endpoint (RFC 7591, 2026-12-18, ../../../docs/mcp.md §3.2): Gemini's
// custom apps do not name themselves with a metadata document; they ask the server for a client ID first. This server
// gives one only for ways back under mcp.json's `registration.redirectPrefixes` (Google's redirect hosts): what a
// registration may do is go back there, so a stranger's registration leads nowhere but Google's pages.
//
// - The client ID is this server's (`mcpc_` and 24 hex digits). A client of a secret method gets a secret once, in the
//   answer; only its SHA-256 digest is kept (32 random bytes: nothing to guess from).
// - Kept in mcp-clients.json beside the connections (written whole and atomically, read back at a start). A file that
//   cannot be read is not used (the assistants register again) and is kept beside at the first write.
// - At most `maxClients`. When full, registrations not held (no connection, no code approved and not exchanged yet)
//   that were not used for UNUSED_MS (or, never used, for NEVER_USED_MS: registered and left) make room; when that
//   is not enough, the oldest registrations never used (no token was ever given to them) and not held are pushed out
//   (2026-12-18: one address registering once a minute filled the registry for good). A registration only on its way
//   to the consent page is not held: anyone can open such a request. Only when every registration is held or used
//   is a registration refused. The endpoint's limits (routes.ts) bound how fast registrations can push others out.
// - A registration whose ways back are no longer under the prefixes of mcp.json (narrowed later) is no client.
// - Its `grant_types` hold: without refresh_token, the token endpoint gives no refresh token and refuses a renewal.
//   Left out, they are authorization_code and refresh_token (2026-12-18). RFC 7591 reads an omission as
//   authorization_code alone, but Google asks servers to give refresh tokens to the assistants it registers and does not
//   say it names the grant types: an assistant that omits them would otherwise sign in again every hour.

export const MCP_CLIENTS_FILE = 'mcp-clients.json';
export const REGISTERED_ID = /^mcpc_[a-f0-9]{24}$/;
/** A registration not used for this long, with no connection, makes room for a new one when the registry is full. */
export const UNUSED_MS = 30 * 86_400_000;
/** A registration never used makes room after this already (registered and left: what fills the registry). */
export const NEVER_USED_MS = 86_400_000;
const USE_RECORD_MS = 3_600_000;
const REDIRECTS_MAX = 10;
const GRANT_TYPES = ['authorization_code', 'refresh_token'] as const;
const AUTH_METHODS = ['none', 'client_secret_basic', 'client_secret_post'] as const;
type AuthMethod = (typeof AUTH_METHODS)[number];

export interface RegisteredClient {
  clientId: string;
  /** The name it gave (cleaned); empty when none. */
  name: string;
  redirectUris: string[];
  grantTypes: string[];
  method: AuthMethod;
  /** The digest of its secret; null for `none`. */
  secretHash: string | null;
  createdAt: number;
  lastUsedAt: number | null;
}

/** A registration that made room for a new one: `unused` (30 days), `left` (never used, a day), `pushed_out` (never used, the oldest). */
export interface DroppedRegistration {
  clientId: string;
  why: 'unused' | 'left' | 'pushed_out';
  createdAt: number;
}

export type RegistrationAnswer = { status: 201 | 400 | 500; body: Record<string, unknown>; client?: RegisteredClient; dropped?: DroppedRegistration[] };

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** A way back a registration may name: https, as written, a plain path under one of the prefixes (no query or fragment). */
export function registrableRedirect(uri: unknown, prefixes: readonly string[]): uri is string {
  if (typeof uri !== 'string' || uri.length > 600 || /[%?#\\]/.test(uri)) return false;
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.href !== uri) return false;
  if (url.pathname.slice(1).split('/').some((s) => s === '' || s === '.' || s === '..')) return false;
  return prefixes.some((p) => uri.startsWith(p) && uri.length > p.length);
}

function parseRecord(raw: unknown): RegisteredClient | null {
  if (!isObject(raw)) return null;
  const { clientId, name, redirectUris, grantTypes, method, secretHash, createdAt, lastUsedAt } = raw;
  if (typeof clientId !== 'string' || !REGISTERED_ID.test(clientId) || typeof name !== 'string') return null;
  if (!Array.isArray(redirectUris) || redirectUris.length === 0 || redirectUris.some((u) => typeof u !== 'string')) return null;
  if (!Array.isArray(grantTypes) || grantTypes.some((g) => typeof g !== 'string')) return null;
  if (!(AUTH_METHODS as readonly unknown[]).includes(method)) return null;
  const secret = method === 'none' ? null : typeof secretHash === 'string' && /^[a-f0-9]{64}$/.test(secretHash) ? secretHash : undefined;
  if (secret === undefined || typeof createdAt !== 'number' || !Number.isFinite(createdAt)) return null;
  return {
    clientId,
    name: cleanClientName(name),
    redirectUris: redirectUris as string[],
    grantTypes: grantTypes as string[],
    method: method as AuthMethod,
    secretHash: secret,
    createdAt,
    lastUsedAt: typeof lastUsedAt === 'number' && Number.isFinite(lastUsedAt) ? lastUsedAt : null,
  };
}

export class ClientRegistry {
  private clients: RegisteredClient[] = [];
  /** Why the file could not be read (then nothing of it is used, and it is kept beside at the first write); else null. */
  readonly unreadable: string | null;
  private readonly now: () => number;

  constructor(
    private readonly file: string | null,
    private readonly o: { config: McpRegistrationConfig; now?: () => number },
  ) {
    this.now = o.now ?? Date.now;
    let unreadable: string | null = null;
    if (file && existsSync(file)) {
      try {
        const raw: unknown = JSON.parse(readFileSync(file, 'utf8'));
        if (!isObject(raw) || raw.version !== 1 || !Array.isArray(raw.clients)) unreadable = '形が正しくありません。';
        else this.clients = raw.clients.map(parseRecord).filter((c): c is RegisteredClient => c !== null);
      } catch {
        unreadable = 'JSON として読めません。';
      }
      if (unreadable) console.error(`${MCP_CLIENTS_FILE} を読めないため、使いません（${unreadable}）。登録した AI（Gemini など）は、登録し直すまで使えません。`);
    }
    this.unreadable = unreadable;
  }

  static besideAccounts(accountsFile: string, o: { config: McpRegistrationConfig; now?: () => number }): ClientRegistry {
    return new ClientRegistry(join(dirname(accountsFile), MCP_CLIENTS_FILE), o);
  }

  static memory(o: { config: McpRegistrationConfig; now?: () => number }): ClientRegistry {
    return new ClientRegistry(null, o);
  }

  /** Whether an ID is of this server's registrations (looked up here, never fetched). */
  owns(clientId: string): boolean {
    return REGISTERED_ID.test(clientId);
  }

  private commit(next: RegisteredClient[]): void {
    if (this.file) {
      if (this.unreadable && existsSync(this.file)) {
        try {
          copyFileSync(this.file, `${this.file}.unreadable-${this.now()}`, constants.COPYFILE_EXCL);
        } catch {
          // kept already
        }
      }
      writeFileDurable(this.file, `${JSON.stringify({ version: 1, clients: next }, null, 2)}\n`);
    }
    this.clients = next;
  }

  /** The client of a registration, or null: unknown, or none of its ways back is under the prefixes of mcp.json now. */
  get(clientId: string): McpClient | null {
    const r = REGISTERED_ID.test(clientId) ? this.clients.find((c) => c.clientId === clientId) : undefined;
    if (!r) return null;
    const redirectUris = r.redirectUris.filter((u) => registrableRedirect(u, this.o.config.redirectPrefixes));
    if (redirectUris.length === 0) return null;
    const host = new URL(redirectUris[0]!).hostname;
    return {
      clientId: r.clientId,
      host,
      name: r.name || host,
      redirectUris,
      auth: r.method === 'none' ? 'none' : 'client_secret',
      ...(r.secretHash ? { secretHash: r.secretHash } : {}),
      registered: true,
      // RFC 7591 §2: the grants it registered are the ones it may use.
      ...(r.grantTypes.includes('refresh_token') ? {} : { noRefreshToken: true }),
    };
  }

  /** Notes a use (written at most every USE_RECORD_MS). A failed write is left: the request goes on. */
  touch(clientId: string): void {
    const now = this.now();
    const r = this.clients.find((c) => c.clientId === clientId);
    if (!r || (r.lastUsedAt !== null && now - r.lastUsedAt < USE_RECORD_MS)) return;
    try {
      this.commit(this.clients.map((c) => (c.clientId === clientId ? { ...c, lastUsedAt: now } : c)));
    } catch {
      // the record stays behind
    }
  }

  /** The registrations, oldest first; copies. */
  list(): RegisteredClient[] {
    return this.clients.map((c) => ({ ...c, redirectUris: [...c.redirectUris], grantTypes: [...c.grantTypes] }));
  }

  /**
   * A registration (RFC 7591 §3.1): 201 with the client's information (and its secret, this once), or 400 with why.
   * `held` says whether a client has a connection or a code approved and not exchanged yet (such a registration never
   * makes room). `dropped`: the registrations that made room (for the log).
   */
  register(raw: unknown, held: (clientId: string) => boolean): RegistrationAnswer {
    const refuse = (error: 'invalid_redirect_uri' | 'invalid_client_metadata', description: string): RegistrationAnswer => ({ status: 400, body: { error, error_description: description } });
    if (!isObject(raw)) return refuse('invalid_client_metadata', 'Send the client metadata as a JSON object.');
    const uris = raw.redirect_uris;
    if (!Array.isArray(uris) || uris.length === 0 || uris.length > REDIRECTS_MAX) return refuse('invalid_redirect_uri', `redirect_uris must list 1 to ${REDIRECTS_MAX} addresses.`);
    if (!uris.every((u) => registrableRedirect(u, this.o.config.redirectPrefixes))) return refuse('invalid_redirect_uri', 'A redirect URI is not one this server accepts.');
    const listOf = (value: unknown, fallback: string[]): string[] | null => (value === undefined ? fallback : Array.isArray(value) && value.length > 0 && value.length <= 5 && value.every((v) => typeof v === 'string') ? [...new Set(value as string[])] : null);
    const grantTypes = listOf(raw.grant_types, ['authorization_code', 'refresh_token']);
    if (!grantTypes || !grantTypes.includes('authorization_code') || grantTypes.some((g) => !(GRANT_TYPES as readonly string[]).includes(g))) return refuse('invalid_client_metadata', 'grant_types may be authorization_code and refresh_token only.');
    const responseTypes = listOf(raw.response_types, ['code']);
    if (!responseTypes || responseTypes.some((r) => r !== 'code')) return refuse('invalid_client_metadata', 'response_types may be code only.');
    // RFC 7591 §2: left out, it is client_secret_basic.
    const method = raw.token_endpoint_auth_method ?? 'client_secret_basic';
    if (!(AUTH_METHODS as readonly unknown[]).includes(method)) return refuse('invalid_client_metadata', 'token_endpoint_auth_method may be none, client_secret_basic or client_secret_post.');
    if (raw.client_name !== undefined && typeof raw.client_name !== 'string') return refuse('invalid_client_metadata', 'client_name must be a string.');
    const now = this.now();
    let kept = this.clients;
    const dropped: DroppedRegistration[] = [];
    const max = this.o.config.maxClients;
    if (kept.length >= max) {
      // Room from the registrations not held, left unused long enough.
      const stays = (c: RegisteredClient) => held(c.clientId) || (c.lastUsedAt === null ? now - c.createdAt < NEVER_USED_MS : now - c.lastUsedAt < UNUSED_MS);
      for (const c of kept) if (!stays(c)) dropped.push({ clientId: c.clientId, why: c.lastUsedAt === null ? 'left' : 'unused', createdAt: c.createdAt });
      kept = kept.filter(stays);
    }
    if (kept.length >= max) {
      // Still full: the oldest never used and not held give way, as many as it takes (one, unless maxClients was lowered).
      const need = kept.length - max + 1;
      const out = kept
        .filter((c) => c.lastUsedAt === null && !held(c.clientId))
        .sort((a, b) => a.createdAt - b.createdAt)
        .slice(0, need);
      if (out.length < need) return refuse('invalid_client_metadata', 'This server holds no more registrations now. Ask the committee.');
      const gone = new Set(out.map((c) => c.clientId));
      for (const c of out) dropped.push({ clientId: c.clientId, why: 'pushed_out', createdAt: c.createdAt });
      kept = kept.filter((c) => !gone.has(c.clientId));
    }
    const secret = method === 'none' ? null : randomBytes(32).toString('base64url');
    const client: RegisteredClient = {
      clientId: `mcpc_${randomBytes(12).toString('hex')}`,
      name: cleanClientName(raw.client_name),
      redirectUris: [...new Set(uris as string[])],
      grantTypes,
      method: method as AuthMethod,
      secretHash: secret ? secretDigest(secret) : null,
      createdAt: now,
      lastUsedAt: null,
    };
    try {
      this.commit([...kept, client]);
    } catch {
      return { status: 500, body: { error: 'server_error', error_description: 'The registration could not be kept. Try again later.' } };
    }
    return {
      status: 201,
      client: { ...client },
      ...(dropped.length > 0 ? { dropped } : {}),
      body: {
        client_id: client.clientId,
        client_id_issued_at: Math.floor(now / 1000),
        ...(client.name ? { client_name: client.name } : {}),
        redirect_uris: client.redirectUris,
        grant_types: client.grantTypes,
        response_types: ['code'],
        token_endpoint_auth_method: client.method,
        ...(secret ? { client_secret: secret, client_secret_expires_at: 0 } : {}),
      },
    };
  }
}
