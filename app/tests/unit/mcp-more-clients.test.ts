import { constants, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AssertionReplay, JWS_ALGS, JwksCache, JWKS_REFETCH_MS, basicCredentials, parseJwks, secretMatches, verifyClientAssertion, type JwsAlg, type PublicJwk } from '../../src/server/mcp/client-auth.js';
import { ClientDirectory, parseClientDocument } from '../../src/server/mcp/client-metadata.js';
import { ML_DSA, mlDsaAvailable } from '../../src/server/ml-dsa.js';
import { isRedirectPrefix, validateMcpConfig } from '../../src/server/mcp/config.js';
import { McpConnections } from '../../src/server/mcp/connections.js';
import { ClientRegistry, MCP_CLIENTS_FILE, NEVER_USED_MS, UNUSED_MS, registrableRedirect } from '../../src/server/mcp/registrations.js';

// The assistants beyond the public clients of a metadata document (2026-12-18): a client that signs an assertion with
// its own key (private_key_jwt, ChatGPT), the registration endpoint narrowed to Google's ways back (Gemini), and the
// connections that keep their refresh token. Synthetic keys, names and addresses only.

const ID = 'https://assistant.example.invalid/oauth/client.json';
const JWKS_URI = 'https://assistant.example.invalid/oauth/jwks.json';
const ISSUER = 'https://app.example.invalid/mcp-auth';
const TOKEN_ENDPOINT = `${ISSUER}/token`;
const GOOGLE = [
  'https://oauth-redirect.googleusercontent.com/r/',
  'https://oauth-redirect.googleusercontent.com/a/',
  'https://oauth-redirect-sandbox.googleusercontent.com/r/',
  'https://oauth-redirect-sandbox.googleusercontent.com/a/',
  'https://oauth-redirect-test.googleusercontent.com/r/',
  'https://oauth-redirect-test.googleusercontent.com/a/',
];
const BACK = 'https://oauth-redirect.googleusercontent.com/r/synthetic-project';
/** Longer than the grace of a replaced refresh token. */
const REFRESH_GRACE_AND_MORE = 2 * 60_000;

interface Pair {
  privateKey: KeyObject;
  jwk: PublicJwk;
}
const pair = (type: 'rsa' | 'ec' | 'ec384' | 'ml-dsa-65' | 'ml-dsa-87', kid: string, bits = 2048): Pair => {
  const { privateKey, publicKey } =
    type === 'rsa'
      ? generateKeyPairSync('rsa', { modulusLength: bits })
      : type === 'ec' || type === 'ec384'
        ? generateKeyPairSync('ec', { namedCurve: type === 'ec' ? 'P-256' : 'P-384' })
        : generateKeyPairSync(type as 'ed25519'); // ML-DSA: not in the types of Node 22
  return { privateKey, jwk: { ...(publicKey.export({ format: 'jwk' }) as PublicJwk), kid } };
};
const RSA = pair('rsa', 'rsa-2026-12');
const RSA_OTHER = pair('rsa', 'rsa-2026-12');
const RSA_NEXT = pair('rsa', 'rsa-2027-01');
const EC = pair('ec', 'ec-2026-12');
const EC384 = pair('ec384', 'ec384-2026-12');

/** A compact JWS, signed as `alg` says (the header may claim another alg). */
function jws(alg: JwsAlg, key: KeyObject, claims: Record<string, unknown>, header: Record<string, unknown> = {}): string {
  const h = Buffer.from(JSON.stringify({ alg, typ: 'JWT', ...header })).toString('base64url');
  const p = Buffer.from(JSON.stringify(claims)).toString('base64url');
  const data = Buffer.from(`${h}.${p}`);
  const signature =
    alg === 'RS256'
      ? sign('sha256', data, { key, padding: constants.RSA_PKCS1_PADDING })
      : alg === 'PS256'
        ? sign('sha256', data, { key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 })
        : sign(alg === 'ES256' ? 'sha256' : alg === 'ES384' ? 'sha384' : null, data, { key, dsaEncoding: 'ieee-p1363' });
  return `${h}.${p}.${signature.toString('base64url')}`;
}

let jtiCount = 0;
const claimsAt = (now: number, more: Record<string, unknown> = {}) => ({ iss: ID, sub: ID, aud: TOKEN_ENDPOINT, iat: Math.floor(now / 1000), exp: Math.floor(now / 1000) + 300, jti: `jti-${(jtiCount += 1)}`, ...more });

describe('a client assertion (private_key_jwt)', () => {
  const now = 1_760_000_000_000;
  const check = (assertion: string, o: { alg?: JwsAlg; keys?: PublicJwk[]; replay?: AssertionReplay; at?: number; clientId?: string } = {}) =>
    verifyClientAssertion({ assertion, clientId: o.clientId ?? ID, alg: o.alg ?? 'RS256', audiences: [ISSUER, TOKEN_ENDPOINT], keys: async () => o.keys ?? [RSA.jwk, EC.jwk], replay: o.replay ?? new AssertionReplay(), now: o.at ?? now });

  it('holds for RS256, PS256 and ES256 signed with the client\'s key, named by kid', async () => {
    expect(await check(jws('RS256', RSA.privateKey, claimsAt(now), { kid: RSA.jwk.kid }))).toBeNull();
    expect(await check(jws('PS256', RSA.privateKey, claimsAt(now), { kid: RSA.jwk.kid }), { alg: 'PS256' })).toBeNull();
    expect(await check(jws('ES256', EC.privateKey, claimsAt(now), { kid: EC.jwk.kid }), { alg: 'ES256' })).toBeNull();
    // Without a kid, the keys of the right kind are tried.
    expect(await check(jws('RS256', RSA.privateKey, claimsAt(now)))).toBeNull();
    // The audience may be the issuer, or a list holding the token endpoint.
    expect(await check(jws('RS256', RSA.privateKey, claimsAt(now, { aud: ISSUER })))).toBeNull();
    expect(await check(jws('RS256', RSA.privateKey, claimsAt(now, { aud: ['https://other.example.invalid', TOKEN_ENDPOINT] })))).toBeNull();
    // A minute of clock skew either way.
    expect(await check(jws('RS256', RSA.privateKey, claimsAt(now, { exp: Math.floor(now / 1000) - 30, iat: Math.floor(now / 1000) + 30 })))).toBeNull();
  });

  it('keeps to the one algorithm of the client and to keys of its kind', async () => {
    // The header names another algorithm than the document's, even one the server knows.
    expect(await check(jws('PS256', RSA.privateKey, claimsAt(now)))).toBe('alg');
    expect(await check(jws('RS256', RSA.privateKey, claimsAt(now), { alg: 'none' }))).toBe('alg');
    expect(await check(jws('RS256', RSA.privateKey, claimsAt(now), { alg: 'HS256' }))).toBe('alg');
    // An EC key for RS256, an RSA key named for another algorithm, an unknown kid.
    expect(await check(jws('ES256', EC.privateKey, claimsAt(now), { alg: 'RS256', kid: EC.jwk.kid }))).toBe('key');
    expect(await check(jws('RS256', RSA.privateKey, claimsAt(now), { kid: RSA.jwk.kid }), { keys: [{ ...RSA.jwk, alg: 'PS256' }] })).toBe('key');
    expect(await check(jws('RS256', RSA.privateKey, claimsAt(now), { kid: 'unknown' }))).toBe('key');
    // Another key under the same kid, a weak key, a signature that was changed.
    expect(await check(jws('RS256', RSA_OTHER.privateKey, claimsAt(now), { kid: RSA.jwk.kid }))).toBe('signature');
    const weak = pair('rsa', 'weak', 1024);
    expect(await check(jws('RS256', weak.privateKey, claimsAt(now), { kid: 'weak' }), { keys: [weak.jwk] })).toBe('signature');
    const good = jws('ES256', EC.privateKey, claimsAt(now));
    expect(await check(`${good.slice(0, -4)}AAAA`, { alg: 'ES256' })).toBe('signature');
    // Extensions not understood, and what is not a JWS.
    expect(await check(jws('RS256', RSA.privateKey, claimsAt(now), { crit: ['exp'] }))).toBe('malformed');
    expect(await check('a.b')).toBe('malformed');
    expect(await check('a.b.c=')).toBe('malformed');
  });

  it('holds for ES384, and never for a P-256 key or a signature of ES256\'s length', async () => {
    const good = jws('ES384', EC384.privateKey, claimsAt(now), { kid: EC384.jwk.kid });
    expect(await check(good, { alg: 'ES384', keys: [EC.jwk, EC384.jwk] })).toBeNull();
    expect(await check(good, { alg: 'ES256', keys: [EC384.jwk] })).toBe('alg');
    // The kid of a P-256 key, and a P-384 key that says it is for ES256.
    expect(await check(jws('ES384', EC384.privateKey, claimsAt(now), { kid: EC.jwk.kid }), { alg: 'ES384', keys: [EC.jwk, EC384.jwk] })).toBe('key');
    expect(await check(good, { alg: 'ES384', keys: [{ ...EC384.jwk, alg: 'ES256' }] })).toBe('key');
    expect(await check(jws('ES256', EC384.privateKey, claimsAt(now), { alg: 'ES256' }), { alg: 'ES256', keys: [EC384.jwk] })).toBe('key');
    // P-256's coordinates under the name P-384.
    expect(await check(good, { alg: 'ES384', keys: [{ ...EC.jwk, crv: 'P-384', kid: EC384.jwk.kid }] })).toBe('signature');
    const [h, p, s] = good.split('.') as [string, string, string];
    expect(await check(`${h}.${p}.${Buffer.from(s, 'base64url').subarray(0, 64).toString('base64url')}`, { alg: 'ES384', keys: [EC384.jwk] })).toBe('signature');
  });

  it('lists what it checks from the strongest, and keeps those of today\'s assistants', () => {
    expect(JWS_ALGS).toEqual([...(mlDsaAvailable ? ['ML-DSA-87', 'ML-DSA-65'] : []), 'ES384', 'PS256', 'RS256', 'ES256']);
  });

  describe.runIf(mlDsaAvailable)('signed with ML-DSA (RFC 9964)', () => {
    const keyOf = (type: 'ml-dsa-65' | 'ml-dsa-87') => pair(type, `${type}-2026-12`);

    it.each([['ML-DSA-87', 'ml-dsa-87'], ['ML-DSA-65', 'ml-dsa-65']] as const)('holds for %s, with claims as long as may come', async (alg, type) => {
      const { privateKey, jwk } = keyOf(type);
      const keys = parseJwks({ keys: [RSA.jwk, jwk] })!;
      expect(keys[1]).toEqual({ kty: 'AKP', alg, kid: jwk.kid, pub: jwk.pub });
      const good = jws(alg, privateKey, claimsAt(now), { kid: jwk.kid });
      expect(await check(good, { alg, keys })).toBeNull();
      expect(await check(jws(alg, privateKey, claimsAt(now, { note: 'x'.repeat(2500) })), { alg, keys })).toBeNull();
      const [h, p, s] = good.split('.') as [string, string, string];
      const bytes = Buffer.from(s, 'base64url');
      for (const signature of [bytes.subarray(0, -1), Buffer.concat([bytes, Buffer.alloc(1)]), Buffer.from(bytes.map((b, i) => (i === 7 ? b ^ 1 : b)))]) expect(await check(`${h}.${p}.${signature.toString('base64url')}`, { alg, keys })).toBe('signature');
      expect(await check(jws(alg, keyOf(type).privateKey, claimsAt(now), { kid: jwk.kid }), { alg, keys })).toBe('signature');
    });

    it('takes no key whose `alg` is missing, another one or not of its length, and none with its private part', async () => {
      const big = keyOf('ml-dsa-87');
      const small = keyOf('ml-dsa-65');
      const without = Object.fromEntries(Object.entries(big.jwk).filter(([name]) => name !== 'alg'));
      const cut = Buffer.from(big.jwk.pub!, 'base64url').subarray(0, ML_DSA['ML-DSA-87'].publicKeyBytes - 1).toString('base64url');
      for (const bad of [without, { ...big.jwk, alg: 'ML-DSA-65' }, { ...small.jwk, alg: 'ML-DSA-87' }, { ...big.jwk, alg: 'RS256' }, { ...big.jwk, alg: 'ml-dsa-87' }, { ...big.jwk, kty: 'OKP' }, { ...big.jwk, pub: cut }, { ...big.jwk, pub: undefined }, { ...big.jwk, priv: 'A'.repeat(43) }]) expect(parseJwks({ keys: [bad] })).toEqual([]);
      // Were one kept all the same (keys given to the check directly), it is still refused.
      const good = jws('ML-DSA-87', big.privateKey, claimsAt(now), { kid: big.jwk.kid });
      expect(await check(good, { alg: 'ML-DSA-87', keys: [without as unknown as PublicJwk] })).toBe('key');
      expect(await check(good, { alg: 'ML-DSA-87', keys: [{ ...big.jwk, alg: 'ML-DSA-65' }] })).toBe('key');
      expect(await check(good, { alg: 'ML-DSA-87', keys: [{ ...small.jwk, alg: 'ML-DSA-87', kid: big.jwk.kid }] })).toBe('signature');
    });

    it('never lets the header choose: the document\'s algorithm alone', async () => {
      const big = keyOf('ml-dsa-87');
      const small = keyOf('ml-dsa-65');
      const keys = [RSA.jwk, EC.jwk, big.jwk, small.jwk];
      expect(await check(jws('ML-DSA-65', small.privateKey, claimsAt(now), { kid: small.jwk.kid }), { alg: 'ML-DSA-87', keys })).toBe('alg');
      expect(await check(jws('ES256', EC.privateKey, claimsAt(now), { kid: EC.jwk.kid }), { alg: 'ML-DSA-87', keys })).toBe('alg');
      expect(await check(jws('ML-DSA-87', big.privateKey, claimsAt(now), { kid: big.jwk.kid }), { alg: 'RS256', keys })).toBe('alg');
      // The smaller key's signature under the larger one's name.
      expect(await check(jws('ML-DSA-65', small.privateKey, claimsAt(now), { alg: 'ML-DSA-87', kid: small.jwk.kid }), { alg: 'ML-DSA-87', keys })).toBe('key');
      expect(await check(jws('ML-DSA-65', small.privateKey, claimsAt(now), { alg: 'ML-DSA-87', kid: big.jwk.kid }), { alg: 'ML-DSA-87', keys })).toBe('signature');
    });
  });

  it('wants the client as issuer and subject, this server as audience, and a short life', async () => {
    expect(await check(jws('RS256', RSA.privateKey, claimsAt(now, { iss: 'https://other.example.invalid/c.json' })))).toBe('issuer');
    expect(await check(jws('RS256', RSA.privateKey, claimsAt(now, { sub: 'someone' })))).toBe('issuer');
    expect(await check(jws('RS256', RSA.privateKey, claimsAt(now)), { clientId: 'https://assistant.example.invalid/oauth/other.json' })).toBe('issuer');
    expect(await check(jws('RS256', RSA.privateKey, claimsAt(now, { aud: 'https://other.example.invalid/mcp-auth/token' })))).toBe('audience');
    expect(await check(jws('RS256', RSA.privateKey, claimsAt(now, { aud: undefined })))).toBe('audience');
    expect(await check(jws('RS256', RSA.privateKey, claimsAt(now, { exp: Math.floor(now / 1000) - 61 })))).toBe('expired');
    expect(await check(jws('RS256', RSA.privateKey, claimsAt(now, { exp: undefined })))).toBe('expired');
    expect(await check(jws('RS256', RSA.privateKey, claimsAt(now, { exp: Math.floor(now / 1000) + 20 * 60 })))).toBe('too_long');
    expect(await check(jws('RS256', RSA.privateKey, claimsAt(now, { nbf: Math.floor(now / 1000) + 120 })))).toBe('not_yet');
    // Issued in the future (beyond the minute of skew).
    expect(await check(jws('RS256', RSA.privateKey, claimsAt(now, { iat: Math.floor(now / 1000) + 120 })))).toBe('not_yet');
    expect(await check(jws('RS256', RSA.privateKey, claimsAt(now, { iat: 'yesterday' })))).toBe('not_yet');
    expect(await check(jws('RS256', RSA.privateKey, claimsAt(now, { jti: undefined })))).toBe('jti');
  });

  it('never takes a key from the assertion itself (jwk, jku, x5c, x5u in its header)', async () => {
    const stranger = pair('rsa', RSA.jwk.kid!);
    const asked: (string | null)[] = [];
    const keys = async (kid: string | null) => {
      asked.push(kid);
      return [RSA.jwk];
    };
    const verifyWith = (assertion: string) => verifyClientAssertion({ assertion, clientId: ID, alg: 'RS256', audiences: [TOKEN_ENDPOINT], keys, replay: new AssertionReplay(), now });
    // Signed by the stranger, carrying the stranger's public key (and an address of keys): only the client's keys are tried.
    const header = { jwk: stranger.jwk, jku: 'https://evil.example.invalid/jwks.json', x5u: 'https://evil.example.invalid/cert.pem', x5c: ['AAAA'] };
    expect(await verifyWith(jws('RS256', stranger.privateKey, claimsAt(now), { kid: RSA.jwk.kid, ...header }))).toBe('signature');
    expect(await verifyWith(jws('RS256', stranger.privateKey, claimsAt(now), header))).toBe('signature');
    expect(await verifyWith(jws('RS256', stranger.privateKey, claimsAt(now), { ...header, kid: 'stranger' }))).toBe('key');
    // The client's own keys were asked for by kid, nothing else.
    expect(asked).toEqual([RSA.jwk.kid, null, 'stranger']);
  });

  it('tries every key of the kind when none of them has a kid, and only the one named when some have', async () => {
    const withoutKid = (j: PublicJwk) => Object.fromEntries(Object.entries(j).filter(([name]) => name !== 'kid')) as unknown as PublicJwk;
    const plain = withoutKid(RSA.jwk);
    const plainOther = withoutKid(RSA_OTHER.jwk);
    // The header names a kid the set does not use: every RSA key of the set is tried.
    expect(await check(jws('RS256', RSA.privateKey, claimsAt(now), { kid: 'any-kid' }), { keys: [plainOther, plain] })).toBeNull();
    expect(await check(jws('RS256', RSA_NEXT.privateKey, claimsAt(now), { kid: 'any-kid' }), { keys: [plainOther, plain] })).toBe('signature');
    // An EC key with a kid does not make the RSA keys "named": they have none.
    expect(await check(jws('RS256', RSA.privateKey, claimsAt(now), { kid: 'any-kid' }), { keys: [EC.jwk, plain] })).toBeNull();
    // Some RSA keys have a kid: only the one named is tried, a key without one is not.
    expect(await check(jws('RS256', RSA.privateKey, claimsAt(now), { kid: 'any-kid' }), { keys: [RSA_NEXT.jwk, plain] })).toBe('key');
    expect(await check(jws('RS256', RSA.privateKey, claimsAt(now), { kid: RSA.jwk.kid }), { keys: [RSA.jwk, plainOther] })).toBeNull();
    // The keys at a jwks_uri without kids are not read again for each kid asked (an hour, as any set).
    let at = now;
    const fetched: string[] = [];
    const cache = new JwksCache({
      now: () => at,
      fetch: async (url) => {
        fetched.push(url.href);
        return { keys: [plain] };
      },
    });
    for (let i = 0; i < 3; i += 1) {
      at += JWKS_REFETCH_MS;
      expect(await verifyClientAssertion({ assertion: jws('RS256', RSA.privateKey, claimsAt(at), { kid: `kid-${i}` }), clientId: ID, alg: 'RS256', audiences: [TOKEN_ENDPOINT], keys: (kid) => cache.keys(JWKS_URI, kid), replay: new AssertionReplay(), now: at })).toBeNull();
    }
    expect(fetched).toHaveLength(1);
    // An empty set (or one whose keys were all left out) is no set "without kids": read again a minute later.
    let published: unknown = { keys: [] };
    const emptyFirst = new JwksCache({ now: () => at, fetch: async () => published });
    const viaEmpty = (assertion: string) => verifyClientAssertion({ assertion, clientId: ID, alg: 'RS256', audiences: [TOKEN_ENDPOINT], keys: (kid) => emptyFirst.keys(JWKS_URI, kid), replay: new AssertionReplay(), now: at });
    expect(await viaEmpty(jws('RS256', RSA.privateKey, claimsAt(at), { kid: RSA.jwk.kid }))).toBe('key');
    published = { keys: [RSA.jwk] };
    at += JWKS_REFETCH_MS;
    expect(await viaEmpty(jws('RS256', RSA.privateKey, claimsAt(at), { kid: RSA.jwk.kid }))).toBeNull();
  });

  it('takes an assertion once, notes it only once its signature holds, and makes no room by forgetting', async () => {
    const replay = new AssertionReplay(2);
    const claims = claimsAt(now);
    // A forged one with the same jti first: not noted.
    expect(await check(jws('RS256', RSA_OTHER.privateKey, claims, { kid: RSA.jwk.kid }), { replay })).toBe('signature');
    const assertion = jws('RS256', RSA.privateKey, claims, { kid: RSA.jwk.kid });
    expect(await check(assertion, { replay })).toBeNull();
    expect(await check(assertion, { replay })).toBe('replayed');
    // The same jti of another client is that client's own.
    expect(await check(jws('RS256', RSA.privateKey, { ...claims, iss: 'https://assistant.example.invalid/oauth/b.json', sub: 'https://assistant.example.invalid/oauth/b.json' }), { replay, clientId: 'https://assistant.example.invalid/oauth/b.json' })).toBeNull();
    // Full: refused, nothing forgotten before its end; room again once they ended.
    expect(await check(jws('RS256', RSA.privateKey, claimsAt(now)), { replay })).toBe('busy');
    expect(await check(assertion, { replay })).toBe('replayed');
    expect(await check(jws('RS256', RSA.privateKey, claimsAt(now + 10 * 60_000)), { replay, at: now + 10 * 60_000 })).toBeNull();
  });

  it('reads the keys at jwks_uri an hour, and again for a kid it does not have, once a minute at most', async () => {
    let at = now;
    let published: unknown = { keys: [RSA.jwk] };
    const fetched: string[] = [];
    const cache = new JwksCache({
      now: () => at,
      fetch: async (url) => {
        fetched.push(url.href);
        return published;
      },
    });
    const keys = (kid: string | null) => cache.keys(JWKS_URI, kid);
    const verifyAt = (assertion: string) => verifyClientAssertion({ assertion, clientId: ID, alg: 'RS256', audiences: [TOKEN_ENDPOINT], keys, replay: new AssertionReplay(), now: at });
    expect(await verifyAt(jws('RS256', RSA.privateKey, claimsAt(at), { kid: RSA.jwk.kid }))).toBeNull();
    expect(await verifyAt(jws('RS256', RSA.privateKey, claimsAt(at), { kid: RSA.jwk.kid }))).toBeNull();
    expect(fetched).toHaveLength(1);
    // The client turned to a new key: its kid is not known, the set is read again (it was read under a minute ago: not yet).
    published = { keys: [RSA.jwk, RSA_NEXT.jwk] };
    const next = () => jws('RS256', RSA_NEXT.privateKey, claimsAt(at), { kid: RSA_NEXT.jwk.kid });
    expect(await verifyAt(next())).toBe('key');
    expect(fetched).toHaveLength(1);
    at += JWKS_REFETCH_MS;
    expect(await verifyAt(next())).toBeNull();
    expect(fetched).toHaveLength(2);
    // A kid nobody has: read again once a minute at most, however often it comes.
    for (let i = 0; i < 5; i += 1) expect(await verifyAt(jws('RS256', RSA.privateKey, claimsAt(at), { kid: 'nobody' }))).toBe('key');
    expect(fetched).toHaveLength(2);
    at += JWKS_REFETCH_MS;
    expect(await verifyAt(jws('RS256', RSA.privateKey, claimsAt(at), { kid: 'nobody' }))).toBe('key');
    expect(fetched).toHaveLength(3);
    // After an hour it is read again; the address down: the keys read before, for a day.
    at += 3_600_000;
    published = null;
    expect(await verifyAt(next())).toBeNull();
    expect(fetched).toHaveLength(4);
    at += 86_400_000;
    expect(await verifyAt(next())).toBe('key');
    // A set read and not accepted is never covered by an older one.
    at += JWKS_REFETCH_MS;
    published = { keys: [RSA_NEXT.jwk] };
    expect(await verifyAt(next())).toBeNull();
    at += 3_600_000;
    published = { keys: 'not a list' };
    expect(await verifyAt(next())).toBe('key');
  });

  it('leaves out keys for encryption, private keys and keys of other kinds', () => {
    expect(parseJwks({ keys: [RSA.jwk, { ...EC.jwk, use: 'enc' }, { ...RSA.jwk, d: 'AQAB' }, { kty: 'oct', k: 'c2VjcmV0' }, { kty: 'EC', crv: 'P-521', x: 'AQAB', y: 'AQAB' }, { kty: 'OKP', crv: 'Ed25519', x: 'AQAB' }, null, EC384.jwk] })).toEqual([RSA.jwk, EC384.jwk]);
    expect(parseJwks({ keys: Array.from({ length: 21 }, () => RSA.jwk) })).toBeNull();
    expect(parseJwks([RSA.jwk])).toBeNull();
  });
});

describe('a client document that signs its assertions (ChatGPT\'s shape)', () => {
  const url = new URL(ID);
  const doc = { client_id: ID, client_uri: 'https://assistant.example.invalid/', client_name: '合成 GPT', redirect_uris: ['https://assistant.example.invalid/connector/oauth/x1'], token_endpoint_auth_method: 'private_key_jwt', token_endpoint_auth_methods_supported: ['none', 'private_key_jwt'], token_endpoint_auth_signing_alg: 'RS256', jwks_uri: JWKS_URI, grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] };

  it('is accepted with a jwks_uri on its own host, or with its keys in the document', () => {
    expect(parseClientDocument(url, doc)).toMatchObject({ clientId: ID, auth: 'private_key_jwt', jwt: { alg: 'RS256', jwksUri: JWKS_URI, jwks: null } });
    // RS256 when the algorithm is left out.
    expect(parseClientDocument(url, { ...doc, token_endpoint_auth_signing_alg: undefined })?.jwt?.alg).toBe('RS256');
    expect(parseClientDocument(url, { ...doc, token_endpoint_auth_signing_alg: 'ES256' })?.jwt?.alg).toBe('ES256');
    expect(parseClientDocument(url, { ...doc, jwks_uri: undefined, jwks: { keys: [RSA.jwk] } })).toMatchObject({ auth: 'private_key_jwt', jwt: { jwksUri: null, jwks: [RSA.jwk] } });
    // A public client's document is as before.
    expect(parseClientDocument(url, { ...doc, token_endpoint_auth_method: 'none', jwks_uri: undefined })).toMatchObject({ auth: 'none' });
  });

  it('is refused with keys elsewhere, no keys, both, or an algorithm it does not allow', () => {
    for (const jwksUri of ['https://other.example.invalid/oauth/jwks.json', 'https://sub.assistant.example.invalid/jwks.json', 'http://assistant.example.invalid/oauth/jwks.json', 'https://assistant.example.invalid:8443/oauth/jwks.json', 'https://user@assistant.example.invalid/oauth/jwks.json', 'https://assistant.example.invalid/oauth/jwks.json?x=1', 'https://assistant.example.invalid/oauth/%2e%2e/jwks.json', 'https://assistant.example.invalid/oauth/../jwks.json', 'https://ASSISTANT.example.invalid/oauth/jwks.json', 'not a url', 42]) {
      expect(parseClientDocument(url, { ...doc, jwks_uri: jwksUri }), String(jwksUri)).toBeNull();
    }
    expect(parseClientDocument(url, { ...doc, jwks_uri: undefined })).toBeNull();
    expect(parseClientDocument(url, { ...doc, jwks: { keys: [RSA.jwk] } })).toBeNull();
    expect(parseClientDocument(url, { ...doc, jwks_uri: undefined, jwks: { keys: [] } })).toBeNull();
    expect(parseClientDocument(url, { ...doc, jwks_uri: undefined, jwks: { keys: [{ ...RSA.jwk, d: 'AQAB' }] } })).toBeNull();
    for (const alg of ['ES384', ...(mlDsaAvailable ? ['ML-DSA-87', 'ML-DSA-65'] : [])]) expect(parseClientDocument(url, { ...doc, token_endpoint_auth_signing_alg: alg })?.jwt?.alg).toBe(alg);
    for (const alg of ['HS256', 'none', 'RS512', 'ES512', 'ML-DSA-44', 'EdDSA', 1]) expect(parseClientDocument(url, { ...doc, token_endpoint_auth_signing_alg: alg }), String(alg)).toBeNull();
    // Secrets are never a document's.
    for (const method of ['client_secret_basic', 'client_secret_post', 'client_secret_jwt', 'tls_client_auth']) expect(parseClientDocument(url, { ...doc, token_endpoint_auth_method: method })).toBeNull();
  });

  it('gives its keys through the directory: the document\'s own, or those at its address', async () => {
    let published: unknown = { keys: [RSA.jwk] };
    const directory = new ClientDirectory({
      clients: ['https://assistant.example.invalid/oauth/'],
      now: () => 1_760_000_000_000,
      fetch: async (u) => (u.href === ID ? doc : u.href === JWKS_URI ? published : null),
    });
    const client = (await directory.resolve(ID))!;
    expect(client.auth).toBe('private_key_jwt');
    expect(await directory.keysOf(client, RSA.jwk.kid!)).toEqual([RSA.jwk]);
    published = null;
    expect(await directory.keysOf(client, RSA.jwk.kid!)).toEqual([RSA.jwk]);
    expect(await directory.keysOf({ ...client, jwt: { alg: 'ES256', jwksUri: null, jwks: [EC.jwk] } }, null)).toEqual([EC.jwk]);
  });
});

describe('the client credentials of a token request', () => {
  it('reads the Basic header as RFC 6749 encodes it', () => {
    const basic = (id: string, secret: string) => `Basic ${Buffer.from(`${encodeURIComponent(id)}:${encodeURIComponent(secret)}`).toString('base64')}`;
    expect(basicCredentials(undefined)).toBeUndefined();
    expect(basicCredentials('Bearer x')).toBeUndefined();
    expect(basicCredentials(basic('mcpc_0123', 'a b:c'))).toEqual({ id: 'mcpc_0123', secret: 'a b:c' });
    expect(basicCredentials(`basic ${Buffer.from('mcpc_0123:').toString('base64')}`)).toEqual({ id: 'mcpc_0123', secret: '' });
    expect(basicCredentials('Basic !!!')).toBeNull();
    expect(basicCredentials(`Basic ${Buffer.from('no-colon').toString('base64')}`)).toBeNull();
    expect(basicCredentials(`Basic ${Buffer.from(':secret').toString('base64')}`)).toBeNull();
    expect(basicCredentials(`Basic ${Buffer.from('%E0%A4%A:x').toString('base64')}`)).toBeNull();
  });
});

describe('mcp.json\'s registration', () => {
  const base = { version: 1, clients: ['https://claude.ai/oauth/'] };
  it('is optional, with defaults, and takes only paths of https hosts as prefixes', () => {
    expect(validateMcpConfig(base)).not.toHaveProperty('registration');
    expect(validateMcpConfig({ ...base, registration: { redirectPrefixes: GOOGLE } }).registration).toEqual({ redirectPrefixes: GOOGLE, keepRefreshToken: false, maxClients: 50 });
    expect(validateMcpConfig({ ...base, registration: { redirectPrefixes: GOOGLE, keepRefreshToken: true, maxClients: 5 } }).registration).toEqual({ redirectPrefixes: GOOGLE, keepRefreshToken: true, maxClients: 5 });
    for (const p of GOOGLE) expect(isRedirectPrefix(p), p).toBe(true);
    for (const p of ['https://oauth-redirect.googleusercontent.com/r', 'https://oauth-redirect.googleusercontent.com/', 'https://oauth-redirect.googleusercontent.com', 'http://oauth-redirect.googleusercontent.com/r/', 'https://oauth-redirect.googleusercontent.com:443/r/', 'https://oauth-redirect.googleusercontent.com:8443/r/', 'https://u@oauth-redirect.googleusercontent.com/r/', 'https://oauth-redirect.googleusercontent.com/r/?', 'https://oauth-redirect.googleusercontent.com/r/#', 'https://oauth-redirect.googleusercontent.com/%72/', 'https://oauth-redirect.googleusercontent.com//r/', 'https://oauth-redirect.googleusercontent.com/r//', 'https://oauth-redirect.googleusercontent.com/r/../', 'https://OAUTH-redirect.googleusercontent.com/r/']) {
      expect(isRedirectPrefix(p), p).toBe(false);
      expect(() => validateMcpConfig({ ...base, registration: { redirectPrefixes: [p] } }), p).toThrow(/redirectPrefixes/);
    }
    expect(() => validateMcpConfig({ ...base, registration: { redirectPrefixes: [] } })).toThrow(/redirectPrefixes/);
    expect(() => validateMcpConfig({ ...base, registration: true })).toThrow(/registration/);
    expect(() => validateMcpConfig({ ...base, registration: { redirectPrefixes: GOOGLE, open: true } })).toThrow(/知らない項目/);
    expect(() => validateMcpConfig({ ...base, registration: { redirectPrefixes: GOOGLE, keepRefreshToken: 'yes' } })).toThrow(/keepRefreshToken/);
    expect(() => validateMcpConfig({ ...base, registration: { redirectPrefixes: GOOGLE, maxClients: 0 } })).toThrow(/maxClients/);
  });
});

describe('the registration endpoint\'s registrations', () => {
  let dir: string;
  let now: number;
  const config = (more: Partial<{ maxClients: number; redirectPrefixes: string[] }> = {}) => ({ redirectPrefixes: GOOGLE, keepRefreshToken: true, maxClients: 50, ...more });
  const nobody = () => false;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-mcp-registrations-'));
    now = 1_760_000_000_000;
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('gives an ID and a secret once for a way back under the prefixes, and keeps the digest only', () => {
    const file = path.join(dir, MCP_CLIENTS_FILE);
    const registry = new ClientRegistry(file, { config: config(), now: () => now });
    const answer = registry.register({ client_name: '  合成\u0007 Gemini\u202e ', redirect_uris: [BACK], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], scope: 'mail:read', logo_uri: 'https://example.invalid/x.png' }, nobody);
    expect(answer.status).toBe(201);
    const body = answer.body as Record<string, unknown>;
    expect(body).toMatchObject({ client_name: '合成  Gemini', redirect_uris: [BACK], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'client_secret_basic', client_secret_expires_at: 0, client_id_issued_at: Math.floor(now / 1000) });
    expect(body.client_id).toMatch(/^mcpc_[a-f0-9]{24}$/);
    expect(body.client_secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(body).not.toHaveProperty('logo_uri');
    const client = registry.get(String(body.client_id))!;
    expect(client).toMatchObject({ clientId: body.client_id, host: 'oauth-redirect.googleusercontent.com', name: '合成  Gemini', redirectUris: [BACK], auth: 'client_secret', registered: true });
    expect(secretMatches(String(body.client_secret), client.secretHash!)).toBe(true);
    expect(secretMatches('x'.repeat(43), client.secretHash!)).toBe(false);
    // Kept: the digest, never the secret; read back after a restart.
    expect(readFileSync(file, 'utf8')).not.toContain(String(body.client_secret));
    expect(new ClientRegistry(file, { config: config(), now: () => now }).get(String(body.client_id))).toEqual(client);
    // A public client gets no secret; client_secret_post is a secret method too.
    const open = registry.register({ redirect_uris: [BACK], token_endpoint_auth_method: 'none' }, nobody);
    expect(open.status).toBe(201);
    expect(open.body).not.toHaveProperty('client_secret');
    expect(registry.get(String(open.body.client_id))).toMatchObject({ auth: 'none', name: 'oauth-redirect.googleusercontent.com' });
    expect(registry.register({ redirect_uris: [BACK], token_endpoint_auth_method: 'client_secret_post' }, nobody).body).toHaveProperty('client_secret');
    // Never an ID of another shape, and nothing for an ID not given.
    expect(registry.get('mcpc_0000')).toBeNull();
    expect(registry.get('mcpc_000000000000000000000000')).toBeNull();
  });

  it('refuses ways back that are not under the prefixes, by any spelling', () => {
    const registry = ClientRegistry.memory({ config: config(), now: () => now });
    for (const uri of GOOGLE.map((p) => `${p}synthetic-project`)) expect(registrableRedirect(uri, GOOGLE), uri).toBe(true);
    for (const uri of [
      'https://oauth-redirect.googleusercontent.com.evil.example/r/x',
      'https://evil-oauth-redirect.googleusercontent.com/r/x',
      'https://oauth-redirect.googleusercontent.com/x/r/x',
      'https://oauth-redirect.googleusercontent.com/rx',
      'https://oauth-redirect.googleusercontent.com/r',
      'https://oauth-redirect.googleusercontent.com/r/',
      'http://oauth-redirect.googleusercontent.com/r/x',
      'https://oauth-redirect.googleusercontent.com:8443/r/x',
      'https://oauth-redirect.googleusercontent.com:443/r/x',
      'https://u:p@oauth-redirect.googleusercontent.com/r/x',
      'https://oauth-redirect.googleusercontent.com/r/../a/x',
      'https://oauth-redirect.googleusercontent.com/r/%2e%2e/x',
      'https://oauth-redirect.googleusercontent.com/r/x%2fy',
      'https://oauth-redirect.googleusercontent.com/r/x?y=1',
      'https://oauth-redirect.googleusercontent.com/r/x#y',
      'https://oauth-redirect.googleusercontent.com/r//x',
      'https://oauth-redirect.googleusercontent.com/r/x/',
      `https://oauth-redirect.googleusercontent.com/r${String.fromCharCode(92)}x`,
      'https://OAUTH-REDIRECT.googleusercontent.com/r/x',
      'http://localhost:3000/callback',
      'javascript:alert(1)',
    ]) {
      expect(registrableRedirect(uri, GOOGLE), uri).toBe(false);
      expect(registry.register({ redirect_uris: [uri] }, nobody), uri).toMatchObject({ status: 400, body: { error: 'invalid_redirect_uri' } });
    }
    // One wrong among good ones, none, too many, not a list.
    expect(registry.register({ redirect_uris: [BACK, 'https://evil.example.invalid/r/x'] }, nobody).status).toBe(400);
    expect(registry.register({ redirect_uris: [] }, nobody).status).toBe(400);
    expect(registry.register({ redirect_uris: Array.from({ length: 11 }, (_, i) => `${BACK}${i}`) }, nobody).status).toBe(400);
    expect(registry.register({ redirect_uris: BACK }, nobody).status).toBe(400);
    expect(registry.register([BACK], nobody)).toMatchObject({ status: 400, body: { error: 'invalid_client_metadata' } });
    // Grants, answers and methods this server does not have.
    for (const more of [{ grant_types: ['client_credentials'] }, { grant_types: ['refresh_token'] }, { grant_types: ['authorization_code', 'implicit'] }, { response_types: ['token'] }, { token_endpoint_auth_method: 'private_key_jwt' }, { token_endpoint_auth_method: 'client_secret_jwt' }, { client_name: 42 }]) {
      expect(registry.register({ redirect_uris: [BACK], ...more }, nobody), JSON.stringify(more)).toMatchObject({ status: 400, body: { error: 'invalid_client_metadata' } });
    }
    expect(registry.list()).toEqual([]);
    // A registration made before the prefixes were narrowed is no client then (its ways back under them still are).
    const file = path.join(dir, MCP_CLIENTS_FILE);
    const wide = new ClientRegistry(file, { config: config(), now: () => now });
    const testOnly = String(wide.register({ redirect_uris: ['https://oauth-redirect-test.googleusercontent.com/a/x'] }, nobody).body.client_id);
    const both = String(wide.register({ redirect_uris: ['https://oauth-redirect-test.googleusercontent.com/a/x', BACK] }, nobody).body.client_id);
    const narrow = new ClientRegistry(file, { config: config({ redirectPrefixes: GOOGLE.slice(0, 2) }), now: () => now });
    expect(narrow.get(testOnly)).toBeNull();
    expect(narrow.get(both)?.redirectUris).toEqual([BACK]);
    expect(wide.get(testOnly)).not.toBeNull();
  });

  it('keeps at most maxClients: when full, the oldest never used and not held give way; one used or held never does', () => {
    const registry = ClientRegistry.memory({ config: config({ maxClients: 2 }), now: () => now });
    const idOf = (a: { body: Record<string, unknown> }) => String(a.body.client_id);
    const a = idOf(registry.register({ redirect_uris: [BACK] }, nobody));
    now += 1;
    const b = idOf(registry.register({ redirect_uris: [BACK] }, nobody));
    // a is used (tokens were given to it); b never was. Full: b, never used, gives way at once (not a day later).
    registry.touch(a);
    now += 1;
    const c = registry.register({ redirect_uris: [BACK] }, nobody);
    expect(c).toMatchObject({ status: 201, dropped: [{ clientId: b, why: 'pushed_out' }] });
    expect(registry.list().map((r) => r.clientId)).toEqual([a, idOf(c)]);
    expect(registry.get(b)).toBeNull();
    // c holds a code its member approved (or has a connection): it stays, and with a used: no room.
    expect(registry.register({ redirect_uris: [BACK] }, (id) => id === idOf(c))).toMatchObject({ status: 400, body: { error: 'invalid_client_metadata' } });
    expect(registry.list().map((r) => r.clientId)).toEqual([a, idOf(c)]);
    // Not held any more: the newest registration pushes it out, and so on (each one lives through maxClients others).
    now += 1;
    const d = registry.register({ redirect_uris: [BACK] }, nobody);
    expect(d).toMatchObject({ status: 201, dropped: [{ clientId: idOf(c), why: 'pushed_out' }] });
    expect(registry.list().map((r) => r.clientId)).toEqual([a, idOf(d)]);
    // A registration never used is left after a day and one unused after 30 days, before anything is pushed out.
    now += NEVER_USED_MS;
    const e = registry.register({ redirect_uris: [BACK] }, nobody);
    expect(e).toMatchObject({ status: 201, dropped: [{ clientId: idOf(d), why: 'left' }] });
    now += UNUSED_MS;
    const f = registry.register({ redirect_uris: [BACK] }, (id) => id === a);
    // a has a connection: kept however long it was not used; e, left for 30 days, goes.
    expect(f).toMatchObject({ status: 201, dropped: [{ clientId: idOf(e), why: 'left' }] });
    expect(registry.list().map((r) => r.clientId)).toEqual([a, idOf(f)]);
    now += UNUSED_MS;
    const g = registry.register({ redirect_uris: [BACK] }, nobody);
    expect(g.dropped?.map((x) => [x.clientId, x.why])).toEqual([
      [a, 'unused'],
      [idOf(f), 'left'],
    ]);
    // Not full: nothing is dropped.
    expect(ClientRegistry.memory({ config: config(), now: () => now }).register({ redirect_uris: [BACK] }, nobody)).not.toHaveProperty('dropped');
  });

  it('makes room for maxClients lowered after a restart by pushing out as many as it takes, or none', () => {
    const file = path.join(dir, MCP_CLIENTS_FILE);
    const wide = new ClientRegistry(file, { config: config(), now: () => now });
    const ids: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      now += 1;
      ids.push(String(wide.register({ redirect_uris: [BACK] }, nobody).body.client_id));
    }
    wide.touch(ids[1]!);
    // maxClients 2 with 4 kept (one used): 3 must go to take one more; only 3 are never used and not held.
    const narrow = new ClientRegistry(file, { config: config({ maxClients: 2 }), now: () => now });
    expect(narrow.register({ redirect_uris: [BACK] }, (id) => id === ids[3]).status).toBe(400);
    expect(narrow.list()).toHaveLength(4);
    const made = narrow.register({ redirect_uris: [BACK] }, nobody);
    expect(made.status).toBe(201);
    expect(made.dropped?.map((x) => x.clientId)).toEqual([ids[0], ids[2], ids[3]]);
    expect(narrow.list().map((r) => r.clientId)).toEqual([ids[1], String(made.body.client_id)]);
  });

  it('honours the grants registered: without refresh_token, the client is marked so', () => {
    const registry = ClientRegistry.memory({ config: config(), now: () => now });
    const without = String(registry.register({ redirect_uris: [BACK], grant_types: ['authorization_code'] }, nobody).body.client_id);
    const with_ = String(registry.register({ redirect_uris: [BACK], grant_types: ['authorization_code', 'refresh_token'] }, nobody).body.client_id);
    // Left out: both (2026-12-18. RFC 7591 would read authorization_code alone; Google asks for refresh tokens).
    const omitted = String(registry.register({ redirect_uris: [BACK] }, nobody).body.client_id);
    expect(registry.get(without)).toMatchObject({ noRefreshToken: true });
    expect(registry.get(with_)).not.toHaveProperty('noRefreshToken');
    expect(registry.get(omitted)).not.toHaveProperty('noRefreshToken');
  });

  it('writes a use at most every hour, and uses nothing of a file it cannot read', () => {
    const file = path.join(dir, MCP_CLIENTS_FILE);
    const registry = new ClientRegistry(file, { config: config(), now: () => now });
    const id = String(registry.register({ redirect_uris: [BACK] }, nobody).body.client_id);
    registry.touch(id);
    expect(registry.list()[0]!.lastUsedAt).toBe(now);
    const first = now;
    now += 59 * 60_000;
    registry.touch(id);
    expect(registry.list()[0]!.lastUsedAt).toBe(first);
    now += 60_001;
    registry.touch(id);
    expect(new ClientRegistry(file, { config: config(), now: () => now }).list()[0]!.lastUsedAt).toBe(now);
    writeFileSync(file, '{ not json');
    const errors: string[] = [];
    const original = console.error;
    console.error = (m: string) => errors.push(m);
    try {
      const broken = new ClientRegistry(file, { config: config(), now: () => now });
      expect(broken.unreadable).toBeTruthy();
      expect(broken.get(id)).toBeNull();
      broken.register({ redirect_uris: [BACK] }, nobody);
    } finally {
      console.error = original;
    }
    expect(errors[0]).toMatch(/mcp-clients\.json/);
    expect(readdirSync(dir).filter((n) => n.startsWith(`${MCP_CLIENTS_FILE}.unreadable-`))).toHaveLength(1);
    expect(existsSync(file)).toBe(true);
    expect(new ClientRegistry(file, { config: config(), now: () => now }).list()).toHaveLength(1);
  });

  it('is found through the directory by its ID, never fetched; none while registration is off', async () => {
    const fetched: string[] = [];
    const registry = ClientRegistry.memory({ config: config(), now: () => now });
    const id = String(registry.register({ redirect_uris: [BACK], client_name: '合成 Gemini' }, nobody).body.client_id);
    const fetch = async (u: URL) => {
      fetched.push(u.href);
      return null;
    };
    expect(await new ClientDirectory({ clients: ['https://assistant.example.invalid/oauth/'], fetch, registry }).resolve(id)).toMatchObject({ name: '合成 Gemini', registered: true });
    expect(await new ClientDirectory({ clients: ['https://assistant.example.invalid/oauth/'], fetch }).resolve(id)).toBeNull();
    expect(fetched).toEqual([]);
  });

  it('says without fetching whether the configuration in use still lets a client in', () => {
    const fetched: string[] = [];
    const fetch = async (u: URL) => {
      fetched.push(u.href);
      return null;
    };
    const prefixes = [...GOOGLE];
    const registry = ClientRegistry.memory({ config: { ...config(), redirectPrefixes: prefixes }, now: () => now });
    const id = String(registry.register({ redirect_uris: [BACK] }, nobody).body.client_id);
    const clients = ['https://assistant.example.invalid/oauth/'];
    const directory = new ClientDirectory({ clients, fetch, registry });
    expect(directory.listed(ID)).toBe(true);
    expect(directory.listed(id)).toBe(true);
    // Taken off `clients`; a registration unknown, or no longer under the prefixes; registration gone from mcp.json.
    clients.splice(0, 1, 'https://other.example.invalid/oauth/');
    expect(directory.listed(ID)).toBe(false);
    expect(directory.listed('mcpc_000000000000000000000000')).toBe(false);
    prefixes.splice(0, prefixes.length, 'https://oauth-redirect.googleusercontent.com/a/');
    expect(directory.listed(id)).toBe(false);
    prefixes.push('https://oauth-redirect.googleusercontent.com/r/');
    expect(directory.listed(id)).toBe(true);
    expect(new ClientDirectory({ clients, fetch }).listed(id)).toBe(false);
    expect(fetched).toEqual([]);
  });
});

describe('a connection that keeps its refresh token', () => {
  let now: number;
  const options = () => ({ accessTokenMinutes: 60, connectionDays: 90, now: () => now });
  const input = { discordUserId: '1000000000000001002', accountVersion: 3, clientId: 'mcpc_0123456789abcdef01234567', clientName: '合成 Gemini', clientHost: 'oauth-redirect.googleusercontent.com', scopes: ['mail:read' as const] };
  beforeEach(() => {
    now = 1_760_000_000_000;
  });

  it('gives a new access token and the same refresh token, as often as it is asked, until the connection ends', () => {
    const store = McpConnections.memory(options());
    const made = store.create({ ...input, keepRefresh: true });
    const renew = () => store.refresh(made.refreshToken, input.clientId, () => true, true) as { accessToken: string; refreshToken: string; expiresIn: number };
    const one = renew();
    const two = renew();
    now += REFRESH_GRACE_AND_MORE;
    const three = renew();
    for (const r of [one, two, three]) expect(r.refreshToken).toBe(made.refreshToken);
    expect(new Set([made.accessToken, one.accessToken, two.accessToken, three.accessToken]).size).toBe(4);
    expect(store.byAccessToken(three.accessToken)).toMatchObject({ id: made.connection.id, keepRefresh: true, clientHost: 'oauth-redirect.googleusercontent.com' });
    expect(store.list()).toHaveLength(1);
    // The connection's days still hold.
    now = made.connection.expiresAt;
    expect(store.refresh(made.refreshToken, input.clientId, () => true, true)).toBe('invalid');
  });

  it('is replaced again while mcp.json does not say so, and other connections are replaced as before', () => {
    const store = McpConnections.memory(options());
    const kept = store.create({ ...input, keepRefresh: true });
    const rotated = store.refresh(kept.refreshToken, input.clientId, () => true, false) as { refreshToken: string };
    expect(rotated.refreshToken).not.toBe(kept.refreshToken);
    const plain = store.create({ ...input, clientHost: undefined });
    const next = store.refresh(plain.refreshToken, input.clientId, () => true, true) as { refreshToken: string };
    expect(next.refreshToken).not.toBe(plain.refreshToken);
    // Of no use now: nothing given, nothing ended.
    expect(store.refresh(rotated.refreshToken, input.clientId, () => false, true)).toBe('unusable');
    // Revoked like any other.
    expect(store.revokeByToken(rotated.refreshToken, input.clientId)?.id).toBe(kept.connection.id);
    expect(store.refresh(rotated.refreshToken, input.clientId, () => true, true)).toBe('invalid');
    expect(store.hasClient(input.clientId)).toBe(true);
    store.revokeAllOf(input.discordUserId);
    expect(store.hasClient(input.clientId)).toBe(false);
  });

  it('says, when it ends for a replaced token coming back, that the assistant did not follow the replacement', () => {
    const store = McpConnections.memory(options());
    const kept = store.create({ ...input, keepRefresh: true });
    // mcp.json no longer keeps it (or its client has no secret): replaced at the next renewal.
    const rotated = store.refresh(kept.refreshToken, input.clientId, () => true, false) as { refreshToken: string };
    expect(rotated.refreshToken).not.toBe(kept.refreshToken);
    now += REFRESH_GRACE_AND_MORE;
    expect(store.refresh(kept.refreshToken, input.clientId, () => true, false)).toMatchObject({ ended: { id: kept.connection.id }, why: 'rotation_not_followed' });
    // A connection that never kept its token: a copy, as before.
    const plain = store.create({ ...input });
    store.refresh(plain.refreshToken, input.clientId, () => true, true);
    now += REFRESH_GRACE_AND_MORE;
    expect(store.refresh(plain.refreshToken, input.clientId, () => true, true)).toMatchObject({ ended: { id: plain.connection.id }, why: 'token_reused' });
  });

  it('is kept so in the file, and read back after a restart', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-mcp-keep-'));
    try {
      const file = path.join(dir, 'mcp-connections.json');
      const made = new McpConnections(file, options()).create({ ...input, redirectUri: BACK, keepRefresh: true });
      const again = new McpConnections(file, options());
      const renewed = again.refresh(made.refreshToken, input.clientId, () => true, true) as { refreshToken: string };
      expect(renewed.refreshToken).toBe(made.refreshToken);
      expect(again.list()[0]).toMatchObject({ keepRefresh: true, clientHost: 'oauth-redirect.googleusercontent.com', redirectUri: BACK });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
