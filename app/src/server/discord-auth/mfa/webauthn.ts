import { constants, createHash, createPublicKey, timingSafeEqual, verify, type KeyObject } from 'node:crypto';
import { CborError, decodeCbor, decodeCborWhole, type CborValue } from './cbor.js';

// Passkeys (Web Authentication, Level 2) as a second factor, verified with Node crypto alone. Written here rather than
// taken from a library: the app has few dependencies and does its other protocols the same way (web push, RFC 8291),
// and as a second factor it needs only a small part of the standard:
// - attestation is not checked (the request asks for 'none'): which authenticator it is does not matter here, only that
//   the same key signs each time, so the attestation statement is read past and never trusted;
// - keys: ES256 (-7), RS256 (-257, Windows Hello on some machines offers only this) and EdDSA (-8);
// - every ceremony checks its type, its one-time challenge, the exact origin and the relying party ID's hash, that a
//   person was present (UP), and for a sign-in the signature and the signature counter.

export const COSE_ES256 = -7;
export const COSE_RS256 = -257;
export const COSE_EDDSA = -8;
export const SUPPORTED_ALGORITHMS = [COSE_ES256, COSE_EDDSA, COSE_RS256] as const;

const FLAG_UP = 0x01;
const FLAG_UV = 0x04;
const FLAG_BE = 0x08;
const FLAG_AT = 0x40;
const FLAG_ED = 0x80;

export class WebAuthnError extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

const fail = (reason: string): never => {
  throw new WebAuthnError(reason);
};

/** Who the ceremony must be for: the challenge sent, the page's origin and the relying party ID (its host name). */
export interface Expected {
  challenge: string;
  origin: string;
  rpId: string;
}

const B64URL = /^[A-Za-z0-9_-]*$/;

function fromB64url(value: unknown, what: string, max = 16_384): Buffer {
  if (typeof value !== 'string' || !B64URL.test(value) || value.length > max) fail(`${what}_format`);
  return Buffer.from(value as string, 'base64url');
}

/** Compared as bytes (a string's length is not its bytes': a multi-byte character would make timingSafeEqual throw). */
const sameText = (a: string, b: string) => {
  const x = Buffer.from(a, 'utf8');
  const y = Buffer.from(b, 'utf8');
  return x.length === y.length && timingSafeEqual(x, y);
};

function checkClientData(raw: Buffer, type: 'webauthn.create' | 'webauthn.get', expected: Expected): void {
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
  } catch {
    return fail('client_data_json');
  }
  if (!data || typeof data !== 'object') fail('client_data_json');
  if (data.type !== type) fail('client_data_type');
  if (typeof data.challenge !== 'string' || !sameText(data.challenge, expected.challenge)) fail('challenge');
  if (data.origin !== expected.origin) fail('origin');
  // A ceremony run inside another site's frame is not this page's.
  if (data.crossOrigin === true) fail('cross_origin');
}

interface AuthenticatorData {
  rpIdHash: Buffer;
  flags: number;
  signCount: number;
  credentialId: Buffer | null;
  credentialPublicKey: Map<number | string, CborValue> | null;
}

function parseAuthenticatorData(bytes: Buffer, expectCredential: boolean): AuthenticatorData {
  if (bytes.length < 37) fail('auth_data_short');
  const rpIdHash = bytes.subarray(0, 32);
  const flags = bytes[32]!;
  const signCount = bytes.readUInt32BE(33);
  let at = 37;
  let credentialId: Buffer | null = null;
  let credentialPublicKey: Map<number | string, CborValue> | null = null;
  if (flags & FLAG_AT) {
    if (bytes.length < at + 18) fail('auth_data_short');
    at += 16; // AAGUID: which model it is, not used.
    const idLength = bytes.readUInt16BE(at);
    at += 2;
    if (idLength < 16 || idLength > 1023 || bytes.length < at + idLength) fail('credential_id');
    credentialId = Buffer.from(bytes.subarray(at, at + idLength));
    at += idLength;
    try {
      const key = decodeCbor(bytes, at);
      if (!(key.value instanceof Map)) fail('credential_key');
      credentialPublicKey = key.value as Map<number | string, CborValue>;
      at = key.next;
    } catch (err) {
      if (err instanceof CborError) fail('credential_key');
      throw err;
    }
  }
  if (flags & FLAG_ED) {
    try {
      at = decodeCbor(bytes, at).next;
    } catch (err) {
      if (err instanceof CborError) fail('extensions');
      throw err;
    }
  }
  if (at !== bytes.length) fail('auth_data_trailing');
  if (expectCredential !== (credentialId !== null)) fail(expectCredential ? 'no_credential' : 'unexpected_credential');
  return { rpIdHash: Buffer.from(rpIdHash), flags, signCount, credentialId, credentialPublicKey };
}

function checkRp(data: AuthenticatorData, rpId: string): void {
  const want = createHash('sha256').update(rpId, 'utf8').digest();
  if (!timingSafeEqual(want, data.rpIdHash)) fail('rp_id');
  if (!(data.flags & FLAG_UP)) fail('user_not_present');
}

const bytesOf = (v: CborValue | undefined): Buffer | null => (Buffer.isBuffer(v) ? v : null);

/** A COSE public key (RFC 9053) as a Node key, for the algorithms offered at registration only. */
function coseToKey(cose: Map<number | string, CborValue>): { key: KeyObject; alg: number } {
  const kty = cose.get(1);
  const alg = cose.get(3);
  if (typeof alg !== 'number' || !(SUPPORTED_ALGORITHMS as readonly number[]).includes(alg)) fail('algorithm');
  let key: KeyObject;
  try {
    if (alg === COSE_ES256) {
      const x = bytesOf(cose.get(-2));
      const y = bytesOf(cose.get(-3));
      if (kty !== 2 || cose.get(-1) !== 1 || !x || !y || x.length !== 32 || y.length !== 32) fail('es256_key');
      key = createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: x!.toString('base64url'), y: y!.toString('base64url') }, format: 'jwk' });
    } else if (alg === COSE_EDDSA) {
      const x = bytesOf(cose.get(-2));
      if (kty !== 1 || cose.get(-1) !== 6 || !x || x.length !== 32) fail('eddsa_key');
      key = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: x!.toString('base64url') }, format: 'jwk' });
    } else {
      const n = bytesOf(cose.get(-1));
      const e = bytesOf(cose.get(-2));
      // 2048 to 4096 bits: a larger key would not fit what the account file keeps.
      if (kty !== 3 || !n || !e || n.length < 256 || n.length > 512 || e.length > 8) fail('rs256_key');
      key = createPublicKey({ key: { kty: 'RSA', n: n!.toString('base64url'), e: e!.toString('base64url') }, format: 'jwk' });
    }
  } catch (err) {
    if (err instanceof WebAuthnError) throw err;
    return fail('public_key');
  }
  return { key, alg: alg as number };
}

/** What the browser's navigator.credentials.create() returned, as the page sends it (base64url fields). */
export interface RegistrationResponse {
  id: string;
  rawId: string;
  type: string;
  response: { clientDataJSON: string; attestationObject: string; transports?: unknown };
}

export interface VerifiedRegistration {
  credentialId: string;
  /** SubjectPublicKeyInfo, DER, base64url. */
  publicKey: string;
  alg: number;
  signCount: number;
  /** The authenticator may copy the key to the person's other devices (a synced passkey). */
  backupEligible: boolean;
  userVerified: boolean;
  transports: string[];
}

export function verifyRegistration(input: RegistrationResponse, expected: Expected): VerifiedRegistration {
  if (!input || input.type !== 'public-key' || typeof input.response !== 'object' || input.response === null) fail('shape');
  const rawId = fromB64url(input.rawId, 'raw_id', 2048);
  if (input.id !== input.rawId) fail('id');
  const clientData = fromB64url(input.response.clientDataJSON, 'client_data');
  checkClientData(clientData, 'webauthn.create', expected);
  let attestation: CborValue;
  try {
    attestation = decodeCborWhole(fromB64url(input.response.attestationObject, 'attestation', 65_536));
  } catch (err) {
    if (err instanceof CborError) fail('attestation_cbor');
    throw err;
  }
  if (!(attestation instanceof Map) || typeof attestation.get('fmt') !== 'string' || !Buffer.isBuffer(attestation.get('authData'))) fail('attestation_shape');
  const data = parseAuthenticatorData((attestation as Map<string, CborValue>).get('authData') as Buffer, true);
  checkRp(data, expected.rpId);
  if (!data.credentialId!.equals(rawId)) fail('credential_id_mismatch');
  const { key, alg } = coseToKey(data.credentialPublicKey!);
  const transports = Array.isArray(input.response.transports)
    ? [...new Set((input.response.transports as unknown[]).filter((t): t is string => typeof t === 'string' && /^[a-z-]{1,16}$/.test(t)))].slice(0, 8)
    : [];
  return {
    credentialId: rawId.toString('base64url'),
    publicKey: (key.export({ type: 'spki', format: 'der' }) as Buffer).toString('base64url'),
    alg,
    signCount: data.signCount,
    backupEligible: (data.flags & FLAG_BE) !== 0,
    userVerified: (data.flags & FLAG_UV) !== 0,
    transports,
  };
}

/** What navigator.credentials.get() returned, as the page sends it. */
export interface AssertionResponse {
  id: string;
  rawId: string;
  type: string;
  response: { clientDataJSON: string; authenticatorData: string; signature: string; userHandle?: string | null };
}

export interface StoredCredential {
  credentialId: string;
  publicKey: string;
  alg: number;
  signCount: number;
}

export interface VerifiedAssertion {
  credentialId: string;
  signCount: number;
  backupEligible: boolean;
  userVerified: boolean;
}

export function verifyAssertion(input: AssertionResponse, expected: Expected & { userHandle: string }, stored: StoredCredential): VerifiedAssertion {
  if (!input || input.type !== 'public-key' || typeof input.response !== 'object' || input.response === null) fail('shape');
  if (input.id !== input.rawId || input.rawId !== stored.credentialId) fail('credential');
  const clientData = fromB64url(input.response.clientDataJSON, 'client_data');
  checkClientData(clientData, 'webauthn.get', expected);
  const authData = fromB64url(input.response.authenticatorData, 'auth_data');
  const data = parseAuthenticatorData(authData, false);
  checkRp(data, expected.rpId);
  // A passkey that answers with the account's handle must be this account's (a key of another account is refused).
  const handle = input.response.userHandle;
  if (handle !== undefined && handle !== null && handle !== '' && (typeof handle !== 'string' || !sameText(handle, expected.userHandle))) fail('user_handle');
  const signature = fromB64url(input.response.signature, 'signature', 2048);
  const signed = Buffer.concat([authData, createHash('sha256').update(clientData).digest()]);
  let key: KeyObject;
  try {
    key = createPublicKey({ key: Buffer.from(stored.publicKey, 'base64url'), format: 'der', type: 'spki' });
  } catch {
    return fail('stored_key');
  }
  let ok = false;
  try {
    if (stored.alg === COSE_ES256) ok = verify('sha256', signed, { key, dsaEncoding: 'der' }, signature);
    else if (stored.alg === COSE_RS256) ok = verify('sha256', signed, { key, padding: constants.RSA_PKCS1_PADDING }, signature);
    else if (stored.alg === COSE_EDDSA) ok = verify(null, signed, key, signature);
  } catch {
    ok = false;
  }
  if (!ok) fail('signature');
  // A counter that does not go up from a key that counts means a copy of the key signed (WebAuthn §6.1.1).
  if ((data.signCount !== 0 || stored.signCount !== 0) && data.signCount <= stored.signCount) fail('sign_count');
  return { credentialId: stored.credentialId, signCount: data.signCount, backupEligible: (data.flags & FLAG_BE) !== 0, userVerified: (data.flags & FLAG_UV) !== 0 };
}
