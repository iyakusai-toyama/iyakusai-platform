import https from 'node:https';
import { isIP } from 'node:net';
import { isPublicAddress, publicLookup } from '../mailbox/images.js';
import { JwksCache, isJwsAlg, parseJwks, type JwsAlg, type PublicJwk } from './client-auth.js';
import type { ClientRegistry } from './registrations.js';

// Who an assistant is (2026-12-18): an MCP client names itself with the https URL of its Client ID Metadata Document
// (draft-ietf-oauth-client-id-metadata-document, MCP authorization 2025-11-25 and later). The app reads that document
// to learn the client's name and where its sign-ins may go back to.
//
// - Only the client IDs mcp.json lists are read (`clients`: whole URLs, or every document under a path): nothing a
//   stranger names is ever fetched, and a document elsewhere on a listed host is no assistant.
// - The fetch is plain: https, public addresses only (the same lookup as the mail's remote images), no redirects, a
//   few seconds, 64 KB of JSON.
// - Public clients (`none`: the sign-in is protected by PKCE and the redirect URI), and clients that sign an assertion
//   with a key of their own (`private_key_jwt`, ChatGPT): their keys are in the document (`jwks`) or at a `jwks_uri` on
//   the document's own host, and one algorithm (`token_endpoint_auth_signing_alg`, RS256 when left out). No client of a
//   metadata document has a secret.
// - A document is kept an hour; while its host cannot be reached, the one read before is used for a day. One that
//   could not be read or accepted is not asked for again for a minute.
// - Clients registered at the registration endpoint (Gemini, registrations.ts) are found here too, by their `mcpc_` ID,
//   from the file of registrations: nothing is fetched for them.

const FRESH_MS = 3_600_000;
const STALE_MS = 86_400_000;
const FETCH_TIMEOUT_MS = 5_000;
const DOCUMENT_MAX_BYTES = 64 * 1024;
const CLIENT_ID_MAX = 512;
const MAX_CACHED = 50;
const FAILED_MS = 60_000;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

export interface McpClient {
  /** The URL of the metadata document (or, registered, the ID this server gave). */
  clientId: string;
  /** The host that publishes it (registered: the host of its way back, the only thing of it this server can check). */
  host: string;
  name: string;
  redirectUris: string[];
  /**
   * How it proves itself at the token endpoint: `none` (PKCE alone), `private_key_jwt` (an assertion signed with one of
   * `jwt`'s keys), `client_secret` (the secret the registration gave, in the Basic header or the form).
   */
  auth: 'none' | 'private_key_jwt' | 'client_secret';
  /** private_key_jwt: the one algorithm, and the keys (in the document, or at an address on its host). */
  jwt?: { alg: JwsAlg; jwksUri: string | null; jwks: PublicJwk[] | null };
  /** client_secret: the digest of the secret (client-auth.ts secretDigest). */
  secretHash?: string;
  /** Registered at the registration endpoint (not a metadata document). */
  registered?: boolean;
  /** Registered without the refresh_token grant: no refresh token is given, and a renewal is refused. */
  noRefreshToken?: true;
}

/** The name a client gives itself, fit to show: one line, without the characters that reorder or hide text, 80 at most. */
export function cleanClientName(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  // eslint-disable-next-line no-control-regex
  return raw.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, '').trim().slice(0, 80);
}

/** A jwks_uri a client document may give: https on the document's own host, as written, with no port, query or fragment. */
function jwksUriOf(value: unknown, documentUrl: URL): string | null {
  if (typeof value !== 'string' || value.length > 512 || value.includes('%') || value.includes('?') || value.includes('#')) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.href !== value || url.hostname !== documentUrl.hostname) return null;
  return url.pathname.slice(1).split('/').some((s) => s === '' || s === '.' || s === '..') ? null : value;
}

/** Reads a client metadata document: the parsed JSON, or null when it cannot be read. */
export type ClientDocumentFetch = (url: URL) => Promise<unknown>;

/** The client ID as a URL this server may read, or null: https, a path, nothing else, and one of the listed (a whole URL, or under a path ending in "/"). */
export function clientIdUrl(clientId: string, allowed: readonly string[]): URL | null {
  // No query or fragment, not even an empty one ("…/client.json?" parses with an empty search and the same href).
  if (clientId.length > CLIENT_ID_MAX || clientId.includes('?') || clientId.includes('#')) return null;
  let url: URL;
  try {
    url = new URL(clientId);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash || url.search) return null;
  // No escapes at all: what a host makes of "%2e%2e" or "%2f" is its own business, and a listed path must stay a path.
  if (url.pathname === '/' || clientId.includes('%') || url.pathname.slice(1).split('/').some((s) => s === '.' || s === '..' || s === '')) return null;
  // As written: a URL the parser had to change (case, escapes) is not the document's own name.
  if (url.href !== clientId) return null;
  return allowed.some((entry) => (entry.endsWith('/') ? clientId.startsWith(entry) && clientId.length > entry.length : clientId === entry)) ? url : null;
}

/** A redirect URI a public client may use: https anywhere, or http on this computer (RFC 8252). */
export function isUsableRedirect(uri: string): boolean {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return false;
  }
  if (url.hash || url.username || url.password) return false;
  if (url.protocol === 'https:') return true;
  return url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname);
}

export function isLoopbackRedirect(uri: string): boolean {
  try {
    const url = new URL(uri);
    return url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname);
  } catch {
    return false;
  }
}

/**
 * Whether the request's redirect URI is one of the client's: the same string, or for a loopback address the same but
 * for the port (RFC 8252 §7.3: a native client listens on a port of the moment; Claude Code does so on `localhost` too).
 */
export function redirectAllowed(client: Pick<McpClient, 'redirectUris'>, uri: string): boolean {
  if (!isUsableRedirect(uri)) return false;
  if (client.redirectUris.includes(uri)) return true;
  if (!isLoopbackRedirect(uri)) return false;
  const asked = new URL(uri);
  return client.redirectUris.some((registered) => {
    if (!isLoopbackRedirect(registered)) return false;
    const r = new URL(registered);
    return r.hostname === asked.hostname && r.pathname === asked.pathname && r.search === asked.search;
  });
}

/** The client a metadata document describes, or null when the document is not one this server accepts. */
export function parseClientDocument(url: URL, raw: unknown): McpClient | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const doc = raw as Record<string, unknown>;
  if (doc.client_id !== url.href) return null;
  const method = doc.token_endpoint_auth_method;
  if (method !== undefined && method !== 'none' && method !== 'private_key_jwt') return null;
  let jwt: McpClient['jwt'];
  if (method === 'private_key_jwt') {
    const alg = doc.token_endpoint_auth_signing_alg ?? 'RS256';
    if (!isJwsAlg(alg)) return null;
    // Its keys: in the document, or at an address on the document's own host (never one a document points elsewhere).
    const jwksUri = doc.jwks_uri === undefined ? null : jwksUriOf(doc.jwks_uri, url);
    if (doc.jwks_uri !== undefined && !jwksUri) return null;
    const jwks = doc.jwks === undefined ? null : parseJwks(doc.jwks);
    if (doc.jwks !== undefined && (!jwks || jwks.length === 0)) return null;
    // One or the other (RFC 7591 §2): never both.
    if (!jwksUri === !jwks) return null;
    jwt = { alg, jwksUri, jwks };
  }
  if (Array.isArray(doc.grant_types) && !doc.grant_types.includes('authorization_code')) return null;
  if (Array.isArray(doc.response_types) && !doc.response_types.includes('code')) return null;
  const uris = doc.redirect_uris;
  if (!Array.isArray(uris) || uris.length === 0 || uris.length > 20 || uris.some((u) => typeof u !== 'string' || u.length > 600 || !isUsableRedirect(u))) return null;
  // The name is the client's own claim: one line, shown beside the host that made it.
  // (and without the characters that reorder or hide text: a name must read as it is written)
  const name = cleanClientName(doc.client_name);
  return { clientId: url.href, host: url.hostname, name: name || url.hostname, redirectUris: uris as string[], auth: jwt ? 'private_key_jwt' : 'none', ...(jwt ? { jwt } : {}) };
}

/** GET a JSON document from a public https server: no cookies, no redirects, 5 seconds, 64 KB. */
export const fetchClientDocument: ClientDocumentFetch = (url) =>
  new Promise((resolve) => {
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (url.protocol !== 'https:' || (isIP(host) !== 0 && !isPublicAddress(host))) return resolve(null);
    const req = https.get(url, { agent: false, lookup: publicLookup, headers: { accept: 'application/json', 'user-agent': 'iyakusai-mcp-client-metadata' } }, (res) => {
      const type = String(res.headers['content-type'] ?? '').toLowerCase();
      if (res.statusCode !== 200 || !type.includes('json')) {
        res.resume();
        return resolve(null);
      }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > DOCUMENT_MAX_BYTES) {
          req.destroy();
          return resolve(null);
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch {
          resolve(null);
        }
      });
      res.on('error', () => resolve(null));
    });
    const timer = setTimeout(() => req.destroy(), FETCH_TIMEOUT_MS);
    req.on('error', () => resolve(null));
    req.on('close', () => {
      clearTimeout(timer);
      resolve(null);
    });
  });

export class ClientDirectory {
  private readonly cache = new Map<string, { client: McpClient; at: number }>();
  private readonly running = new Map<string, Promise<McpClient | null>>();
  /** Client IDs whose document could not be read or accepted, and when: not asked for again for FAILED_MS. */
  private readonly failed = new Map<string, number>();
  private readonly fetch: ClientDocumentFetch;
  private readonly now: () => number;
  private readonly jwks: JwksCache;
  /** The clients registered at the registration endpoint; null while mcp.json has no `registration`. */
  readonly registry: ClientRegistry | null;

  constructor(private readonly o: { clients: readonly string[]; fetch?: ClientDocumentFetch; now?: () => number; registry?: ClientRegistry | null }) {
    this.fetch = o.fetch ?? fetchClientDocument;
    this.now = o.now ?? Date.now;
    this.jwks = new JwksCache({ fetch: this.fetch, now: this.now });
    this.registry = o.registry ?? null;
  }

  /** The keys of a private_key_jwt client: those in its document, or those at its jwks_uri (read again for a kid not known). */
  async keysOf(client: McpClient, kid: string | null): Promise<PublicJwk[]> {
    if (!client.jwt) return [];
    if (client.jwt.jwks) return client.jwt.jwks;
    return client.jwt.jwksUri ? this.jwks.keys(client.jwt.jwksUri, kid) : [];
  }

  /**
   * Whether the configuration in use still lets this client in, looked at without fetching anything (each request to
   * the MCP endpoint): a client of a metadata document must be one of mcp.json's `clients`; a registered client must be
   * in the file of registrations, with a way back under `registration.redirectPrefixes` (and `registration` there).
   */
  listed(clientId: string): boolean {
    if (this.registry?.owns(clientId)) return this.registry.get(clientId) !== null;
    return clientIdUrl(clientId, this.o.clients) !== null;
  }

  /** Notes a use of a registered client (the registrations long unused make room for new ones). */
  used(client: McpClient): void {
    if (client.registered) this.registry?.touch(client.clientId);
  }

  /** The client of this ID, or null: not a URL on a listed host, or its document cannot be read or accepted. */
  async resolve(clientId: string): Promise<McpClient | null> {
    // A registered client: from the file of registrations, never fetched (and none while registration is off).
    if (this.registry?.owns(clientId)) return this.registry.get(clientId);
    const url = clientIdUrl(clientId, this.o.clients);
    if (!url) return null;
    const cached = this.cache.get(clientId);
    const now = this.now();
    if (cached && now - cached.at < FRESH_MS) return cached.client;
    const failedAt = this.failed.get(clientId);
    if (failedAt !== undefined && now - failedAt < FAILED_MS) return cached && now - cached.at < STALE_MS ? cached.client : null;
    const running = this.running.get(clientId);
    if (running) return running;
    const lookup = this.read(url, cached ?? null).finally(() => this.running.delete(clientId));
    this.running.set(clientId, lookup);
    return lookup;
  }

  private async read(url: URL, cached: { client: McpClient; at: number } | null): Promise<McpClient | null> {
    const raw: unknown = await this.fetch(url).catch(() => null);
    const now = this.now();
    const fail = () => {
      if (this.failed.size >= MAX_CACHED) this.failed.clear();
      this.failed.set(url.href, now);
    };
    if (raw === null || raw === undefined) {
      // Its host cannot be reached now: the document read before, for a day.
      fail();
      return cached && now - cached.at < STALE_MS ? cached.client : null;
    }
    const client = parseClientDocument(url, raw);
    // A document read and not accepted is never covered by an older one.
    this.cache.delete(url.href);
    if (!client) {
      fail();
      return null;
    }
    this.failed.delete(url.href);
    if (this.cache.size >= MAX_CACHED) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    this.cache.set(url.href, { client, at: now });
    return client;
  }
}
