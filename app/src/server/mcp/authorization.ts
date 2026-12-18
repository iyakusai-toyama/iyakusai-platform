import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { MCP_SCOPES, isMcpScope, type McpRefusal, type McpRequestView, type McpScope } from '../../shared/mcp.js';
import type { SessionIdentity } from '../discord-auth/service.js';
import { isLoopbackRedirect, redirectAllowed, type ClientDirectory, type McpClient } from './client-metadata.js';
import type { McpConfig } from './config.js';
import type { McpConnection, McpConnections } from './connections.js';

// The app as the authorization server of its own MCP endpoint (2026-12-18, ../../../docs/mcp.md). Apart from the
// sign-in provider for other sites (../oidc/): that one serves registered sites with a secret and gives ID tokens;
// this one serves AI assistants, which are public clients (no secret), and gives tokens only this app's /mcp accepts.
// Its issuer has a path of its own (`<origin>/mcp-auth`), so the two never share a discovery document.
//
// OAuth 2.1 as MCP's authorization asks (2025-11-25 and 2026-07-28): the authorization code flow with PKCE (S256),
// clients named by a Client ID Metadata Document (client-metadata.ts), the resource parameter (RFC 8707) bound to
// /mcp, refresh tokens replaced at every use, and `iss` on what goes back (RFC 9207).
// - A request is checked against the client's document before anything goes back to its redirect URI; a client or a
//   redirect URI this server does not accept is shown on this app's page and never redirected.
// - The browser that started a request is tied to it (a cookie). The consent page runs on this app's origin; it always
//   shows, and goes on only for a committee member who typed the password and the second factor within WINDOW_MS.
//   Temporary staff, members without a second factor and (with a trial list) members not on it are refused.
// - A code works once, for 60 seconds, with the redirect URI and the PKCE verifier of its request, and not after its
//   member signed out of every device.
// - What a connection may use is the parts it was given that mcp.json offers now (scopesInUse), at every request.
// Requests and codes are kept in memory (a restart ends them); connections are kept in a file (connections.ts).

export const MCP_ISSUER_PATH = '/mcp-auth';
export const MCP_ENDPOINT_PATH = '/mcp';
const REQUEST_MS = 10 * 60_000;
const CODE_MS = 60_000;
/** The password and the second factor must have been typed within this (AI の案; the provider for sites uses the session). */
export const WINDOW_MS = 60 * 60_000;
const MAX_PENDING = 2_000;
const MAX_PENDING_PER_OWNER = 50;
const MAX_CODES = 2_000;
const REQUEST_ID = /^ma_[a-f0-9]{32}$/;
const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;
const CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
const PARAM_MAX = 1024;

export type McpAuthorizeOutcome =
  /** Nothing may go back to the client: shown on this app's page. */
  | { kind: 'error_page'; reason: 'invalid_request' | 'unknown_client' | 'bad_redirect_uri' }
  /** Back to the client with an error (its redirect URI was checked). */
  | { kind: 'redirect'; url: string }
  /** The consent page: the request and the secret for this browser's cookie. */
  | { kind: 'consent'; requestId: string; binding: string };

interface PendingRequest {
  client: McpClient;
  redirectUri: string;
  state: string | null;
  codeChallenge: string;
  scopes: McpScope[];
  owner: string;
  bindingHash: string;
  createdAt: number;
  expiresAt: number;
}

interface IssuedCode {
  clientId: string;
  clientName: string;
  redirectUri: string;
  codeChallenge: string;
  scopes: McpScope[];
  discordUserId: string;
  accountVersion: number;
  expiresAt: number;
}

export class McpRequestError extends Error {
  constructor(
    readonly code: 'no_request' | 'refused' | 'stale' | 'no_scope',
    readonly clientId: string | null = null,
  ) {
    super(code);
  }
}

export interface McpTokenAnswer {
  status: number;
  body: Record<string, unknown>;
  /** A connection made or renewed by this answer (for the log). */
  connection?: McpConnection;
  /** The member's oldest connections a new one pushed out (for the log). */
  dropped?: McpConnection[];
  /** What happened, for the log. */
  event?: 'connected' | 'refresh_reused';
}

export interface McpAuthorizationOptions {
  /** The app's public origin (https), or the loopback origin in tests. */
  origin: string;
  config: McpConfig;
  clients: ClientDirectory;
  connections: McpConnections;
  /** The account and version a new connection is tied to; null for someone who cannot have one. */
  standingGrantOf: (identity: SessionIdentity) => { discordUserId: string; accountVersion: number } | null;
  now?: () => number;
}

export class McpAuthorization {
  private readonly requests = new Map<string, PendingRequest>();
  private readonly codes = new Map<string, IssuedCode>();
  /** Codes already presented, for 10 minutes: a second use is refused and ends the connection the first made. */
  private readonly usedCodes = new Map<string, { connectionId: string | null; until: number }>();
  private readonly now: () => number;
  private readonly memoryKey = randomBytes(32);
  readonly issuer: string;
  /** The MCP endpoint's URL: the resource the tokens are for (RFC 8707). */
  readonly resource: string;

  constructor(private readonly o: McpAuthorizationOptions) {
    this.now = o.now ?? Date.now;
    this.issuer = `${o.origin}${MCP_ISSUER_PATH}`;
    this.resource = `${o.origin}${MCP_ENDPOINT_PATH}`;
  }

  get scopes(): McpScope[] {
    return [...this.o.config.scopes];
  }

  /**
   * What a connection may use now: the parts it was given that mcp.json still offers, looked at again at every request
   * like the trial list. A part taken out of the file (at a restart) is over for the connections made with it; put back,
   * it works again. Empty: the connection is of no use now (kept, not ended).
   */
  scopesInUse(granted: readonly McpScope[]): McpScope[] {
    return granted.filter((s) => this.o.config.scopes.includes(s));
  }

  /**
   * Drops the codes of a member not exchanged yet (「すべての端末からログアウト」): a code given just before is no way
   * back in. A token request already under way finds nothing either: it looks its code up only after its last await.
   */
  dropCodesOf(discordUserId: string): number {
    let dropped = 0;
    for (const [key, code] of this.codes) {
      if (code.discordUserId !== discordUserId) continue;
      this.codes.delete(key);
      dropped += 1;
    }
    return dropped;
  }

  private digest(kind: string, value: string): string {
    return createHmac('sha256', this.memoryKey).update(`${kind}\u0000${value}`).digest('hex');
  }

  private prune(): void {
    const now = this.now();
    for (const [k, v] of this.requests) {
      if (v.expiresAt > now) break;
      this.requests.delete(k);
    }
    for (const [k, v] of this.codes) {
      if (v.expiresAt > now) break;
      this.codes.delete(k);
    }
    for (const [k, v] of this.usedCodes) {
      if (v.until > now) break;
      this.usedCodes.delete(k);
    }
  }

  /** RFC 8414, at /.well-known/oauth-authorization-server/mcp-auth. */
  metadata(): Record<string, unknown> {
    const i = this.issuer;
    return {
      issuer: i,
      authorization_endpoint: `${i}/authorize`,
      token_endpoint: `${i}/token`,
      revocation_endpoint: `${i}/revoke`,
      response_types_supported: ['code'],
      response_modes_supported: ['query'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      // Public clients only (PKCE); no client secret is ever asked.
      token_endpoint_auth_methods_supported: ['none'],
      revocation_endpoint_auth_methods_supported: ['none'],
      code_challenge_methods_supported: ['S256'],
      scopes_supported: this.scopes,
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
    };
  }

  /** RFC 9728, at /.well-known/oauth-protected-resource/mcp. */
  resourceMetadata(): Record<string, unknown> {
    return {
      resource: this.resource,
      authorization_servers: [this.issuer],
      scopes_supported: this.scopes,
      bearer_methods_supported: ['header'],
      resource_name: '医薬祭 統合システム',
    };
  }

  get resourceMetadataUrl(): string {
    return `${this.o.origin}/.well-known/oauth-protected-resource${MCP_ENDPOINT_PATH}`;
  }

  private sameResource(value: string): boolean {
    return value === this.resource || value === `${this.resource}/`;
  }

  private withParams(uri: string, params: Record<string, string>): string {
    const url = new URL(uri);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    return url.href;
  }

  /** The scopes of a request: those asked that this server offers; all it offers when none was asked or none is known. */
  private scopesOf(scope: string | null): McpScope[] {
    const asked = (scope ?? '').split(' ').filter(isMcpScope);
    const offered = MCP_SCOPES.filter((s) => this.o.config.scopes.includes(s));
    const granted = offered.filter((s) => asked.includes(s));
    return granted.length > 0 ? granted : offered;
  }

  /** Checks an authorization request (its query, each parameter once) and opens it for the consent page. */
  async authorize(query: Record<string, unknown>, owner: string | null = null): Promise<McpAuthorizeOutcome> {
    const one = (name: string): string | null | undefined => {
      const v = query[name];
      if (v === undefined) return null;
      return typeof v === 'string' && v.length <= PARAM_MAX ? v : undefined;
    };
    for (const v of Object.values(query)) if (typeof v !== 'string') return { kind: 'error_page', reason: 'invalid_request' };
    const clientId = one('client_id');
    const redirectUri = one('redirect_uri');
    if (!clientId || !redirectUri) return { kind: 'error_page', reason: 'invalid_request' };
    const client = await this.o.clients.resolve(clientId);
    if (!client) return { kind: 'error_page', reason: 'unknown_client' };
    if (!redirectAllowed(client, redirectUri)) return { kind: 'error_page', reason: 'bad_redirect_uri' };
    // From here the redirect URI is the client's own: errors go back to it.
    const state = one('state');
    const back = (error: string, description: string): McpAuthorizeOutcome => ({ kind: 'redirect', url: this.withParams(redirectUri, { error, error_description: description, ...(state ? { state } : {}), iss: this.issuer }) });
    if (state === undefined) return back('invalid_request', 'state is too long.');
    if (query.request !== undefined || query.request_uri !== undefined) return back(query.request !== undefined ? 'request_not_supported' : 'request_uri_not_supported', 'Request objects are not supported.');
    if (one('response_type') !== 'code') return back('unsupported_response_type', 'Only response_type=code is supported.');
    const responseMode = one('response_mode');
    if (responseMode !== null && responseMode !== 'query') return back('invalid_request', 'Only response_mode=query is supported.');
    const codeChallenge = one('code_challenge');
    if (one('code_challenge_method') !== 'S256' || !codeChallenge || !CHALLENGE.test(codeChallenge)) return back('invalid_request', 'PKCE with code_challenge_method=S256 is required.');
    const resource = one('resource');
    if (resource === undefined || (resource !== null && !this.sameResource(resource))) return back('invalid_target', 'The resource is not this MCP server.');
    const scope = one('scope');
    if (scope === undefined) return back('invalid_scope', 'scope is too long.');
    if ((one('prompt') ?? '').split(' ').includes('none')) return back('login_required', 'The member approves every connection on the consent page.');
    const now = this.now();
    this.prune();
    const ownerKey = owner ?? 'unknown';
    // Never refused for being many: the address's oldest make room, then the oldest of all.
    const mine = [...this.requests].filter(([, r]) => r.owner === ownerKey);
    for (const [id] of mine.slice(0, Math.max(0, mine.length - (MAX_PENDING_PER_OWNER - 1)))) this.requests.delete(id);
    if (this.requests.size >= MAX_PENDING) {
      const oldest = this.requests.keys().next().value;
      if (oldest !== undefined) this.requests.delete(oldest);
    }
    const requestId = `ma_${randomBytes(16).toString('hex')}`;
    const binding = randomBytes(32).toString('base64url');
    this.requests.set(requestId, { client, redirectUri, state, codeChallenge, scopes: this.scopesOf(scope), owner: ownerKey, bindingHash: this.digest('binding', `${requestId}\u0000${binding}`), createdAt: now, expiresAt: now + REQUEST_MS });
    return { kind: 'consent', requestId, binding };
  }

  /** The request of this browser (its cookie), or a refusal. */
  private requestOf(requestId: string, binding: string | null): PendingRequest {
    const request = REQUEST_ID.test(requestId) ? this.requests.get(requestId) : undefined;
    const bound = !!request && !!binding && timingSafeEqual(Buffer.from(request.bindingHash), Buffer.from(this.digest('binding', `${requestId}\u0000${binding}`)));
    if (!request || !bound || request.expiresAt <= this.now()) throw new McpRequestError('no_request');
    return request;
  }

  /** Why this member cannot connect an assistant, or null. */
  refusalOf(identity: Pick<SessionIdentity, 'temporaryStaff' | 'discordUserId' | 'mfaEnrolled'>): McpRefusal | null {
    if (identity.temporaryStaff || identity.discordUserId.startsWith('staff:')) return 'temporary_staff';
    if (this.o.config.members.length > 0 && !this.o.config.members.includes(identity.discordUserId)) return 'not_listed';
    if (!identity.mfaEnrolled) return 'mfa_not_enrolled';
    return null;
  }

  /**
   * Typed on this session within the window: the password, and the second factor itself (a remembered browser does not
   * count here: the connection outlives the browser).
   */
  private freshness(identity: SessionIdentity): { password: boolean; mfa: boolean } {
    const since = this.now() - WINDOW_MS;
    return { password: identity.passwordAt > 0 && identity.passwordAt >= since, mfa: identity.mfaAt !== null && identity.mfaAt >= since };
  }

  /** What the consent page shows for this member. */
  view(requestId: string, binding: string | null, identity: SessionIdentity): McpRequestView {
    const request = this.requestOf(requestId, binding);
    const fresh = this.freshness(identity);
    return {
      clientName: request.client.name,
      clientHost: request.client.host,
      returnHost: new URL(request.redirectUri).host,
      loopback: isLoopbackRedirect(request.redirectUri),
      scopes: request.scopes,
      refused: this.refusalOf(identity),
      needsPassword: !fresh.password,
      needsMfa: !fresh.mfa,
      windowMinutes: Math.floor(WINDOW_MS / 60_000),
      connectionDays: this.o.config.connectionDays,
      expiresInSeconds: Math.max(0, Math.floor((request.expiresAt - this.now()) / 1000)),
    };
  }

  /**
   * The member lets the assistant in: checked again here (the page's view is advice only). `scopes` narrows what was
   * asked (the member may leave parts out); at least one must stay. Returns the redirect with the code.
   */
  approve(requestId: string, binding: string | null, identity: SessionIdentity, scopes?: readonly string[]): { redirect: string; clientId: string; scopes: McpScope[] } {
    const request = this.requestOf(requestId, binding);
    if (this.refusalOf(identity)) throw new McpRequestError('refused', request.client.clientId);
    const fresh = this.freshness(identity);
    if (!fresh.password || !fresh.mfa) throw new McpRequestError('stale');
    const grant = this.o.standingGrantOf(identity);
    if (!grant) throw new McpRequestError('refused', request.client.clientId);
    const granted = scopes === undefined ? request.scopes : request.scopes.filter((s) => scopes.includes(s));
    if (granted.length === 0) throw new McpRequestError('no_scope');
    this.requests.delete(requestId);
    const code = randomBytes(32).toString('base64url');
    this.prune();
    if (this.codes.size >= MAX_CODES) {
      const oldest = this.codes.keys().next().value;
      if (oldest !== undefined) this.codes.delete(oldest);
    }
    this.codes.set(this.digest('code', code), {
      clientId: request.client.clientId,
      clientName: request.client.name,
      redirectUri: request.redirectUri,
      codeChallenge: request.codeChallenge,
      scopes: granted,
      discordUserId: grant.discordUserId,
      accountVersion: grant.accountVersion,
      expiresAt: this.now() + CODE_MS,
    });
    return { redirect: this.withParams(request.redirectUri, { code, ...(request.state ? { state: request.state } : {}), iss: this.issuer }), clientId: request.client.clientId, scopes: granted };
  }

  /** The member goes back without connecting (or is refused): access_denied to the client. */
  deny(requestId: string, binding: string | null): { redirect: string } {
    const request = this.requestOf(requestId, binding);
    this.requests.delete(requestId);
    return { redirect: this.withParams(request.redirectUri, { error: 'access_denied', error_description: 'The member did not approve the connection.', ...(request.state ? { state: request.state } : {}), iss: this.issuer }) };
  }

  /** The token endpoint: a code for a connection's first tokens, or a refresh token for the next ones. */
  async token(form: URLSearchParams): Promise<McpTokenAnswer> {
    const fail = (status: number, error: string, description: string): McpTokenAnswer => ({ status, body: { error, error_description: description } });
    for (const [name] of form) if (form.getAll(name).length > 1) return fail(400, 'invalid_request', `${name} is given more than once.`);
    if (form.has('client_secret')) return fail(400, 'invalid_request', 'This server has public clients only: send no client secret.');
    const clientId = form.get('client_id') ?? '';
    // The client is looked up again: one whose host was taken off the list, or whose document is gone, gets nothing more.
    const client = clientId ? await this.o.clients.resolve(clientId) : null;
    if (!client) return fail(401, 'invalid_client', 'client_id is not a client this server accepts.');
    const resource = form.get('resource');
    if (resource !== null && !this.sameResource(resource)) return fail(400, 'invalid_target', 'The resource is not this MCP server.');
    const grantType = form.get('grant_type');
    const tokens = (issued: { accessToken: string; refreshToken: string; expiresIn: number; connection: McpConnection }, event?: McpTokenAnswer['event']): McpTokenAnswer => ({
      status: 200,
      // What the connection may use now (scopesInUse), not every part it was once given.
      body: { access_token: issued.accessToken, token_type: 'Bearer', expires_in: issued.expiresIn, refresh_token: issued.refreshToken, scope: this.scopesInUse(issued.connection.scopes).join(' ') },
      connection: issued.connection,
      ...(event ? { event } : {}),
    });

    if (grantType === 'refresh_token') {
      // A connection none of whose parts is offered now gets no new tokens, and its refresh token is not replaced: it
      // works again when the part is put back. The assistant signs in again for the parts there are.
      const outcome = this.o.connections.refresh(form.get('refresh_token') ?? '', client.clientId, (c) => this.scopesInUse(c.scopes).length > 0);
      if (typeof outcome === 'object' && 'ended' in outcome) return { ...fail(400, 'invalid_grant', 'The refresh token was replaced already; the connection is ended.'), event: 'refresh_reused', connection: outcome.ended };
      if (outcome === 'invalid') return fail(400, 'invalid_grant', 'The refresh token is unknown or expired.');
      if (outcome === 'unusable') return fail(400, 'invalid_grant', 'None of the parts this connection was given is offered now. Connect again.');
      return tokens(outcome);
    }
    if (grantType !== 'authorization_code') return fail(400, 'unsupported_grant_type', 'Only authorization_code and refresh_token are supported.');

    // From here to the connection nothing is awaited: a code dropped meanwhile (dropCodesOf, while the client was looked
    // up above) is found by nobody. Keep it so.
    const code = form.get('code') ?? '';
    const key = this.digest('code', code);
    this.prune();
    const used = this.usedCodes.get(key);
    if (used) {
      // A code presented twice: the second is refused, and what the first gave ends (RFC 6749 §4.1.2).
      if (used.connectionId) this.o.connections.revoke(used.connectionId);
      return fail(400, 'invalid_grant', 'The code was used already.');
    }
    const issued = this.codes.get(key);
    // Gone at its first presentation, right or wrong: a stolen code cannot be tried with many verifiers.
    this.codes.delete(key);
    if (!issued || issued.expiresAt <= this.now()) return fail(400, 'invalid_grant', 'The code is unknown or expired.');
    const record = { connectionId: null as string | null, until: this.now() + REQUEST_MS };
    this.usedCodes.set(key, record);
    if (issued.clientId !== client.clientId) return fail(400, 'invalid_grant', 'The code was issued to another client.');
    const redirectUri = form.get('redirect_uri');
    // OAuth 2.1 no longer asks for it here; when it is sent, it must be the request's.
    if (redirectUri !== null && redirectUri !== issued.redirectUri) return fail(400, 'invalid_grant', 'redirect_uri does not match the authorization request.');
    const verifier = form.get('code_verifier') ?? '';
    const expected = createHash('sha256').update(verifier, 'ascii').digest('base64url');
    if (!VERIFIER.test(verifier) || expected.length !== issued.codeChallenge.length || !timingSafeEqual(Buffer.from(expected), Buffer.from(issued.codeChallenge))) {
      return fail(400, 'invalid_grant', 'The PKCE code_verifier does not match.');
    }
    const made = this.o.connections.create({ discordUserId: issued.discordUserId, accountVersion: issued.accountVersion, clientId: issued.clientId, clientName: issued.clientName, scopes: issued.scopes });
    record.connectionId = made.connection.id;
    return { ...tokens(made, 'connected'), ...(made.dropped && made.dropped.length > 0 ? { dropped: made.dropped } : {}) };
  }

  /** RFC 7009: ends the connection of a token. Always 200 for a client this server knows. */
  async revoke(form: URLSearchParams): Promise<{ status: number; body: Record<string, unknown>; connection?: McpConnection }> {
    const clientId = form.get('client_id') ?? '';
    const client = clientId ? await this.o.clients.resolve(clientId) : null;
    if (!client) return { status: 401, body: { error: 'invalid_client', error_description: 'client_id is not a client this server accepts.' } };
    const ended = this.o.connections.revokeByToken(form.get('token') ?? '', client.clientId);
    return { status: 200, body: {}, ...(ended ? { connection: ended } : {}) };
  }

  /** The connection of a Bearer access token, or null. */
  verify(accessToken: string): (McpConnection & { accessExpiresAt: number }) | null {
    return this.o.connections.byAccessToken(accessToken);
  }
}
