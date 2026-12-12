import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { CborError, decodeCbor, decodeCborWhole } from '../../src/server/discord-auth/mfa/cbor.js';
import { backupCodeDigest, newBackupCodes, normalizeBackupCode, openSecret, sealSecret } from '../../src/server/discord-auth/mfa/secrets.js';
import { base32Decode, base32Encode, hotp, matchTotp, otpauthUri, totpStep } from '../../src/server/discord-auth/mfa/totp.js';
import { verifyAssertion, verifyRegistration, WebAuthnError } from '../../src/server/discord-auth/mfa/webauthn.js';
import type { PasskeyCreationOptions, PasskeyRequestOptions } from '../../src/shared/mfa.js';
import { encodeCbor, FakeAuthenticator } from './fake-authenticator.js';

// The parts of the second factor on their own: TOTP against RFC 6238, the CBOR reader, the sealing of secrets and
// backup codes, and passkey verification against a software authenticator (keys made in the test).

const RFC_SECRET = Buffer.from('12345678901234567890', 'ascii');

describe('TOTP (RFC 6238, SHA-1)', () => {
  it('gives the RFC test values (last 6 digits of the 8-digit ones)', () => {
    // RFC 6238 Appendix B: T = 59 → 94287082, 1111111109 → 07081804, 1234567890 → 89005924, 2000000000 → 69279037.
    expect(hotp(RFC_SECRET, totpStep(59_000))).toBe('287082');
    expect(hotp(RFC_SECRET, totpStep(1_111_111_109_000))).toBe('081804');
    expect(hotp(RFC_SECRET, totpStep(1_234_567_890_000))).toBe('005924');
    expect(hotp(RFC_SECRET, totpStep(2_000_000_000_000))).toBe('279037');
  });

  it('takes a step either side of now, never one used before', () => {
    const now = 1_760_000_000_000;
    const step = totpStep(now);
    expect(matchTotp(RFC_SECRET, hotp(RFC_SECRET, step), now, -1)).toBe(step);
    expect(matchTotp(RFC_SECRET, hotp(RFC_SECRET, step - 1), now, -1)).toBe(step - 1);
    expect(matchTotp(RFC_SECRET, hotp(RFC_SECRET, step + 1), now, -1)).toBe(step + 1);
    expect(matchTotp(RFC_SECRET, hotp(RFC_SECRET, step - 2), now, -1)).toBeNull();
    // Used once: the same code (and older ones) no longer count.
    expect(matchTotp(RFC_SECRET, hotp(RFC_SECRET, step), now, step)).toBeNull();
    expect(matchTotp(RFC_SECRET, hotp(RFC_SECRET, step - 1), now, step)).toBeNull();
    expect(matchTotp(RFC_SECRET, '12345', now, -1)).toBeNull();
    expect(matchTotp(RFC_SECRET, ` ${hotp(RFC_SECRET, step).slice(0, 3)} ${hotp(RFC_SECRET, step).slice(3)} `, now, -1)).toBe(step);
  });

  it('writes base32 and the otpauth URI an app reads', () => {
    const secret = randomBytes(20);
    expect(base32Decode(base32Encode(secret))!.equals(secret)).toBe(true);
    expect(base32Encode(Buffer.from('foobar'))).toBe('MZXW6YTBOI');
    const uri = new URL(otpauthUri(secret, '医薬祭 統合システム', '21110002'));
    expect(uri.protocol).toBe('otpauth:');
    expect(uri.searchParams.get('secret')).toBe(base32Encode(secret));
    expect(uri.searchParams.get('digits')).toBe('6');
    expect(uri.searchParams.get('period')).toBe('30');
  });
});

describe('CBOR reader', () => {
  it('reads maps, byte strings, negative numbers and nesting', () => {
    const bytes = encodeCbor(new Map<number | string, never>([[1, 2 as never], [-1, 'x' as never], ['k', Buffer.from([1, 2, 3]) as never]]));
    const value = decodeCborWhole(bytes) as Map<number | string, unknown>;
    expect(value.get(1)).toBe(2);
    expect(value.get(-1)).toBe('x');
    expect(value.get('k')).toEqual(Buffer.from([1, 2, 3]));
  });

  it('refuses indefinite lengths, trailing bytes, truncation and duplicate keys', () => {
    expect(() => decodeCbor(Buffer.from([0x5f]))).toThrow(CborError);
    expect(() => decodeCborWhole(Buffer.concat([encodeCbor(1), Buffer.from([0])]))).toThrow(CborError);
    expect(() => decodeCbor(Buffer.from([0x59, 0x01]))).toThrow(CborError);
    expect(() => decodeCbor(Buffer.from([0xa2, 0x01, 0x01, 0x01, 0x02]))).toThrow(CborError);
  });
});

describe('sealed secrets and backup codes', () => {
  it('opens a sealed secret only with the same pepper and account', () => {
    const pepper = randomBytes(32);
    const secret = randomBytes(20);
    const sealed = sealSecret(pepper, '1000000000000001002', secret);
    expect(openSecret(pepper, '1000000000000001002', sealed)!.equals(secret)).toBe(true);
    expect(openSecret(randomBytes(32), '1000000000000001002', sealed)).toBeNull();
    expect(openSecret(pepper, '1000000000000001003', sealed)).toBeNull();
    expect(sealed).not.toContain(base32Encode(secret));
  });

  it('makes ten distinct codes and reads them back however typed', () => {
    const codes = newBackupCodes();
    expect(codes).toHaveLength(10);
    expect(new Set(codes).size).toBe(10);
    const pepper = randomBytes(32);
    const typed = ` ${codes[0]!.toUpperCase().replace('-', ' ')} `;
    expect(backupCodeDigest(pepper, 'a', normalizeBackupCode(typed)!)).toBe(backupCodeDigest(pepper, 'a', normalizeBackupCode(codes[0]!)!));
    expect(normalizeBackupCode('short')).toBeNull();
  });
});

const ORIGIN = 'https://app.example.invalid';
const RP = 'app.example.invalid';
const creation = (challenge = randomBytes(32).toString('base64url')): PasskeyCreationOptions => ({
  challenge,
  rp: { id: RP, name: 'test' },
  user: { id: randomBytes(32).toString('base64url'), name: '21110002', displayName: '合成 太郎' },
  pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
  excludeCredentials: [],
  authenticatorSelection: { residentKey: 'preferred', userVerification: 'preferred' },
  attestation: 'none',
  timeout: 120_000,
});
const request = (id: string, challenge = randomBytes(32).toString('base64url')): PasskeyRequestOptions => ({ challenge, rpId: RP, allowCredentials: [{ id, type: 'public-key' }], userVerification: 'preferred', timeout: 120_000 });
const reason = (fn: () => unknown) => {
  try {
    fn();
  } catch (err) {
    if (err instanceof WebAuthnError) return err.reason;
    throw err;
  }
  return 'OK';
};

describe('passkeys (WebAuthn)', () => {
  for (const kind of ['es256', 'ed25519'] as const) {
    it(`registers a ${kind} passkey and verifies its sign-ins`, () => {
      const authenticator = new FakeAuthenticator({ kind });
      const options = creation();
      const reg = verifyRegistration(authenticator.register(options, ORIGIN), { challenge: options.challenge, origin: ORIGIN, rpId: RP });
      expect(reg.credentialId).toBe(authenticator.id);
      expect(reg.alg).toBe(kind === 'es256' ? -7 : -8);
      const get = request(authenticator.id);
      const out = verifyAssertion(authenticator.assert(get, ORIGIN), { challenge: get.challenge, origin: ORIGIN, rpId: RP, userHandle: options.user.id }, { credentialId: reg.credentialId, publicKey: reg.publicKey, alg: reg.alg, signCount: reg.signCount });
      expect(out.signCount).toBe(1);
    });
  }

  it('refuses a registration for another origin, RP ID, challenge or ceremony', () => {
    const a = new FakeAuthenticator();
    const options = creation();
    const expected = { challenge: options.challenge, origin: ORIGIN, rpId: RP };
    expect(reason(() => verifyRegistration(a.register(options, ORIGIN, { origin: 'https://evil.example.invalid' }), expected))).toBe('origin');
    expect(reason(() => verifyRegistration(a.register(options, ORIGIN, { rpId: 'evil.example.invalid' }), expected))).toBe('rp_id');
    expect(reason(() => verifyRegistration(a.register(options, ORIGIN, { challenge: 'AAAA' }), expected))).toBe('challenge');
    expect(reason(() => verifyRegistration(a.register(options, ORIGIN, { type: 'webauthn.get' }), expected))).toBe('client_data_type');
  });

  it('refuses a sign-in with a wrong signature, a counter that did not go up, another origin or handle', () => {
    const a = new FakeAuthenticator();
    const options = creation();
    const reg = verifyRegistration(a.register(options, ORIGIN), { challenge: options.challenge, origin: ORIGIN, rpId: RP });
    const stored = { credentialId: reg.credentialId, publicKey: reg.publicKey, alg: reg.alg, signCount: 5 };
    const expect_ = (get: PasskeyRequestOptions) => ({ challenge: get.challenge, origin: ORIGIN, rpId: RP, userHandle: options.user.id });
    let get = request(a.id);
    expect(reason(() => verifyAssertion(a.assert(get, ORIGIN, { counter: 9, badSignature: true }), expect_(get), stored))).toBe('signature');
    get = request(a.id);
    expect(reason(() => verifyAssertion(a.assert(get, ORIGIN, { counter: 5 }), expect_(get), stored))).toBe('sign_count');
    get = request(a.id);
    expect(reason(() => verifyAssertion(a.assert(get, ORIGIN, { counter: 9, origin: 'https://app.example.invalid.evil' }), expect_(get), stored))).toBe('origin');
    get = request(a.id);
    expect(reason(() => verifyAssertion(a.assert(get, ORIGIN, { counter: 9, rpId: 'example.invalid' }), expect_(get), stored))).toBe('rp_id');
    get = request(a.id);
    expect(reason(() => verifyAssertion(a.assert(get, ORIGIN, { counter: 9, userHandle: randomBytes(32).toString('base64url') }), expect_(get), stored))).toBe('user_handle');
    get = request(a.id);
    expect(reason(() => verifyAssertion(a.assert(get, ORIGIN, { counter: 9 }), { ...expect_(get), challenge: randomBytes(32).toString('base64url') }, stored))).toBe('challenge');
    get = request(a.id);
    expect(reason(() => verifyAssertion(a.assert(get, ORIGIN, { counter: 9 }), expect_(get), stored))).toBe('OK');
  });

  it('accepts a key that never counts (counter stays 0)', () => {
    const a = new FakeAuthenticator({ counting: false, backupEligible: true });
    const options = creation();
    const reg = verifyRegistration(a.register(options, ORIGIN), { challenge: options.challenge, origin: ORIGIN, rpId: RP });
    expect(reg.backupEligible).toBe(true);
    const get = request(a.id);
    const out = verifyAssertion(a.assert(get, ORIGIN), { challenge: get.challenge, origin: ORIGIN, rpId: RP, userHandle: options.user.id }, { credentialId: reg.credentialId, publicKey: reg.publicKey, alg: reg.alg, signCount: 0 });
    expect(out.signCount).toBe(0);
  });
});

describe('malformed input (review)', () => {
  it('refuses text that is not UTF-8 as a CBOR error', () => {
    expect(() => decodeCbor(Buffer.from([0x62, 0xc3, 0x28]))).toThrow(CborError);
  });

  it('refuses a challenge with multi-byte characters as a wrong challenge', () => {
    const a = new FakeAuthenticator();
    const options = creation('チャレンジ');
    expect(reason(() => verifyRegistration(a.register(options, ORIGIN), { challenge: 'AAAAAAAAAAAAAAA', origin: ORIGIN, rpId: RP }))).toBe('challenge');
  });
});
