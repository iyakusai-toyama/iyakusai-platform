import { createHash, randomBytes } from 'node:crypto';
import { constants, copyFileSync, existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isMcpScope, type McpScope } from '../../shared/mcp.js';
import { writeFileDurable } from '../durable-file.js';

// The connections members made with AI assistants (2026-12-18): mcp-connections.json beside the account file. One
// record per connection: whose it is (and the account version it was made at), which assistant, which parts, and the
// digests of its access and refresh tokens. The tokens themselves are never kept: they are 32 random bytes, so a
// SHA-256 digest is enough to find a record and nothing to guess from.
//
// - An access token lasts `accessTokenMinutes`; the refresh token is replaced at every use (rotation). The token it
//   replaced still works for REFRESH_GRACE_MS (an answer that never arrived is asked again); after that, a replaced
//   token coming back ends the whole connection (it was copied).
// - A connection ends `connectionDays` after it was made, whatever its use: the member signs the assistant in again.
// - Written at each change, and for the last use at most every USE_RECORD_MS.

export const MCP_CONNECTIONS_FILE = 'mcp-connections.json';
export const REFRESH_GRACE_MS = 60_000;
const USE_RECORD_MS = 10 * 60_000;
/** Connections one member keeps: the oldest gives way to a new one. */
export const MAX_CONNECTIONS_PER_MEMBER = 10;
const CONNECTION_ID = /^mc_[a-f0-9]{16}$/;
const ACCESS_PREFIX = 'iymcp_at_';
const REFRESH_PREFIX = 'iymcp_rt_';
const TOKEN = /^iymcp_(?:at|rt)_[A-Za-z0-9_-]{43}$/;

export interface McpConnection {
  id: string;
  discordUserId: string;
  /** The account's version when the member approved: a new password, a reset or a retirement ends the connection. */
  accountVersion: number;
  /** The assistant's client ID (the URL of its metadata document) and the name that document gave. */
  clientId: string;
  clientName: string;
  scopes: McpScope[];
  createdAt: number;
  expiresAt: number;
  lastUsedAt: number | null;
  accessHash: string;
  accessExpiresAt: number;
  refreshHash: string;
  /** The refresh token replaced last, still accepted until `previousRefreshUntil`. */
  previousRefreshHash: string | null;
  previousRefreshUntil: number | null;
  /** Refresh tokens replaced before that (digests, newest last): one of them coming back ends the connection. */
  spentRefreshHashes: string[];
}

interface ConnectionsState {
  version: 1;
  connections: McpConnection[];
}

export interface IssuedTokens {
  connection: McpConnection;
  accessToken: string;
  refreshToken: string;
  /** Seconds until the access token ends. */
  expiresIn: number;
}

const digest = (token: string) => createHash('sha256').update(token, 'utf8').digest('hex');
const newToken = (prefix: string) => `${prefix}${randomBytes(32).toString('base64url')}`;
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const SPENT_MAX = 8;

function parseConnection(raw: unknown): McpConnection | null {
  if (!isObject(raw)) return null;
  const text = (k: string) => (typeof raw[k] === 'string' ? (raw[k] as string) : null);
  const num = (k: string) => (typeof raw[k] === 'number' && Number.isFinite(raw[k]) ? (raw[k] as number) : null);
  const id = text('id');
  const discordUserId = text('discordUserId');
  const clientId = text('clientId');
  const clientName = text('clientName');
  const accessHash = text('accessHash');
  const refreshHash = text('refreshHash');
  const accountVersion = num('accountVersion');
  const createdAt = num('createdAt');
  const expiresAt = num('expiresAt');
  const accessExpiresAt = num('accessExpiresAt');
  const scopes = Array.isArray(raw.scopes) ? raw.scopes.filter(isMcpScope) : null;
  if (!id || !CONNECTION_ID.test(id) || !discordUserId || !clientId || clientName === null || !accessHash || !refreshHash) return null;
  if (accountVersion === null || createdAt === null || expiresAt === null || accessExpiresAt === null || !scopes || scopes.length === 0) return null;
  return {
    id,
    discordUserId,
    accountVersion,
    clientId,
    clientName,
    scopes,
    createdAt,
    expiresAt,
    lastUsedAt: num('lastUsedAt'),
    accessHash,
    accessExpiresAt,
    refreshHash,
    previousRefreshHash: text('previousRefreshHash'),
    previousRefreshUntil: num('previousRefreshUntil'),
    spentRefreshHashes: Array.isArray(raw.spentRefreshHashes) ? raw.spentRefreshHashes.filter((h): h is string => typeof h === 'string').slice(-SPENT_MAX) : [],
  };
}

export class McpConnections {
  private connections: McpConnection[] = [];
  private readonly byAccess = new Map<string, McpConnection>();
  private readonly byRefresh = new Map<string, McpConnection>();
  /** Why the file could not be read (then nothing of it is used, and it is kept beside at the first write); else null. */
  readonly unreadable: string | null;
  private readonly now: () => number;

  constructor(
    private readonly file: string | null,
    private readonly o: { accessTokenMinutes: number; connectionDays: number; now?: () => number },
  ) {
    this.now = o.now ?? Date.now;
    let unreadable: string | null = null;
    if (file && existsSync(file)) {
      try {
        const raw: unknown = JSON.parse(readFileSync(file, 'utf8'));
        if (!isObject(raw) || raw.version !== 1 || !Array.isArray(raw.connections)) unreadable = '形が正しくありません。';
        else this.connections = raw.connections.map(parseConnection).filter((c): c is McpConnection => c !== null);
      } catch {
        unreadable = 'JSON として読めません。';
      }
      if (unreadable) console.error(`${MCP_CONNECTIONS_FILE} を読めないため、使いません（${unreadable}）。AI の接続は、つなぎ直すまで使えません。`);
    }
    this.unreadable = unreadable;
    this.index();
  }

  static besideAccounts(accountsFile: string, o: { accessTokenMinutes: number; connectionDays: number; now?: () => number }): McpConnections {
    return new McpConnections(join(dirname(accountsFile), MCP_CONNECTIONS_FILE), o);
  }

  static memory(o: { accessTokenMinutes: number; connectionDays: number; now?: () => number }): McpConnections {
    return new McpConnections(null, o);
  }

  private index(): void {
    this.byAccess.clear();
    this.byRefresh.clear();
    for (const c of this.connections) {
      this.byAccess.set(c.accessHash, c);
      this.byRefresh.set(c.refreshHash, c);
      if (c.previousRefreshHash) this.byRefresh.set(c.previousRefreshHash, c);
      for (const h of c.spentRefreshHashes) this.byRefresh.set(h, c);
    }
  }

  /** Writes the state (after dropping what ended) and rebuilds the lookups. A failed write throws: nothing is issued. */
  private commit(next: McpConnection[]): void {
    const now = this.now();
    const alive = next.filter((c) => c.expiresAt > now);
    if (this.file) {
      if (this.unreadable && existsSync(this.file)) {
        try {
          copyFileSync(this.file, `${this.file}.unreadable-${now}`, constants.COPYFILE_EXCL);
        } catch {
          // kept already
        }
      }
      const state: ConnectionsState = { version: 1, connections: alive };
      writeFileDurable(this.file, `${JSON.stringify(state, null, 2)}\n`);
    }
    this.connections = alive;
    this.index();
  }

  private tokensFor(c: McpConnection): IssuedTokens {
    const now = this.now();
    const accessToken = newToken(ACCESS_PREFIX);
    const refreshToken = newToken(REFRESH_PREFIX);
    c.accessHash = digest(accessToken);
    // Never past the connection's own end.
    c.accessExpiresAt = Math.min(now + this.o.accessTokenMinutes * 60_000, c.expiresAt);
    c.refreshHash = digest(refreshToken);
    return { connection: c, accessToken, refreshToken, expiresIn: Math.max(1, Math.floor((c.accessExpiresAt - now) / 1000)) };
  }

  /** A new connection of a member with an assistant, and its first tokens. */
  create(input: { discordUserId: string; accountVersion: number; clientId: string; clientName: string; scopes: McpScope[] }): IssuedTokens {
    const now = this.now();
    const connection: McpConnection = {
      id: `mc_${randomBytes(8).toString('hex')}`,
      ...input,
      scopes: [...input.scopes],
      createdAt: now,
      expiresAt: now + this.o.connectionDays * 86_400_000,
      lastUsedAt: null,
      accessHash: '',
      accessExpiresAt: 0,
      refreshHash: '',
      previousRefreshHash: null,
      previousRefreshUntil: null,
      spentRefreshHashes: [],
    };
    const issued = this.tokensFor(connection);
    // The member's oldest connections make room.
    const own = this.connections.filter((c) => c.discordUserId === input.discordUserId).sort((a, b) => a.createdAt - b.createdAt);
    const dropped = new Set(own.slice(0, Math.max(0, own.length - (MAX_CONNECTIONS_PER_MEMBER - 1))).map((c) => c.id));
    this.commit([...this.connections.filter((c) => !dropped.has(c.id)), connection]);
    return issued;
  }

  /** The connection of an access token that still works, or null. Never throws for a token of another shape. */
  byAccessToken(token: string): McpConnection | null {
    if (!TOKEN.test(token) || !token.startsWith(ACCESS_PREFIX)) return null;
    const c = this.byAccess.get(digest(token));
    const now = this.now();
    return c && c.accessExpiresAt > now && c.expiresAt > now ? { ...c } : null;
  }

  /**
   * New tokens for a refresh token (rotation). `invalid`: unknown, ended, or of another assistant. `reused`: a token
   * replaced earlier came back after its grace; the connection is ended.
   */
  refresh(refreshToken: string, clientId: string): IssuedTokens | 'invalid' | 'reused' {
    if (!TOKEN.test(refreshToken) || !refreshToken.startsWith(REFRESH_PREFIX)) return 'invalid';
    const hash = digest(refreshToken);
    const found = this.byRefresh.get(hash);
    const now = this.now();
    if (!found || found.expiresAt <= now || found.clientId !== clientId) return 'invalid';
    const current = found.refreshHash === hash;
    const inGrace = found.previousRefreshHash === hash && (found.previousRefreshUntil ?? 0) > now;
    if (!current && !inGrace) {
      this.commit(this.connections.filter((c) => c.id !== found.id));
      return 'reused';
    }
    const next: McpConnection = { ...found, spentRefreshHashes: [...found.spentRefreshHashes] };
    if (current) {
      if (found.previousRefreshHash) next.spentRefreshHashes = [...next.spentRefreshHashes, found.previousRefreshHash].slice(-SPENT_MAX);
      next.previousRefreshHash = found.refreshHash;
      next.previousRefreshUntil = now + REFRESH_GRACE_MS;
    } else {
      // The replaced token within its grace: the answer of its first use never arrived. The token that answer carried is
      // spent unseen, and the grace is not started again.
      next.spentRefreshHashes = [...next.spentRefreshHashes, found.refreshHash].slice(-SPENT_MAX);
    }
    const issued = this.tokensFor(next);
    this.commit(this.connections.map((c) => (c.id === next.id ? next : c)));
    return issued;
  }

  /** Notes a use; written at most every USE_RECORD_MS. A failed write is left: the request goes on. */
  touch(id: string): void {
    const c = this.connections.find((x) => x.id === id);
    const now = this.now();
    if (!c || (c.lastUsedAt !== null && now - c.lastUsedAt < USE_RECORD_MS)) return;
    try {
      this.commit(this.connections.map((x) => (x.id === id ? { ...x, lastUsedAt: now } : x)));
    } catch {
      // the record stays behind
    }
  }

  /** Ends a connection. True when there was one. */
  revoke(id: string): boolean {
    if (!this.connections.some((c) => c.id === id)) return false;
    this.commit(this.connections.filter((c) => c.id !== id));
    return true;
  }

  /** Ends the connection a token belongs to (RFC 7009), when it is this assistant's. Unknown tokens are no error. */
  revokeByToken(token: string, clientId: string): McpConnection | null {
    if (!TOKEN.test(token)) return null;
    const hash = digest(token);
    const found = this.byAccess.get(hash) ?? this.byRefresh.get(hash);
    if (!found || found.clientId !== clientId) return null;
    this.commit(this.connections.filter((c) => c.id !== found.id));
    return found;
  }

  /** Ends every connection of an account (the grant no longer stands). */
  revokeAllOf(discordUserId: string): number {
    const before = this.connections.length;
    if (!this.connections.some((c) => c.discordUserId === discordUserId)) return 0;
    this.commit(this.connections.filter((c) => c.discordUserId !== discordUserId));
    return before - this.connections.length;
  }

  /** Connections that have not ended, newest first; copies. */
  list(discordUserId?: string): McpConnection[] {
    const now = this.now();
    return this.connections
      .filter((c) => c.expiresAt > now && (discordUserId === undefined || c.discordUserId === discordUserId))
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((c) => ({ ...c }));
  }

  get(id: string): McpConnection | null {
    const c = CONNECTION_ID.test(id) ? this.connections.find((x) => x.id === id && x.expiresAt > this.now()) : undefined;
    return c ? { ...c } : null;
  }
}
