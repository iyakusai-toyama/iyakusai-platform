import { createPublicKey, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { SUPPORTED_ALGORITHMS, verifyAssertion, verifyRegistration, WebAuthnError } from '../../src/server/discord-auth/mfa/webauthn.js';
import { passkeyKey, storedPasskeyKey, validateAccountState, type MfaPasskey } from '../../src/server/discord-auth/store.js';
import { ML_DSA, mlDsaAvailable } from '../../src/server/ml-dsa.js';
import type { PasskeyCreationOptions, PasskeyRequestOptions } from '../../src/shared/mfa.js';
import { VECTORS } from '../post-quantum-vectors.js';
import { FakeAuthenticator, type Kind } from './fake-authenticator.js';
import { MEMBER, register, setup } from './helpers.js';

// The kinds of key a passkey may have (2026-12-31: ML-DSA and ES384 beside the first three), that one is never taken
// for another, and how the added ones are kept. Keys made here, except the standard's own example.

const ORIGIN = 'https://app.example.invalid';
const RP = 'app.example.invalid';
const ALG: Record<Kind, number> = { 'ml-dsa-87': -50, 'ml-dsa-65': -49, 'ml-dsa-44': -48, es384: -35, rs256: -257, es256: -7, ed25519: -8 };
const KINDS = (Object.keys(ALG) as Kind[]).filter((k) => mlDsaAvailable || !k.startsWith('ml-dsa'));

const creation: PasskeyCreationOptions = {
  challenge: randomBytes(32).toString('base64url'),
  rp: { id: RP, name: 'test' },
  user: { id: randomBytes(32).toString('base64url'), name: '21110002', displayName: '合成 太郎' },
  pubKeyCredParams: SUPPORTED_ALGORITHMS.map((alg) => ({ type: 'public-key', alg })),
  excludeCredentials: [],
  authenticatorSelection: { residentKey: 'preferred', userVerification: 'preferred' },
  attestation: 'none',
  timeout: 120_000,
};
const expected = { challenge: creation.challenge, origin: ORIGIN, rpId: RP };
const enroll = (a: FakeAuthenticator, cose?: NonNullable<Parameters<FakeAuthenticator['register']>[2]>['cose']) => verifyRegistration(a.register(creation, ORIGIN, cose ? { cose } : {}), expected);
const reason = (fn: () => unknown) => {
  try {
    fn();
  } catch (err) {
    if (err instanceof WebAuthnError) return err.reason;
    throw err;
  }
  return 'OK';
};
/** A sign-in with the passkey, checked against a key kept as `stored`. */
const signIn = (a: FakeAuthenticator, stored: { publicKey: string; alg: number }, bend: { badSignature?: boolean; hash?: string } = {}) => {
  const get: PasskeyRequestOptions = { challenge: randomBytes(32).toString('base64url'), rpId: RP, allowCredentials: [{ id: a.id, type: 'public-key' }], userVerification: 'preferred', timeout: 120_000 };
  return reason(() => verifyAssertion(a.assert(get, ORIGIN, bend), { challenge: get.challenge, origin: ORIGIN, rpId: RP, userHandle: creation.user.id }, { credentialId: a.id, signCount: 0, publicKey: stored.publicKey, alg: stored.alg }));
};

describe('the kinds of passkey', () => {
  it('offers the post-quantum ones first, then ES384, and still those of today\'s devices', () => {
    expect(SUPPORTED_ALGORITHMS).toEqual([...(mlDsaAvailable ? [-50, -49, -48] : []), -35, -257, -7, -8]);
  });

  it.each(KINDS)('registers a %s passkey and checks its sign-ins', (kind) => {
    const a = new FakeAuthenticator({ kind });
    const reg = enroll(a);
    expect(reg.alg).toBe(ALG[kind]);
    expect(signIn(a, reg)).toBe('OK');
    expect(signIn(a, reg, { badSignature: true })).toBe('signature');
    // Another passkey of the same kind does not pass for it.
    expect(signIn(a, enroll(new FakeAuthenticator({ kind })))).toBe('signature');
  });

  it('checks the standard\'s own example of ES384 (Web Authentication Level 3, §16.8)', () => {
    const { credentialId, registration, authentication } = VECTORS.webauthnEs384;
    const b64 = (hex: string) => Buffer.from(hex, 'hex').toString('base64url');
    const id = b64(credentialId);
    const site = { origin: 'https://example.org', rpId: 'example.org' };
    const reg = verifyRegistration({ id, rawId: id, type: 'public-key', response: { clientDataJSON: b64(registration.clientDataJSON), attestationObject: b64(registration.attestationObject) } }, { ...site, challenge: b64(registration.challenge) });
    expect(reg).toMatchObject({ credentialId: id, alg: -35 });
    const answer = { id, rawId: id, type: 'public-key', response: { clientDataJSON: b64(authentication.clientDataJSON), authenticatorData: b64(authentication.authenticatorData), signature: b64(authentication.signature) } };
    const wanted = { ...site, challenge: b64(authentication.challenge), userHandle: 'x' };
    expect(verifyAssertion(answer, wanted, { credentialId: id, publicKey: reg.publicKey, alg: reg.alg, signCount: 0 })).toMatchObject({ credentialId: id, signCount: 0 });
    expect(reason(() => verifyAssertion(answer, wanted, { credentialId: id, publicKey: reg.publicKey, alg: -7, signCount: 0 }))).toBe('signature');
  });

  it('refuses a key that is not of the algorithm it names', () => {
    const p256 = new FakeAuthenticator({ kind: 'es256' });
    const p384 = new FakeAuthenticator({ kind: 'es384' });
    // ES384 with a P-256 key, ES256 with a P-384 key, and each with the other's curve named.
    expect(reason(() => enroll(p256, { 3: -35 }))).toBe('es384_key');
    expect(reason(() => enroll(p256, { 3: -35, '-1': 2 }))).toBe('es384_key');
    expect(reason(() => enroll(p384, { 3: -7 }))).toBe('es256_key');
    expect(reason(() => enroll(p384, { 3: -7, '-1': 1 }))).toBe('es256_key');
    expect(reason(() => enroll(p384, { '-1': 1 }))).toBe('es384_key');
    expect(reason(() => enroll(p256, { '-1': 2 }))).toBe('es256_key');
    expect(reason(() => enroll(p384, { '-2': Buffer.alloc(47, 1) }))).toBe('es384_key');
    // A point that is not on the curve; no algorithm; ones not offered (ES512, the registry's ESP384).
    expect(reason(() => enroll(p384, { '-2': Buffer.alloc(48, 1) }))).toBe('public_key');
    for (const alg of [undefined, -36, -51, 'ES384']) expect(reason(() => enroll(p384, { 3: alg })), String(alg)).toBe('algorithm');
    expect(reason(() => enroll(p384, { 3: -257 }))).toBe('rs256_key');
  });

  it.runIf(mlDsaAvailable)('refuses an ML-DSA key of another parameter set, length or type, and one with its private part', () => {
    const a = new FakeAuthenticator({ kind: 'ml-dsa-87' });
    const small = new FakeAuthenticator({ kind: 'ml-dsa-65' });
    expect(reason(() => enroll(a, { 3: -49 }))).toBe('ml_dsa_key');
    expect(reason(() => enroll(small, { 3: -50 }))).toBe('ml_dsa_key');
    for (const bytes of [0, ML_DSA['ML-DSA-87'].publicKeyBytes - 1, ML_DSA['ML-DSA-87'].publicKeyBytes + 1]) expect(reason(() => enroll(a, { '-1': Buffer.alloc(bytes, 1) })), String(bytes)).toBe('ml_dsa_key');
    expect(reason(() => enroll(a, { '-1': 'text' }))).toBe('ml_dsa_key');
    for (const kty of [1, 2, 3, undefined]) expect(reason(() => enroll(a, { 1: kty })), String(kty)).toBe('ml_dsa_key');
    expect(reason(() => enroll(a, { '-2': Buffer.alloc(32) }))).toBe('ml_dsa_key');
    // The other kinds' algorithms with an ML-DSA key.
    expect(reason(() => enroll(a, { 3: -35 }))).toBe('es384_key');
    expect(reason(() => enroll(a, { 3: -8 }))).toBe('eddsa_key');
  });

  it('checks a sign-in by the algorithm kept, never by the key alone', () => {
    // A good signature by the very key kept, under every other algorithm: refused.
    for (const kind of KINDS) {
      const a = new FakeAuthenticator({ kind });
      const { publicKey } = enroll(a);
      for (const alg of [...Object.values(ALG).filter((v) => v !== ALG[kind]), 0, -36]) expect(signIn(a, { publicKey, alg }), `${kind} as ${alg}`).toBe('signature');
    }
    // An EC key signs with any hash: the other algorithm's hash does not make it that algorithm's key.
    const p256 = new FakeAuthenticator({ kind: 'es256' });
    const p384 = new FakeAuthenticator({ kind: 'es384' });
    expect(signIn(p384, { publicKey: enroll(p384).publicKey, alg: -7 }, { hash: 'sha256' })).toBe('signature');
    expect(signIn(p256, { publicKey: enroll(p256).publicKey, alg: -35 }, { hash: 'sha384' })).toBe('signature');
  });
});

const PASSKEY: MfaPasskey = { id: 'A'.repeat(43), publicKey: 'A'.repeat(100), alg: -7, signCount: 0, backupEligible: false, transports: [], label: '', createdAt: 1, lastUsedAt: null };

describe('how a passkey\'s key is kept', () => {
  it('keeps the first kinds as before, and the added ones where an older version leaves them', () => {
    for (const alg of [-7, -257, -8]) expect(storedPasskeyKey({ alg, publicKey: 'A'.repeat(100) })).toEqual({ alg, publicKey: 'A'.repeat(100) });
    for (const kind of KINDS.filter((k) => [-35, -48, -49, -50].includes(ALG[k]))) {
      const reg = enroll(new FakeAuthenticator({ kind }));
      const kept = storedPasskeyKey(reg);
      expect(kept.added).toEqual({ alg: ALG[kind], publicKey: reg.publicKey });
      // What the versions before 2026-12-31 ask of these two (or the whole file is refused): and it is no key.
      expect([-7, -257, -8]).toContain(kept.alg);
      expect(kept.publicKey).toMatch(/^[A-Za-z0-9_-]{16,1400}$/);
      expect(() => createPublicKey({ key: Buffer.from(kept.publicKey, 'base64url'), format: 'der', type: 'spki' })).toThrow();
      expect(passkeyKey({ ...PASSKEY, ...kept })).toEqual({ alg: ALG[kind], publicKey: reg.publicKey });
    }
  });

  it('takes a file with them, and refuses one with an unknown algorithm or a key that is not text of a key', async () => {
    const ctx = setup({});
    await register(ctx, MEMBER, '21110002');
    const file = (added: unknown) => {
      const state = ctx.store.read((s) => s) as Parameters<Parameters<typeof ctx.store.transact>[0]>[0];
      const passkey = { ...PASSKEY, ...storedPasskeyKey({ alg: -50, publicKey: 'A'.repeat(3486) }), ...(added === undefined ? {} : { added: added as MfaPasskey['added'] }) };
      state.accounts[MEMBER]!.mfa = { userHandle: 'B'.repeat(43), totp: null, passkeys: [passkey], backupCodes: [], backupCodesAt: null, enrolledAt: 1, devices: [] };
      return () => validateAccountState(state);
    };
    expect(file(undefined)).not.toThrow();
    for (const bad of [null, 'x', {}, { alg: -7, publicKey: 'A'.repeat(100) }, { alg: -36, publicKey: 'A'.repeat(100) }, { alg: -50 }, { alg: -50, publicKey: 'not a key!' }, { alg: -50, publicKey: 'A'.repeat(5000) }]) expect(file(bad), JSON.stringify(bad)?.slice(0, 60)).toThrow();
  });
});
