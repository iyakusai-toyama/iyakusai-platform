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
// - An access token lasts `accessTokenMinutes`; a refresh token is replaced at every use (rotation), and the access
//   tokens given before stay good until their own end. A replaced refresh token still works for REFRESH_GRACE_MS, and
//   what it gives then stands beside what its first use gave: an answer that never arrived is asked again, and two
//   programs of one assistant sharing the stored tokens (two windows of a command-line client) may both renew. It is
//   answered so once: a second time within the grace, or any time after it, a replaced token coming back ends the
//   whole connection (it was copied). A token pushed out by the cap of tokens in use counts as replaced too.
// - A connection ends `connectionDays` after it was made, whatever its use: the member signs the assistant in again.
// - A connection of a client registered with a secret (Gemini) may keep its refresh token (`keepRefresh`, mcp.json's
//   registration.keepRefreshToken, as Google asks): a renewal gives a new access token and the same refresh token.
//   Then a copied refresh token is not found out by its return (the secret is still asked at each renewal); the end
//   after `connectionDays`, the revocations, the check of the member at every request and the parts offered still hold.
//   Off in mcp.json, it is replaced again (and a replaced token coming back is noted as `rotation_not_followed`). A
//   client registered without a secret (`none`) has its refresh token replaced like any other (2026-12-18).
// - Written at each change, and for the last use at most every USE_RECORD_MS.

export const MCP_CONNECTIONS_FILE = 'mcp-connections.json';
export const REFRESH_GRACE_MS = 60_000;
const USE_RECORD_MS = 10 * 60_000;
/**
 * Connections one member keeps: the oldest gives way to a new one. Every tool on every PC is one connection, so the
 * number is far above what a member has; it only keeps a tool that signs up again and again from filling the file.
 */
export const MAX_CONNECTIONS_PER_MEMBER = 100;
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
  /** A registered client's host (of its way back); absent for a client of a metadata document (the host of its ID). */
  clientHost?: string;
  /**
   * A registered client's way back this connection was made with, whole (shown in the settings: the only thing of a
   * registered client this server checked). Absent for a client of a metadata document, and for connections made
   * before 2026-12-18's review.
   */
  redirectUri?: string;
  /** Registered and given so: the refresh token is not replaced at a renewal (while mcp.json still says so). */
  keepRefresh?: boolean;
  scopes: McpScope[];
  createdAt: number;
  expiresAt: number;
  lastUsedAt: number | null;
  /** Access tokens that have not ended (digests), oldest first. */
  access: { hash: string; expiresAt: number }[];
  /** Refresh tokens in use (digests), oldest first: more than one after a renewal within the grace. */
  refresh: string[];
  /** Refresh tokens replaced, still accepted once until `until` (`again`: that once was used). */
  replaced: { hash: string; until: number; again?: boolean }[];
  /** Refresh tokens replaced before that (digests, newest last): one of them coming back ends the connection. */
  spent: string[];
}

interface ConnectionsState {
  version: 1;
  connections: McpConnection[];
}

export interface IssuedTokens {
  connection: McpConnection;
  /** Connections of the same member that made room for a new one (create only). */
  dropped?: McpConnection[];
  accessToken: string;
  refreshToken: string;
  /** Seconds until the access token ends. */
  expiresIn: number;
}

const digest = (token: string) => createHash('sha256').update(token, 'utf8').digest('hex');
const newToken = (prefix: string) => `${prefix}${randomBytes(32).toString('base64url')}`;
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const SPENT_MAX = 16;
/** Tokens of one connection in use at a time. The oldest access tokens just end; the oldest refresh tokens are spent. */
const LIVE_ACCESS_MAX = 8;
const LIVE_REFRESH_MAX = 4;

function parseConnection(raw: unknown): McpConnection | null {
  if (!isObject(raw)) return null;
  const text = (k: string) => (typeof raw[k] === 'string' ? (raw[k] as string) : null);
  const num = (k: string) => (typeof raw[k] === 'number' && Number.isFinite(raw[k]) ? (raw[k] as number) : null);
  const id = text('id');
  const discordUserId = text('discordUserId');
  const clientId = text('clientId');
  const clientName = text('clientName');
  const accountVersion = num('accountVersion');
  const createdAt = num('createdAt');
  const expiresAt = num('expiresAt');
  const scopes = Array.isArray(raw.scopes) ? raw.scopes.filter(isMcpScope) : null;
  const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((h): h is string => typeof h === 'string') : []);
  const timed = <K extends string>(v: unknown, key: K): ({ hash: string } & Record<K, number>)[] =>
    Array.isArray(v) ? v.filter((e): e is { hash: string } & Record<K, number> => isObject(e) && typeof e.hash === 'string' && typeof e[key] === 'number') : [];
  if (!id || !CONNECTION_ID.test(id) || !discordUserId || !clientId || clientName === null) return null;
  if (accountVersion === null || createdAt === null || expiresAt === null || !scopes || scopes.length === 0) return null;
  const clientHost = text('clientHost');
  const redirectUri = text('redirectUri');
  return {
    id,
    discordUserId,
    accountVersion,
    clientId,
    clientName,
    ...(clientHost ? { clientHost } : {}),
    ...(redirectUri ? { redirectUri } : {}),
    ...(raw.keepRefresh === true ? { keepRefresh: true } : {}),
    scopes,
    createdAt,
    expiresAt,
    lastUsedAt: num('lastUsedAt'),
    access: timed(raw.access, 'expiresAt').map((a) => ({ hash: a.hash, expiresAt: a.expiresAt })),
    refresh: strings(raw.refresh),
    replaced: timed(raw.replaced, 'until').map((r) => ({ hash: r.hash, until: r.until, ...((r as { again?: unknown }).again === true ? { again: true } : {}) })),
    spent: strings(raw.spent).slice(-SPENT_MAX),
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
      for (const a of c.access) this.byAccess.set(a.hash, c);
      for (const h of [...c.refresh, ...c.replaced.map((r) => r.hash), ...c.spent]) this.byRefresh.set(h, c);
    }
  }

  /** Writes the state (after dropping what ended) and rebuilds the lookups. A failed write throws: nothing is issued. */
  private commit(next: McpConnection[]): void {
    const now = this.now();
    const alive = next
      .filter((c) => c.expiresAt > now)
      .map((c) => {
        // What ended leaves; a replaced token past its grace is spent (its return ends the connection).
        const over = c.replaced.filter((r) => r.until <= now).map((r) => r.hash);
        // More refresh tokens in use than the cap: the oldest are spent, so their return ends the connection too.
        const pushedOut = c.refresh.slice(0, Math.max(0, c.refresh.length - LIVE_REFRESH_MAX));
        return { ...c, access: c.access.filter((a) => a.expiresAt > now).slice(-LIVE_ACCESS_MAX), refresh: c.refresh.slice(-LIVE_REFRESH_MAX), replaced: c.replaced.filter((r) => r.until > now), spent: [...c.spent, ...over, ...pushedOut].slice(-SPENT_MAX) };
      });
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

  /** A new access token of a connection, beside the ones it has. */
  private accessFor(c: McpConnection): { accessToken: string; expiresIn: number } {
    const now = this.now();
    const accessToken = newToken(ACCESS_PREFIX);
    // Never past the connection's own end.
    const expiresAt = Math.min(now + this.o.accessTokenMinutes * 60_000, c.expiresAt);
    c.access = [...c.access, { hash: digest(accessToken), expiresAt }];
    return { accessToken, expiresIn: Math.max(1, Math.floor((expiresAt - now) / 1000)) };
  }

  /** New tokens of a connection, beside the ones it has. */
  private tokensFor(c: McpConnection): IssuedTokens {
    const access = this.accessFor(c);
    const refreshToken = newToken(REFRESH_PREFIX);
    c.refresh = [...c.refresh, digest(refreshToken)];
    return { connection: c, ...access, refreshToken };
  }

  /** A new connection of a member with an assistant, and its first tokens. */
  create(input: { discordUserId: string; accountVersion: number; clientId: string; clientName: string; clientHost?: string; redirectUri?: string; keepRefresh?: boolean; scopes: McpScope[] }): IssuedTokens {
    const now = this.now();
    const { clientHost, redirectUri, keepRefresh, ...rest } = input;
    const connection: McpConnection = {
      id: `mc_${randomBytes(8).toString('hex')}`,
      ...rest,
      ...(clientHost ? { clientHost } : {}),
      ...(redirectUri ? { redirectUri } : {}),
      ...(keepRefresh ? { keepRefresh: true } : {}),
      scopes: [...input.scopes],
      createdAt: now,
      expiresAt: now + this.o.connectionDays * 86_400_000,
      lastUsedAt: null,
      access: [],
      refresh: [],
      replaced: [],
      spent: [],
    };
    const issued = this.tokensFor(connection);
    // The member's oldest connections make room.
    const own = this.connections.filter((c) => c.discordUserId === input.discordUserId).sort((a, b) => a.createdAt - b.createdAt);
    const gone = own.slice(0, Math.max(0, own.length - (MAX_CONNECTIONS_PER_MEMBER - 1)));
    const dropped = new Set(gone.map((c) => c.id));
    this.commit([...this.connections.filter((c) => !dropped.has(c.id)), connection]);
    return { ...issued, dropped: gone.map((c) => ({ ...c })) };
  }

  /** The connection of an access token that still works, or null. Never throws for a token of another shape. */
  byAccessToken(token: string): (McpConnection & { accessExpiresAt: number }) | null {
    if (!TOKEN.test(token) || !token.startsWith(ACCESS_PREFIX)) return null;
    const hash = digest(token);
    const c = this.byAccess.get(hash);
    const now = this.now();
    const entry = c?.access.find((a) => a.hash === hash);
    return c && entry && entry.expiresAt > now && c.expiresAt > now ? { ...c, accessExpiresAt: entry.expiresAt } : null;
  }

  /**
   * New tokens for a refresh token (rotation). `invalid`: unknown, ended, or of another assistant. `ended`: a token
   * replaced earlier came back after its grace; the connection (given back for the log) is ended. `why` is
   * `rotation_not_followed` for a connection made to keep its refresh token (`keepRefresh`) whose token was replaced
   * all the same (mcp.json no longer keeps it, or its client has no secret): most likely an assistant that never takes the new token, more than a
   * copy; else `token_reused`. `unusable`: the connection is of no use now (`usable` says no: none of its parts is
   * offered); nothing is replaced or ended.
   * `keep` (mcp.json's registration.keepRefreshToken, for a client of a secret): a connection made with `keepRefresh`
   * gets a new access token and keeps its refresh token (given back as it came); any other is replaced as above.
   */
  refresh(refreshToken: string, clientId: string, usable: (c: McpConnection) => boolean = () => true, keep = false): IssuedTokens | 'invalid' | 'unusable' | { ended: McpConnection; why: 'token_reused' | 'rotation_not_followed' } {
    if (!TOKEN.test(refreshToken) || !refreshToken.startsWith(REFRESH_PREFIX)) return 'invalid';
    const hash = digest(refreshToken);
    const found = this.byRefresh.get(hash);
    const now = this.now();
    if (!found || found.expiresAt <= now || found.clientId !== clientId) return 'invalid';
    const current = found.refresh.includes(hash);
    // Within its grace, and not answered there yet.
    const inGrace = found.replaced.some((r) => r.hash === hash && r.until > now && r.again !== true);
    if (!current && !inGrace) {
      this.commit(this.connections.filter((c) => c.id !== found.id));
      return { ended: { ...found }, why: found.keepRefresh === true ? 'rotation_not_followed' : 'token_reused' };
    }
    // After the check of a copied token (that one still ends the connection), before anything is replaced.
    if (!usable({ ...found })) return 'unusable';
    if (current && keep && found.keepRefresh === true) {
      // Kept: a new access token only; the refresh token stays the one in use.
      const kept: McpConnection = { ...found, access: [...found.access], refresh: [...found.refresh], replaced: [...found.replaced], spent: [...found.spent] };
      const access = this.accessFor(kept);
      this.commit(this.connections.map((c) => (c.id === kept.id ? kept : c)));
      return { connection: kept, ...access, refreshToken };
    }
    const next: McpConnection = { ...found, access: [...found.access], refresh: found.refresh.filter((h) => h !== hash), replaced: found.replaced.map((r) => (r.hash === hash ? { ...r, again: true } : r)), spent: [...found.spent] };
    // In use: replaced now, with a grace. Within its grace already: what its first use gave stays as it is, and this
    // was the one time it is answered again.
    if (current) next.replaced.push({ hash, until: now + REFRESH_GRACE_MS });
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

  /** Whether an assistant has a connection that has not ended (its registration then stays). */
  hasClient(clientId: string): boolean {
    const now = this.now();
    return this.connections.some((c) => c.clientId === clientId && c.expiresAt > now);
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
