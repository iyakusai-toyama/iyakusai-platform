import { execFileSync } from 'node:child_process';
import { createPrivateKey, generateKeyPairSync, type KeyObject } from 'node:crypto';
import { readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ML_DSA, mlDsaAvailable } from '../../src/server/ml-dsa.js';
import { OidcProvider, signJwt } from '../../src/server/oidc/provider.js';
import { loadOidcSecrets, type SigningAlg } from '../../src/server/oidc/secrets.js';
import { basic, CHAIR, freshMember, keysDir, MEMBER, oidcKeys, pkce, readJwt, REDIRECT, secretOf, world } from './oidc-helpers.js';

// How the ID tokens are signed (2026-12-31): by the kind of the key made active, ES256 as before, ES384 or ML-DSA-87
// (post-quantum), and the steps from one to another. Keys made here; synthetic people only.

// Each run of the script is a process of its own, several in a test: slow on a busy machine.
vi.setConfig({ testTimeout: 30_000 });

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const folder = (alg?: SigningAlg) => {
  const dir = keysDir(alg);
  dirs.push(dir);
  return dir;
};
const kids = (dir: string) => readdirSync(path.join(dir, 'signing')).filter((n) => n.endsWith('.pem')).map((n) => n.slice(0, -4));
const pem = (key: KeyObject) => key.export({ format: 'pem', type: 'pkcs8' }).toString();
/** The provider's documents for a folder, as after a start. */
const started = (dir: string) => {
  const secrets = loadOidcSecrets(dir);
  const provider = new OidcProvider({ issuer: 'https://app.example.invalid', secrets } as unknown as ConstructorParameters<typeof OidcProvider>[0]);
  return { secrets, jwks: provider.jwks(), algs: provider.discovery().id_token_signing_alg_values_supported };
};

const KINDS: { alg: SigningAlg; jwk: Record<string, unknown>; members: string[]; signatureBytes: number }[] = [
  { alg: 'ES256', jwk: { kty: 'EC', crv: 'P-256' }, members: ['alg', 'crv', 'kid', 'kty', 'use', 'x', 'y'], signatureBytes: 64 },
  { alg: 'ES384', jwk: { kty: 'EC', crv: 'P-384' }, members: ['alg', 'crv', 'kid', 'kty', 'use', 'x', 'y'], signatureBytes: 96 },
  ...(mlDsaAvailable ? [{ alg: 'ML-DSA-87' as const, jwk: { kty: 'AKP' }, members: ['alg', 'kid', 'kty', 'pub', 'use'], signatureBytes: ML_DSA['ML-DSA-87'].signatureBytes }] : []),
];

describe('the way an ID token is signed', () => {
  it.each(KINDS)('is $alg when the active key is of that kind: discovery, JWKS and token agree', async ({ alg, jwk, members, signatureBytes }) => {
    const w = await world(alg);
    dirs.push(w.dir, w.stateDir);
    expect(w.provider.discovery().id_token_signing_alg_values_supported).toEqual([alg]);
    const { keys } = w.provider.jwks();
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatchObject({ ...jwk, alg, use: 'sig', kid: w.secrets.active.kid });
    // The public members and no other: no `d`, and no `priv` (ML-DSA's seed).
    expect(Object.keys(keys[0]!).sort()).toEqual(members);

    w.siteRoles.set(MEMBER, 'editor', CHAIR, 'now', 0);
    const fresh = await freshMember(w);
    const { verifier, challenge } = pkce();
    const opened = w.provider.authorize({ response_type: 'code', client_id: 'cms', redirect_uri: REDIRECT, scope: 'openid', state: 's', nonce: 'n', code_challenge: challenge, code_challenge_method: 'S256' });
    if (opened.kind !== 'consent') throw new Error(opened.kind);
    const { redirect } = w.provider.approve(opened.requestId, opened.binding, await w.ctx.service.authenticate(fresh.sessionToken));
    const form = new URLSearchParams({ grant_type: 'authorization_code', code: new URL(redirect).searchParams.get('code')!, redirect_uri: REDIRECT, code_verifier: verifier });
    const token = String(w.provider.token(form, basic('cms', secretOf(w.dir, 'cms'))).body.id_token);
    const jwt = readJwt(token, w.provider.jwks());
    expect(jwt.header).toEqual({ alg, typ: 'JWT', kid: w.secrets.active.kid });
    expect(jwt.ok).toBe(true);
    expect(jwt.signatureBytes).toBe(signatureBytes);
    expect(jwt.payload).toMatchObject({ aud: 'cms', nonce: 'n' });
    // The signature is over the header and the claims.
    const [h, , s] = token.split('.');
    expect(readJwt(`${h}.${Buffer.from(JSON.stringify({ ...jwt.payload, aud: 'other' })).toString('base64url')}.${s}`, w.provider.jwks()).ok).toBe(false);
  });

  it.runIf(mlDsaAvailable)('moves from ES256 to ML-DSA-87 by the steps of a key\'s replacement', () => {
    const dir = folder();
    const [old] = kids(dir);
    expect(started(dir)).toMatchObject({ algs: ['ES256'], secrets: { active: { kid: old } } });
    // The new key beside it: published and named by discovery, the old one still signs.
    expect(oidcKeys('add-key', dir)).toContain('ML-DSA-87');
    const next = kids(dir).find((k) => k !== old)!;
    let now = started(dir);
    expect(now.algs).toEqual(['ES256', 'ML-DSA-87']);
    expect(now.jwks.keys.map((k) => k.alg).sort()).toEqual(['ES256', 'ML-DSA-87']);
    expect(readJwt(signJwt({ a: 1 }, now.secrets.active), now.jwks)).toMatchObject({ ok: true, header: { alg: 'ES256', kid: old } });
    const before = signJwt({ a: 1 }, now.secrets.active);
    expect(oidcKeys('activate', dir, next)).toContain(`${next}（ML-DSA-87）`);
    now = started(dir);
    expect(now.algs).toEqual(['ML-DSA-87', 'ES256']);
    expect(readJwt(signJwt({ a: 1 }, now.secrets.active), now.jwks)).toMatchObject({ ok: true, header: { alg: 'ML-DSA-87', kid: next } });
    // A token signed just before is still checked by the old key.
    expect(readJwt(before, now.jwks).ok).toBe(true);
    oidcKeys('remove-key', dir, old!);
    now = started(dir);
    expect(now.algs).toEqual(['ML-DSA-87']);
    expect(now.jwks.keys).toHaveLength(1);
  });

  it('refuses to start with a key of any other kind, active or not', () => {
    const others: [string, KeyObject][] = [
      ['P-521', generateKeyPairSync('ec', { namedCurve: 'P-521' }).privateKey],
      ['secp256k1', generateKeyPairSync('ec', { namedCurve: 'secp256k1' }).privateKey],
      ['RSA', generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey],
      ['Ed25519', generateKeyPairSync('ed25519').privateKey],
      ...(mlDsaAvailable ? (['ml-dsa-44', 'ml-dsa-65'] as const).map((kind): [string, KeyObject] => [kind, generateKeyPairSync(kind as 'ed25519').privateKey]) : []),
    ];
    const dir = folder();
    for (const [name, key] of others) {
      writeFileSync(path.join(dir, 'signing', 'other.pem'), pem(key), { mode: 0o600 });
      expect(() => loadOidcSecrets(dir), name).toThrow('署名の鍵（other）は ML-DSA-87・EC P-384・EC P-256 のどれかにしてください。');
    }
    writeFileSync(path.join(dir, 'signing', 'other.pem'), 'not a key', { mode: 0o600 });
    expect(() => loadOidcSecrets(dir)).toThrow('署名の鍵（other）を読めません。');
  });
});

describe('scripts/oidc-keys.mjs', () => {
  const kindOf = (dir: string, kid: string) => {
    const key = createPrivateKey(readFileSync(path.join(dir, 'signing', `${kid}.pem`), 'utf8'));
    return key.asymmetricKeyDetails?.namedCurve ?? key.asymmetricKeyType;
  };

  it.runIf(mlDsaAvailable)('makes ML-DSA-87 keys unless asked for another', () => {
    const dir = folder('ES384');
    const [first] = kids(dir);
    expect(kindOf(dir, first!)).toBe('secp384r1');
    oidcKeys('add-key', dir);
    expect(kindOf(dir, kids(dir).find((k) => k !== first)!)).toBe('ml-dsa-87');
  });

  it('says its use, and makes nothing, for a way of signing it does not know', () => {
    const dir = folder();
    const before = kids(dir);
    for (const alg of ['RS256', 'ml-dsa-87', 'toString', '']) {
      expect(() => execFileSync(process.execPath, [path.resolve('scripts/oidc-keys.mjs'), 'add-key', dir, '--alg', alg], { stdio: 'pipe' }), alg).toThrow(/使い方/);
    }
    expect(kids(dir)).toEqual(before);
  });
});
