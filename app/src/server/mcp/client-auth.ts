import { createHash, createPublicKey, timingSafeEqual, verify, constants, type JsonWebKey, type KeyObject } from 'node:crypto';
import { isMlDsaAlg, ML_DSA, mlDsaAvailable, mlDsaPublicKey, verifyMlDsa } from '../ml-dsa.js';
import type { ClientDocumentFetch } from './client-metadata.js';

// How an assistant proves it is itself at the token endpoint (2026-12-18, ../../../docs/mcp.md §3), beyond the
// public clients of PKCE alone:
// - private_key_jwt (RFC 7523 §2.2, OpenID Connect Core §9): a JWS the client signs with a key of its own, published
//   in its metadata document (`jwks`) or at a `jwks_uri` on the document's host. ChatGPT names itself so.
// - a client secret given once by the registration endpoint (registrations.ts), sent in the Basic header or the form.
//
// The JWS is checked by hand with node:crypto (no library): one algorithm, the one the client's document names (one of
// JWS_ALGS); the key chosen by `kid` among the client's keys of that kind (all of them when none of them has a kid);
// iss = sub = client_id; aud this issuer or its token endpoint; a short life (exp within ASSERTION_MAX_MS, a minute of
// clock skew either way); a jti never seen before for that client while the assertion lives. Its ID is noted only once
// the signature holds.
//
// Keys at a jwks_uri are read like a metadata document (the same fetch: https, public addresses, no redirects, 5
// seconds, 64 KB) and kept an hour; a kid not among them reads them again, once a minute at most per address.

const ALL_JWS_ALGS = ['ML-DSA-87', 'ML-DSA-65', 'ES384', 'PS256', 'RS256', 'ES256'] as const;
export type JwsAlg = (typeof ALL_JWS_ALGS)[number];
/**
 * What this server checks, as its metadata lists it: the strongest first (2026-12-31, docs/post-quantum.md at the
 * repository's root). RS256, PS256 and ES256 stay for the assistants of today (ChatGPT). ML-DSA only where this Node
 * can check it.
 */
export const JWS_ALGS: readonly JwsAlg[] = ALL_JWS_ALGS.filter((alg) => mlDsaAvailable || !isMlDsaAlg(alg));
export const isJwsAlg = (v: unknown): v is JwsAlg => (JWS_ALGS as readonly unknown[]).includes(v);
export const JWT_BEARER = 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer';

/** A public signing key of a client, as its JWKS gives it (RSA; EC on P-384 or P-256; ML-DSA, RFC 9964's AKP). */
export interface PublicJwk {
  kty: 'RSA' | 'EC' | 'AKP';
  kid?: string;
  alg?: string;
  n?: string;
  e?: string;
  crv?: string;
  x?: string;
  y?: string;
  pub?: string;
}

const CLOCK_SKEW_MS = 60_000;
/** An assertion may not live longer than this from now. */
export const ASSERTION_MAX_MS = 10 * 60_000;
/** Room for ML-DSA-87: its signature alone is 6170 characters (8192 before 2026-12-31). */
const ASSERTION_MAX_LENGTH = 16_384;
/** The body of a token request: the assertion beside the code, the way back and the rest. */
export const TOKEN_FORM_MAX_BYTES = 16_384;
const KEYS_MAX = 20;
const KID_MAX = 200;
const JTI_MAX = 256;
const RSA_MIN_BITS = 2048;
const B64URL = /^[A-Za-z0-9_-]+$/;
const JWKS_FRESH_MS = 3_600_000;
const JWKS_STALE_MS = 86_400_000;
/** A JWKS address is read again at most this often (a kid it does not have, or a failure). */
export const JWKS_REFETCH_MS = 60_000;
const JWKS_MAX_CACHED = 50;

/** The curve of each ECDSA algorithm: JOSE's name, Node's, the hash and the signature's length (r‖s, RFC 7518 §3.4). */
const EC_ALGS = {
  ES256: { crv: 'P-256', node: 'prime256v1', hash: 'sha256', signatureBytes: 64 },
  ES384: { crv: 'P-384', node: 'secp384r1', hash: 'sha384', signatureBytes: 96 },
} as const;
const EC_CURVES: readonly unknown[] = Object.values(EC_ALGS).map((c) => c.crv);

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const b64 = (v: unknown, max = 2048): v is string => typeof v === 'string' && v.length > 0 && v.length <= max && B64URL.test(v);
/** Whether this is a public key of the algorithm's exact length. */
const isMlDsaPub = (v: unknown, alg: keyof typeof ML_DSA): v is string => b64(v, 4096) && Buffer.from(v, 'base64url').length === ML_DSA[alg].publicKeyBytes;

/**
 * The usable public signing keys of a JWKS, or null when it is no JWKS. Keys for encryption, keys with private parts,
 * and keys of other kinds are left out (never used).
 */
export function parseJwks(raw: unknown): PublicJwk[] | null {
  if (!isObject(raw) || !Array.isArray(raw.keys) || raw.keys.length > KEYS_MAX) return null;
  const keys: PublicJwk[] = [];
  for (const k of raw.keys) {
    if (!isObject(k)) continue;
    if (k.use !== undefined && k.use !== 'sig') continue;
    if (k.key_ops !== undefined && !(Array.isArray(k.key_ops) && k.key_ops.includes('verify'))) continue;
    // A published private key is no key to trust.
    if (['d', 'p', 'q', 'dp', 'dq', 'qi', 'k', 'priv'].some((part) => k[part] !== undefined)) continue;
    if (k.kid !== undefined && (typeof k.kid !== 'string' || k.kid.length === 0 || k.kid.length > KID_MAX)) continue;
    if (k.alg !== undefined && typeof k.alg !== 'string') continue;
    const common = { ...(typeof k.kid === 'string' ? { kid: k.kid } : {}), ...(typeof k.alg === 'string' ? { alg: k.alg } : {}) };
    if (k.kty === 'RSA' && b64(k.n) && b64(k.e)) keys.push({ kty: 'RSA', n: k.n, e: k.e, ...common });
    else if (k.kty === 'EC' && typeof k.crv === 'string' && EC_CURVES.includes(k.crv) && b64(k.x) && b64(k.y)) keys.push({ kty: 'EC', crv: k.crv, x: k.x, y: k.y, ...common });
    // An AKP key must name its algorithm (RFC 9964 §3), and be as long as that one's keys are.
    else if (k.kty === 'AKP' && isMlDsaAlg(k.alg) && isMlDsaPub(k.pub, k.alg)) keys.push({ kty: 'AKP', pub: k.pub, ...common });
  }
  return keys;
}

/**
 * Whether a key is one for this algorithm: RSA for RS256 and PS256, EC on its curve for ES256 and ES384, AKP for ML-DSA
 * (which must name the algorithm itself), and no other `alg` named.
 */
function suits(key: PublicJwk, alg: JwsAlg): boolean {
  if (key.alg !== undefined && key.alg !== alg) return false;
  if (isMlDsaAlg(alg)) return key.kty === 'AKP' && key.alg === alg;
  if (alg === 'ES256' || alg === 'ES384') return key.kty === 'EC' && key.crv === EC_ALGS[alg].crv;
  return key.kty === 'RSA';
}

/** The key as node:crypto's, or null when it cannot be one or is too weak (RSA under 2048 bits). */
function keyObject(key: PublicJwk): KeyObject | null {
  try {
    if (key.kty === 'AKP') return isMlDsaAlg(key.alg) ? mlDsaPublicKey(key.alg, Buffer.from(key.pub ?? '', 'base64url')) : null;
    const jwk: JsonWebKey = key.kty === 'RSA' ? { kty: 'RSA', n: key.n, e: key.e } : { kty: 'EC', crv: key.crv, x: key.x, y: key.y };
    const k = createPublicKey({ key: jwk, format: 'jwk' });
    if (key.kty === 'RSA') return k.asymmetricKeyType === 'rsa' && (k.asymmetricKeyDetails?.modulusLength ?? 0) >= RSA_MIN_BITS ? k : null;
    return k.asymmetricKeyType === 'ec' && Object.values(EC_ALGS).some((c) => c.crv === key.crv && c.node === k.asymmetricKeyDetails?.namedCurve) ? k : null;
  } catch {
    return null;
  }
}

function signatureHolds(alg: JwsAlg, key: KeyObject, data: Buffer, signature: Buffer): boolean {
  try {
    if (alg === 'RS256') return verify('sha256', data, { key, padding: constants.RSA_PKCS1_PADDING }, signature);
    if (alg === 'PS256') return verify('sha256', data, { key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 }, signature);
    if (isMlDsaAlg(alg)) return verifyMlDsa(alg, data, key, signature);
    return signature.length === EC_ALGS[alg].signatureBytes && verify(EC_ALGS[alg].hash, data, { key, dsaEncoding: 'ieee-p1363' }, signature);
  } catch {
    return false;
  }
}

function decodePart(part: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
    return isObject(value) ? value : null;
  } catch {
    return null;
  }
}

/** The `iss` an assertion claims, unchecked: only to know which client to look up when the form names none. */
export function claimedIssuer(assertion: string): string | null {
  const parts = assertion.length <= ASSERTION_MAX_LENGTH ? assertion.split('.') : [];
  if (parts.length !== 3 || !B64URL.test(parts[1] ?? '')) return null;
  const iss = decodePart(parts[1]!)?.iss;
  return typeof iss === 'string' && iss.length <= 512 ? iss : null;
}

/** The IDs of the assertions seen, each until its end: a second use is refused. Memory only, and bounded. */
export class AssertionReplay {
  private readonly seen = new Map<string, number>();

  constructor(private readonly max = 10_000) {}

  /** Notes an ID until `until`. `replayed`: seen already. `full`: no room (nothing is dropped before its end). */
  note(key: string, until: number, now: number): 'ok' | 'replayed' | 'full' {
    const known = this.seen.get(key);
    if (known !== undefined && known > now) return 'replayed';
    if (this.seen.size >= this.max) {
      for (const [k, end] of this.seen) if (end <= now) this.seen.delete(k);
      if (this.seen.size >= this.max) return 'full';
    }
    this.seen.set(key, until);
    return 'ok';
  }

  get size(): number {
    return this.seen.size;
  }
}

/** The keys published at a client's jwks_uri, read like its metadata document and kept an hour. */
export class JwksCache {
  private readonly cache = new Map<string, { keys: PublicJwk[]; at: number }>();
  /** When each address was last read (or tried). */
  private readonly attempted = new Map<string, number>();
  private readonly running = new Map<string, Promise<PublicJwk[]>>();

  constructor(private readonly o: { fetch: ClientDocumentFetch; now: () => number }) {}

  /**
   * The keys at `uri`. Read again when an hour old, or when `kid` is not among them; never more than once a minute.
   * While the address cannot be read, the keys read before are used for a day.
   */
  async keys(uri: string, kid: string | null): Promise<PublicJwk[]> {
    const now = this.o.now();
    const cached = this.cache.get(uri);
    // A set whose keys have no kid at all names none: a kid asked for is no reason to read it again (verifyClientAssertion
    // tries all of them then). An empty set is no such set: it is read again (once a minute at most).
    const known = !!cached && (kid === null || (cached.keys.length > 0 && cached.keys.every((k) => k.kid === undefined)) || cached.keys.some((k) => k.kid === kid));
    if (cached && known && now - cached.at < JWKS_FRESH_MS) return cached.keys;
    const last = this.attempted.get(uri);
    if (last !== undefined && now - last < JWKS_REFETCH_MS) return cached && now - cached.at < JWKS_STALE_MS ? cached.keys : [];
    const running = this.running.get(uri);
    if (running) return running;
    const read = this.read(uri, cached ?? null).finally(() => this.running.delete(uri));
    this.running.set(uri, read);
    return read;
  }

  private async read(uri: string, cached: { keys: PublicJwk[]; at: number } | null): Promise<PublicJwk[]> {
    let url: URL;
    try {
      url = new URL(uri);
    } catch {
      return [];
    }
    if (this.attempted.size >= JWKS_MAX_CACHED) this.attempted.clear();
    this.attempted.set(uri, this.o.now());
    const raw: unknown = await this.o.fetch(url).catch(() => null);
    const now = this.o.now();
    if (raw === null || raw === undefined) return cached && now - cached.at < JWKS_STALE_MS ? cached.keys : [];
    const keys = parseJwks(raw);
    // A set read and not accepted is never covered by an older one.
    this.cache.delete(uri);
    if (!keys) return [];
    if (this.cache.size >= JWKS_MAX_CACHED) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    this.cache.set(uri, { keys, at: now });
    return keys;
  }
}

export type AssertionFailure = 'malformed' | 'alg' | 'key' | 'signature' | 'issuer' | 'audience' | 'expired' | 'too_long' | 'not_yet' | 'jti' | 'replayed' | 'busy';

/**
 * Checks a client assertion (private_key_jwt). Null when it holds; else why not (for tests and the log: the client is
 * told only invalid_client). `keys(kid)` gives the client's keys, reading its jwks_uri again for a kid not known.
 */
export async function verifyClientAssertion(o: {
  assertion: string;
  clientId: string;
  alg: JwsAlg;
  audiences: readonly string[];
  keys: (kid: string | null) => Promise<PublicJwk[]>;
  replay: AssertionReplay;
  now: number;
}): Promise<AssertionFailure | null> {
  const parts = o.assertion.length <= ASSERTION_MAX_LENGTH ? o.assertion.split('.') : [];
  if (parts.length !== 3 || parts.some((p) => !B64URL.test(p))) return 'malformed';
  const header = decodePart(parts[0]!);
  const claims = decodePart(parts[1]!);
  if (!header || !claims) return 'malformed';
  // One algorithm: the one the client's document names. Extensions this server does not know are refused.
  if (header.alg !== o.alg) return 'alg';
  if (header.crit !== undefined) return 'malformed';
  if (header.kid !== undefined && (typeof header.kid !== 'string' || header.kid.length === 0 || header.kid.length > KID_MAX)) return 'malformed';
  const kid = typeof header.kid === 'string' ? header.kid : null;
  // The key named by kid. When no key of this kind has a kid (a JWKS may leave it out), the kid names none of them: all
  // of that kind are tried. A key given in the header itself (jwk, jku, x5c, x5u) is never looked at.
  const suitable = (await o.keys(kid)).filter((k) => suits(k, o.alg));
  const named = kid !== null && suitable.some((k) => k.kid !== undefined);
  const candidates = (named ? suitable.filter((k) => k.kid === kid) : suitable).slice(0, KEYS_MAX);
  if (candidates.length === 0) return 'key';
  const data = Buffer.from(`${parts[0]}.${parts[1]}`, 'ascii');
  const signature = Buffer.from(parts[2]!, 'base64url');
  const holds = candidates.some((k) => {
    const key = keyObject(k);
    return !!key && signatureHolds(o.alg, key, data, signature);
  });
  if (!holds) return 'signature';

  if (claims.iss !== o.clientId || claims.sub !== o.clientId) return 'issuer';
  const aud = claims.aud;
  const audiences = typeof aud === 'string' ? [aud] : Array.isArray(aud) ? aud.filter((a): a is string => typeof a === 'string') : [];
  if (!audiences.some((a) => o.audiences.includes(a))) return 'audience';
  const time = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v * 1000 : null);
  const exp = time(claims.exp);
  if (exp === null || exp <= o.now - CLOCK_SKEW_MS) return 'expired';
  if (exp > o.now + ASSERTION_MAX_MS + CLOCK_SKEW_MS) return 'too_long';
  for (const name of ['nbf', 'iat'] as const) {
    if (claims[name] === undefined) continue;
    const at = time(claims[name]);
    if (at === null || at > o.now + CLOCK_SKEW_MS) return 'not_yet';
  }
  const jti = claims.jti;
  if (typeof jti !== 'string' || jti.length === 0 || jti.length > JTI_MAX) return 'jti';
  const noted = o.replay.note(`${o.clientId}\u0000${jti}`, Math.max(exp, o.now) + CLOCK_SKEW_MS, o.now);
  if (noted === 'replayed') return 'replayed';
  if (noted === 'full') return 'busy';
  return null;
}

/** A client secret's digest as kept (the secret is 32 random bytes: SHA-256 is enough to find it and nothing to guess from). */
export const secretDigest = (secret: string): string => createHash('sha256').update(secret, 'utf8').digest('hex');

/** Whether a secret is the one of this digest, in constant time. */
export function secretMatches(secret: string, digest: string): boolean {
  const given = Buffer.from(secretDigest(secret), 'hex');
  const kept = Buffer.from(digest, 'hex');
  return given.length === 32 && kept.length === 32 && timingSafeEqual(given, kept);
}

/**
 * The Basic credentials of a token request (RFC 6749 §2.3.1: each part form-encoded before base64). Undefined without
 * a Basic header; null for one that cannot be read.
 */
export function basicCredentials(header: string | undefined): { id: string; secret: string } | null | undefined {
  if (header === undefined || !/^basic /i.test(header)) return undefined;
  const encoded = header.slice(6).trim();
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded) || encoded.length > 1024) return null;
  const text = Buffer.from(encoded, 'base64').toString('utf8');
  const colon = text.indexOf(':');
  if (colon <= 0) return null;
  try {
    const decode = (v: string) => decodeURIComponent(v.replace(/\+/g, ' '));
    return { id: decode(text.slice(0, colon)), secret: decode(text.slice(colon + 1)) };
  } catch {
    return null;
  }
}
