import { createHash, createHmac, randomBytes, sign, timingSafeEqual } from 'node:crypto';
import type { OidcRefusal, OidcRequestView } from '../../shared/oidc.js';
import type { SessionIdentity } from '../discord-auth/service.js';
import type { MfaMethod } from '../discord-auth/store.js';
import type { OidcSecrets, SigningKey } from './secrets.js';
import type { ClientRegistry, SiteRoleTable, StoredClient } from './state.js';

// The app as an OpenID Connect provider for registered clients (2026-12-12; the agreement with the website's editor is
// in the design of the common login, §2.1 and §2.1.1). The authorization code flow with PKCE (S256) only:
// - a request is checked against the client's registration before anything goes back to its redirect URI; a wrong
//   client or redirect URI is shown on this app's page and never redirected;
// - the browser that started a request is tied to it (a cookie), and the consent page runs on this app's origin, where
//   a committee member whose password and second factor were typed within the window (委員長 2026-12-17: this
//   sign-in's session, or the client's max_age when shorter; 60 minutes before) is let through; others type them there first. Temporary staff, shared accounts
//   (who cannot sign in), members without the website's role (when the client wants one) and members without a second
//   factor are refused;
// - a client registered as the committee's own site (skipConsent, 2026-12-13) gets no consent page when everything holds
//   at the request: this browser's sign-in here (its session cookie), the password and the second factor within the
//   window, nothing that would refuse the member (a role among it), and no prompt from the client. Then the code goes
//   straight back. Anything short of that is the consent page, as before;
// - a code works once, for 60 seconds, with the redirect URI and the PKCE verifier of its request, and only for the
//   client that asked, authenticated by its secret (client_secret_basic);
// - the ID token is signed as the active key's kind says (ML-DSA-87, ES384 or ES256; secrets.ts) and carries a subject
//   made per client, the sign-in's times and methods (amr, RFC 8176) and the website's role under the claim name the
//   client's registration gives.
// Requests, codes and access tokens are kept in memory: a restart ends them (the person signs in again).

const REQUEST_MS = 10 * 60_000;
const CODE_MS = 60_000;
const TOKEN_SECONDS = 300;
/** Requests kept at most (a few KB each at the most, with state, nonce and the redirect URI at their limits: tens of MB). */
const MAX_PENDING = 10_000;
/**
 * Requests one client address keeps at most: a new one replaces its oldest. Generous, since a campus network shares one
 * address among many members; and when the table is full, the address holding the most gives way first (review), so
 * someone with many addresses pushes out their own requests before anyone else's.
 */
const MAX_PENDING_PER_CLIENT = 200;
/** Codes kept at most (each lives 60 seconds): a new one replaces the oldest (review, 2026-12-13). */
const MAX_CODES = 10_000;
/** The window when the app's configuration gives none: the accounts' default sessionDays (14). */
const DEFAULT_SESSION_SECONDS = 14 * 86_400;

/**
 * The bucket a request's cap counts by: the limiters' client key, with an IPv6 /64 widened to its /48 (review) — someone
 * with a whole /48 gets one bucket here, not 65,536.
 */
export function pendingBucket(clientKey: string | null): string {
  if (!clientKey) return 'unknown';
  const v6 = /^([0-9a-f]{4}:[0-9a-f]{4}:[0-9a-f]{4}):[0-9a-f]{4}::\/64$/.exec(clientKey);
  return v6 ? `${v6[1]}::/48` : clientKey;
}
const REQUEST_ID = /^oa_[a-f0-9]{32}$/;
const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;
const CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
const PARAM_MAX = 512;

export type AuthorizeOutcome =
  /** Nothing may go back to the client: shown on this app's page. */
  | { kind: 'error_page'; reason: 'invalid_request' | 'unknown_client' | 'bad_redirect_uri' }
  /** Back to the client with an error (its redirect URI was checked). */
  | { kind: 'redirect'; url: string }
  /** The consent page left out (skipConsent, 2026-12-13): back to the client with the code. */
  | { kind: 'signed_in'; url: string; clientId: string }
  /** The consent page: the request and the secret for this browser's cookie. */
  | { kind: 'consent'; requestId: string; binding: string };

/** What a request asks, before it is kept for the consent page (or answered at once). */
interface RequestAsk {
  clientId: string;
  redirectUri: string;
  state: string;
  nonce: string;
  codeChallenge: string;
  scopes: string[];
  windowSeconds: number;
  /** prompt=login or max_age=0: the password and the second factor typed after the request began. */
  fresh: boolean;
  createdAt: number;
}

interface PendingRequest extends RequestAsk {
  /** The client address that opened it (the limiters' bucket), for the per-address cap. */
  owner: string;
  bindingHash: string;
  expiresAt: number;
}

interface IssuedCode {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  claims: Record<string, unknown>;
  scope: string;
  expiresAt: number;
}

interface AccessToken {
  clientId: string;
  claims: Record<string, unknown>;
  expiresAt: number;
}

export class OidcRequestError extends Error {
  constructor(
    readonly code: 'no_request' | 'forbidden' | 'refused' | 'stale',
    /** The client of the request, when known (for the sign-in log). */
    readonly clientId: string | null = null,
  ) {
    super(code);
  }
}

export interface TokenAnswer {
  status: number;
  body: Record<string, unknown>;
  /** WWW-Authenticate, when the client is not authenticated. */
  challenge?: string;
}

const b64json = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');

/** A compact JWS, signed as the key's kind says: ML-DSA over the input itself (RFC 9964), ECDSA as r‖s (RFC 7518 §3.4). */
export function signJwt(payload: Record<string, unknown>, key: SigningKey): string {
  const input = `${b64json({ alg: key.alg, typ: 'JWT', kid: key.kid })}.${b64json(payload)}`;
  const data = Buffer.from(input);
  const signature =
    key.alg === 'ML-DSA-87'
      ? sign(null, data, key.privateKey)
      : sign(key.alg === 'ES384' ? 'sha384' : 'sha256', data, { key: key.privateKey, dsaEncoding: 'ieee-p1363' });
  return `${input}.${signature.toString('base64url')}`;
}

export class OidcProvider {
  private readonly requests = new Map<string, PendingRequest>();
  /** bucket -> its requests' IDs, oldest first (so a cap or an eviction never walks the whole table). */
  private readonly byOwner = new Map<string, string[]>();
  private readonly codes = new Map<string, IssuedCode>();
  /** Codes already presented, for 10 minutes: a second use is refused and ends the access token the first gave. */
  private readonly usedCodes = new Map<string, { tokenHash: string | null; until: number }>();
  private readonly tokens = new Map<string, AccessToken>();
  private readonly now: () => number;
  private readonly sessionSeconds: number;
  /** A digest key for this process's memory (codes, tokens and bindings are kept by digest). */
  private readonly memoryKey = randomBytes(32);

  constructor(
    private readonly o: {
      issuer: string;
      secrets: OidcSecrets;
      clients: ClientRegistry;
      siteRoles: SiteRoleTable;
      /** The member's display name from the roster, or null (then no `name` claim: never the student ID or login ID). */
      nameOf: (identity: SessionIdentity) => string | null;
      /**
       * The longest window (seconds): a session's lifetime (sessionDays). The password and the second factor typed at
       * any time in this sign-in count, unless the client's max_age is shorter (委員長 2026-12-17). Default 14 days.
       */
      sessionSeconds?: number;
      now?: () => number;
    },
  ) {
    this.now = o.now ?? Date.now;
    this.sessionSeconds = o.sessionSeconds ?? DEFAULT_SESSION_SECONDS;
  }

  get issuer(): string {
    return this.o.issuer;
  }

  private digest(kind: string, value: string): string {
    return createHmac('sha256', this.memoryKey).update(`${kind}\u0000${value}`).digest('hex');
  }

  /**
   * Drops what expired. Every kind lives a fixed time and a Map keeps insertion order, so each walk stops at the first
   * one still alive (review: no pass over the whole table per request).
   */
  private prune(): void {
    const now = this.now();
    for (const [k, v] of this.requests) {
      if (v.expiresAt > now) break;
      this.dropRequest(k);
    }
    for (const [k, v] of this.codes) {
      if (v.expiresAt > now) break;
      this.codes.delete(k);
    }
    for (const [k, v] of this.usedCodes) {
      if (v.until > now) break;
      this.usedCodes.delete(k);
    }
    for (const [k, v] of this.tokens) {
      if (v.expiresAt > now) break;
      this.tokens.delete(k);
    }
  }

  /** Removes a request and its place in its bucket's list. */
  private dropRequest(id: string): void {
    const request = this.requests.get(id);
    if (!request) return;
    this.requests.delete(id);
    const list = this.byOwner.get(request.owner);
    if (!list) return;
    const at = list.indexOf(id);
    if (at >= 0) list.splice(at, 1);
    if (list.length === 0) this.byOwner.delete(request.owner);
  }

  discovery(): Record<string, unknown> {
    const i = this.o.issuer;
    const { active, keys } = this.o.secrets;
    return {
      issuer: i,
      authorization_endpoint: `${i}/oidc/authorize`,
      token_endpoint: `${i}/oidc/token`,
      userinfo_endpoint: `${i}/oidc/userinfo`,
      jwks_uri: `${i}/oidc/jwks`,
      response_types_supported: ['code'],
      response_modes_supported: ['query'],
      grant_types_supported: ['authorization_code'],
      subject_types_supported: ['pairwise'],
      // The one that signs now first, then those of the other keys published: a client that keeps this document knows the
      // next one before it signs (the steps of a key's replacement, ../../../docs/oidc.md §4).
      id_token_signing_alg_values_supported: [...new Set([active.alg, ...keys.map((k) => k.alg)])],
      token_endpoint_auth_methods_supported: ['client_secret_basic'],
      code_challenge_methods_supported: ['S256'],
      scopes_supported: ['openid', 'profile'],
      claims_supported: ['iss', 'sub', 'aud', 'exp', 'iat', 'auth_time', 'nonce', 'amr', 'name'],
      claims_parameter_supported: false,
      authorization_response_iss_parameter_supported: true,
      request_parameter_supported: false,
      request_uri_parameter_supported: false,
      // consent: the consent page even for a client that may leave it out (2026-12-13).
      prompt_values_supported: ['none', 'login', 'consent'],
    };
  }

  jwks(): { keys: SigningKey['jwk'][] } {
    return { keys: this.o.secrets.keys.map((k) => k.jwk) };
  }

  /**
   * Checks an authorization request (its query, each parameter once) and opens it for the consent page; or, for a
   * client that may leave the page out, answers at once when this browser's sign-in (`identity`) passes everything.
   */
  authorize(query: Record<string, unknown>, owner: string | null = null, identity: SessionIdentity | null = null): AuthorizeOutcome {
    const one = (name: string): string | null | undefined => {
      const v = query[name];
      if (v === undefined) return null;
      return typeof v === 'string' && v.length <= PARAM_MAX ? v : undefined;
    };
    for (const v of Object.values(query)) if (typeof v !== 'string') return { kind: 'error_page', reason: 'invalid_request' };
    const clientId = one('client_id');
    const redirectUri = one('redirect_uri');
    if (!clientId || !redirectUri) return { kind: 'error_page', reason: 'invalid_request' };
    const client = this.o.clients.enabled(clientId);
    if (!client) return { kind: 'error_page', reason: 'unknown_client' };
    if (!client.redirectUris.includes(redirectUri)) return { kind: 'error_page', reason: 'bad_redirect_uri' };
    // From here the redirect URI is the client's own: errors go back to it.
    const state = one('state');
    // `iss` on errors too (RFC 9207): a client talking to several providers knows which one answered.
    const back = (error: string, description: string) => ({ kind: 'redirect' as const, url: this.withParams(redirectUri, { error, error_description: description, ...(state ? { state } : {}), iss: this.o.issuer }) });
    if (query.request !== undefined || query.request_uri !== undefined) return back(query.request !== undefined ? 'request_not_supported' : 'request_uri_not_supported', 'Request objects are not supported.');
    if (one('response_type') !== 'code') return back('unsupported_response_type', 'Only response_type=code is supported.');
    const responseMode = one('response_mode');
    if (responseMode !== null && responseMode !== 'query') return back('invalid_request', 'Only response_mode=query is supported.');
    const scopes = (one('scope') ?? '').split(' ').filter(Boolean);
    if (!scopes.includes('openid')) return back('invalid_scope', 'The openid scope is required.');
    if (!state) return back('invalid_request', 'state is required.');
    const nonce = one('nonce');
    if (!nonce) return back('invalid_request', 'nonce is required.');
    const codeChallenge = one('code_challenge');
    if (one('code_challenge_method') !== 'S256' || !codeChallenge || !CHALLENGE.test(codeChallenge)) return back('invalid_request', 'PKCE with code_challenge_method=S256 is required.');
    const maxAgeText = one('max_age');
    if (maxAgeText !== null && (maxAgeText === undefined || !/^\d{1,9}$/.test(maxAgeText))) return back('invalid_request', 'max_age must be a number of seconds.');
    const maxAge = maxAgeText === null ? this.sessionSeconds : Math.min(Number(maxAgeText), this.sessionSeconds);
    const promptText = one('prompt');
    const prompts = (promptText ?? '').split(' ').filter(Boolean);
    if (prompts.includes('none')) return back('login_required', 'A sign-in here is needed: the password and the second factor are asked every time.');
    const now = this.now();
    const ask: RequestAsk = {
      clientId: client.id,
      redirectUri,
      state,
      nonce,
      codeChallenge,
      scopes: scopes.filter((s) => s === 'openid' || s === 'profile'),
      windowSeconds: maxAge,
      fresh: prompts.includes('login') || maxAge === 0,
      createdAt: now,
    };
    // The consent page left out (2026-12-13): only without a prompt parameter at all (login, consent, select_account,
    // even an empty one: the page), and through the same checks and the same issuing as the page's approval.
    if (identity && client.skipConsent && client.roles === 'site' && promptText === null && !ask.fresh && !this.refusalOf(identity, client) && this.signedInWithin(identity, ask)) {
      return { kind: 'signed_in', url: this.issue(ask, client, identity), clientId: client.id };
    }
    this.prune();
    // Never refused for being many (review): the address's oldest make room; when the table is full, the oldest of the
    // address that holds the most.
    const ownerKey = pendingBucket(owner);
    const mine = this.byOwner.get(ownerKey);
    while (mine && mine.length >= MAX_PENDING_PER_CLIENT) {
      const oldest = mine[0]!;
      this.dropRequest(oldest);
      // An ID the table no longer has leaves the list too, so this always moves on.
      if (mine[0] === oldest) mine.shift();
    }
    if (this.requests.size >= MAX_PENDING) this.evictFromLargest();
    const requestId = `oa_${randomBytes(16).toString('hex')}`;
    const binding = randomBytes(32).toString('base64url');
    this.requests.set(requestId, { ...ask, owner: ownerKey, bindingHash: this.digest('binding', `${requestId}\u0000${binding}`), expiresAt: now + REQUEST_MS });
    const list = this.byOwner.get(ownerKey);
    if (list) list.push(requestId);
    else this.byOwner.set(ownerKey, [requestId]);
    return { kind: 'consent', requestId, binding };
  }

  /** Makes room in a full table: the oldest request of the address that holds the most. */
  private evictFromLargest(): void {
    let largest: string[] | null = null;
    for (const list of this.byOwner.values()) if (!largest || list.length > largest.length) largest = list;
    const oldest = largest?.[0];
    if (oldest === undefined) return;
    this.dropRequest(oldest);
    if (largest![0] === oldest) largest!.shift();
  }

  private withParams(uri: string, params: Record<string, string>): string {
    const url = new URL(uri);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    return url.href;
  }

  /** The request of this browser (its cookie), or a refusal. */
  private requestOf(requestId: string, binding: string | null): { request: PendingRequest; client: StoredClient } {
    const request = REQUEST_ID.test(requestId) ? this.requests.get(requestId) : undefined;
    const bound = !!request && !!binding && timingSafeEqual(Buffer.from(request.bindingHash), Buffer.from(this.digest('binding', `${requestId}\u0000${binding}`)));
    if (!request || !bound || request.expiresAt <= this.now()) throw new OidcRequestError('no_request');
    const client = this.o.clients.enabled(request.clientId);
    // The client was turned off or its redirect URI removed meanwhile: nothing goes back.
    if (!client || !client.redirectUris.includes(request.redirectUri)) {
      this.dropRequest(requestId);
      throw new OidcRequestError('no_request');
    }
    return { request, client };
  }

  private refusalOf(identity: SessionIdentity, client: StoredClient): OidcRefusal | null {
    if (identity.temporaryStaff || identity.discordUserId.startsWith('staff:')) return 'temporary_staff';
    if (client.roles === 'site' && !this.o.siteRoles.roleOf(identity.discordUserId)) return 'no_role';
    if (!identity.mfaEnrolled) return 'mfa_not_enrolled';
    return null;
  }

  /**
   * The second factor this session counts for the request: typed on it (`mfaAt`), or, unless the client asked for a new
   * sign-in (prompt=login), a password sign-in on a remembered browser (`mfaDeviceAt`, 委員長 2026-12-17「通したものと
   * みなしましょう」). The later of the two; its method is null when the browser was remembered before methods were kept.
   */
  private secondFactorOf(identity: SessionIdentity, request: RequestAsk): { at: number; method: MfaMethod | null } | null {
    const typed = identity.mfaAt !== null && identity.mfaMethod !== null ? { at: identity.mfaAt, method: identity.mfaMethod } : null;
    const device = !request.fresh && identity.mfaDeviceAt !== null ? { at: identity.mfaDeviceAt, method: identity.mfaDeviceMethod } : null;
    if (typed && device) return device.at > typed.at ? device : typed;
    return typed ?? device;
  }

  private freshness(identity: SessionIdentity, request: RequestAsk): { password: boolean; mfa: boolean } {
    const since = request.fresh ? request.createdAt : this.now() - request.windowSeconds * 1000;
    const factor = this.secondFactorOf(identity, request);
    return {
      password: identity.passwordAt > 0 && identity.passwordAt >= since,
      mfa: factor !== null && factor.at >= since,
    };
  }

  /** The password and the second factor were both passed within the request's window. */
  private signedInWithin(identity: SessionIdentity, request: RequestAsk): boolean {
    const fresh = this.freshness(identity, request);
    return fresh.password && fresh.mfa;
  }

  /** What the consent page shows for this member. */
  view(requestId: string, binding: string | null, identity: SessionIdentity): OidcRequestView {
    const { request, client } = this.requestOf(requestId, binding);
    const fresh = this.freshness(identity, request);
    return {
      clientName: client.name,
      returnHost: new URL(request.redirectUri).host,
      role: client.roles === 'site' ? this.o.siteRoles.roleOf(identity.discordUserId) : null,
      refused: this.refusalOf(identity, client),
      needsPassword: !fresh.password,
      needsMfa: !fresh.mfa,
      windowMinutes: request.fresh ? 0 : Math.floor(request.windowSeconds / 60),
      sessionWindow: !request.fresh && request.windowSeconds >= this.sessionSeconds,
      expiresInSeconds: Math.max(0, Math.floor((request.expiresAt - this.now()) / 1000)),
    };
  }

  /**
   * The member lets the client in: checked again here (the page's view is advice only). Returns the redirect with the
   * code; the request ends.
   */
  approve(requestId: string, binding: string | null, identity: SessionIdentity): { redirect: string; clientId: string } {
    const { request, client } = this.requestOf(requestId, binding);
    if (this.refusalOf(identity, client)) throw new OidcRequestError('refused', client.id);
    if (!this.signedInWithin(identity, request)) throw new OidcRequestError('stale');
    this.dropRequest(requestId);
    return { redirect: this.issue(request, client, identity), clientId: client.id };
  }

  /**
   * A code for the request, kept 60 seconds; the redirect back to the client with it. Callers checked the member first
   * (refusalOf, signedInWithin): the approval on the consent page, or the page left out.
   */
  private issue(request: RequestAsk, client: StoredClient, identity: SessionIdentity): string {
    const factor = this.secondFactorOf(identity, request);
    if (!factor) throw new OidcRequestError('stale');
    const role = client.roles === 'site' ? this.o.siteRoles.roleOf(identity.discordUserId) : null;
    const name = this.o.nameOf(identity);
    const claims: Record<string, unknown> = {
      sub: this.o.secrets.subjectOf(client.id, identity.discordUserId),
      auth_time: Math.floor(Math.min(identity.passwordAt, factor.at) / 1000),
      nonce: request.nonce,
      // A browser remembered before its method was kept names none: the second factor still, without its kind.
      amr: factor.method ? ['pwd', factor.method, 'mfa'] : ['pwd', 'mfa'],
      // The roster's name (§2.1: WGE shows it), whatever the scopes asked. Without one, none (review): a student ID would
      // be the same at every client and undo the per-client subject.
      ...(name ? { name } : {}),
      ...(role ? { [client.roleClaim]: [client.roleValues[role]] } : {}),
    };
    const code = randomBytes(32).toString('base64url');
    this.prune();
    if (this.codes.size >= MAX_CODES) {
      const oldest = this.codes.keys().next().value;
      if (oldest !== undefined) this.codes.delete(oldest);
    }
    this.codes.set(this.digest('code', code), { clientId: client.id, redirectUri: request.redirectUri, codeChallenge: request.codeChallenge, claims, scope: request.scopes.join(' '), expiresAt: this.now() + CODE_MS });
    return this.withParams(request.redirectUri, { code, state: request.state, iss: this.o.issuer });
  }

  /** The member goes back without signing in (or is refused): access_denied to the client. */
  deny(requestId: string, binding: string | null): { redirect: string } {
    const { request } = this.requestOf(requestId, binding);
    this.dropRequest(requestId);
    return { redirect: this.withParams(request.redirectUri, { error: 'access_denied', error_description: 'The member did not sign in, or may not use this site.', state: request.state, iss: this.o.issuer }) };
  }

  /** The client's Basic credentials (RFC 6749 §2.3.1: each part form-encoded), or null. */
  private basicClient(authorization: string | undefined): { id: string; secret: string } | null {
    const match = /^Basic ([A-Za-z0-9+/=]{1,1024})$/.exec(authorization ?? '');
    if (!match) return null;
    const text = Buffer.from(match[1]!, 'base64').toString('utf8');
    const colon = text.indexOf(':');
    if (colon < 0) return null;
    try {
      const decode = (v: string) => decodeURIComponent(v.replace(/\+/g, ' '));
      return { id: decode(text.slice(0, colon)), secret: decode(text.slice(colon + 1)) };
    } catch {
      return null;
    }
  }

  /** The token endpoint: an authorization code for an ID token and a short access token (for userinfo only). */
  token(form: URLSearchParams, authorization: string | undefined): TokenAnswer {
    const fail = (status: number, error: string, description: string, challenge?: string): TokenAnswer => ({ status, body: { error, error_description: description }, ...(challenge ? { challenge } : {}) });
    const creds = this.basicClient(authorization);
    const client = creds ? this.o.clients.enabled(creds.id) : null;
    // The secret is compared whatever the client (the same work for an unknown one).
    const secretOk = creds ? this.o.secrets.clientSecretMatches(creds.id, creds.secret) : false;
    if (!creds || !client || !secretOk) return fail(401, 'invalid_client', 'The client could not be authenticated (client_secret_basic).', 'Basic realm="oidc"');
    for (const [name] of form) if (form.getAll(name).length > 1) return fail(400, 'invalid_request', `${name} is given more than once.`);
    if (form.has('client_secret')) return fail(400, 'invalid_request', 'Send the client secret in the Authorization header only.');
    if (form.get('client_id') !== null && form.get('client_id') !== client.id) return fail(400, 'invalid_request', 'client_id does not match the authenticated client.');
    if (form.get('grant_type') !== 'authorization_code') return fail(400, 'unsupported_grant_type', 'Only authorization_code is supported.');
    const code = form.get('code') ?? '';
    const key = this.digest('code', code);
    this.prune();
    const used = this.usedCodes.get(key);
    if (used) {
      // A code presented twice: the second is refused, and what the first gave ends (RFC 6749 §4.1.2).
      if (used.tokenHash) this.tokens.delete(used.tokenHash);
      return fail(400, 'invalid_grant', 'The code was used already.');
    }
    const issued = this.codes.get(key);
    // Gone at its first presentation, right or wrong: a stolen code cannot be tried with many verifiers.
    this.codes.delete(key);
    if (!issued || issued.expiresAt <= this.now()) return fail(400, 'invalid_grant', 'The code is unknown or expired.');
    const record = { tokenHash: null as string | null, until: this.now() + REQUEST_MS };
    this.usedCodes.set(key, record);
    if (issued.clientId !== client.id) return fail(400, 'invalid_grant', 'The code was issued to another client.');
    if (form.get('redirect_uri') !== issued.redirectUri) return fail(400, 'invalid_grant', 'redirect_uri does not match the authorization request.');
    const verifier = form.get('code_verifier') ?? '';
    const expected = createHash('sha256').update(verifier, 'ascii').digest('base64url');
    if (!VERIFIER.test(verifier) || expected.length !== issued.codeChallenge.length || !timingSafeEqual(Buffer.from(expected), Buffer.from(issued.codeChallenge))) {
      return fail(400, 'invalid_grant', 'The PKCE code_verifier does not match.');
    }
    const iat = Math.floor(this.now() / 1000);
    const idToken = signJwt({ iss: this.o.issuer, aud: client.id, iat, exp: iat + TOKEN_SECONDS, ...issued.claims }, this.o.secrets.active);
    const accessToken = randomBytes(32).toString('base64url');
    const tokenHash = this.digest('token', accessToken);
    record.tokenHash = tokenHash;
    // userinfo answers who the member is, not how they signed in.
    const userinfo = Object.fromEntries(Object.entries(issued.claims).filter(([k]) => k !== 'nonce' && k !== 'auth_time' && k !== 'amr'));
    this.tokens.set(tokenHash, { clientId: client.id, claims: userinfo, expiresAt: this.now() + TOKEN_SECONDS * 1000 });
    return { status: 200, body: { access_token: accessToken, token_type: 'Bearer', expires_in: TOKEN_SECONDS, id_token: idToken, scope: issued.scope } };
  }

  /** The userinfo endpoint (Bearer access token from the token endpoint). */
  userinfo(authorization: string | undefined): TokenAnswer {
    const match = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(authorization ?? '');
    const token = match ? this.tokens.get(this.digest('token', match[1]!)) : undefined;
    if (!token || token.expiresAt <= this.now()) return { status: 401, body: { error: 'invalid_token' }, challenge: 'Bearer error="invalid_token"' };
    return { status: 200, body: { ...token.claims } };
  }
}
