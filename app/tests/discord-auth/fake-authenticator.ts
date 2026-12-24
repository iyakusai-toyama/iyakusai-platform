import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import type { AssertionResponse, RegistrationResponse } from '../../src/server/discord-auth/mfa/webauthn.js';
import type { PasskeyCreationOptions, PasskeyRequestOptions } from '../../src/shared/mfa.js';

// A software authenticator for tests: makes passkeys and signs as a browser's would, with keys made here (nothing
// real). Each part can be bent to try the server's checks (origin, RP ID, challenge, counter, signature).

type Cbor = number | string | Buffer | Cbor[] | Map<number | string, Cbor> | boolean | null;

function head(major: number, length: number): Buffer {
  if (length < 24) return Buffer.from([(major << 5) | length]);
  if (length < 256) return Buffer.from([(major << 5) | 24, length]);
  if (length < 65_536) {
    const b = Buffer.alloc(3);
    b[0] = (major << 5) | 25;
    b.writeUInt16BE(length, 1);
    return b;
  }
  const b = Buffer.alloc(5);
  b[0] = (major << 5) | 26;
  b.writeUInt32BE(length, 1);
  return b;
}

export function encodeCbor(value: Cbor): Buffer {
  if (value === null) return Buffer.from([0xf6]);
  if (value === true) return Buffer.from([0xf5]);
  if (value === false) return Buffer.from([0xf4]);
  if (typeof value === 'number') return value >= 0 ? head(0, value) : head(1, -1 - value);
  if (typeof value === 'string') {
    const bytes = Buffer.from(value, 'utf8');
    return Buffer.concat([head(3, bytes.length), bytes]);
  }
  if (Buffer.isBuffer(value)) return Buffer.concat([head(2, value.length), value]);
  if (Array.isArray(value)) return Buffer.concat([head(4, value.length), ...value.map(encodeCbor)]);
  return Buffer.concat([head(5, value.size), ...[...value].flatMap(([k, v]) => [encodeCbor(k), encodeCbor(v)])]);
}

const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest();

export class FakeAuthenticator {
  readonly credentialId = randomBytes(32);
  counter = 0;
  private readonly keys: { publicKey: KeyObject; privateKey: KeyObject };
  userHandle: string | null = null;

  constructor(
    readonly options: { kind?: 'es256' | 'ed25519'; backupEligible?: boolean; counting?: boolean } = {},
  ) {
    this.keys = options.kind === 'ed25519' ? generateKeyPairSync('ed25519') : generateKeyPairSync('ec', { namedCurve: 'P-256' });
  }

  get id(): string {
    return this.credentialId.toString('base64url');
  }

  private coseKey(): Buffer {
    const jwk = this.keys.publicKey.export({ format: 'jwk' }) as { x: string; y?: string };
    if (this.options.kind === 'ed25519') return encodeCbor(new Map<number, Cbor>([[1, 1], [3, -8], [-1, 6], [-2, Buffer.from(jwk.x, 'base64url')]]));
    return encodeCbor(new Map<number, Cbor>([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x, 'base64url')], [-3, Buffer.from(jwk.y!, 'base64url')]]));
  }

  private flags(at: boolean): number {
    return 0x01 | 0x04 | (this.options.backupEligible ? 0x08 : 0) | (at ? 0x40 : 0);
  }

  private counterBytes(): Buffer {
    const b = Buffer.alloc(4);
    b.writeUInt32BE(this.options.counting === false ? 0 : this.counter);
    return b;
  }

  /** navigator.credentials.create() for these options; `bend` changes what goes into the response. */
  register(options: PasskeyCreationOptions, origin: string, bend: { origin?: string; rpId?: string; challenge?: string; type?: string } = {}): RegistrationResponse {
    this.userHandle = options.user.id;
    const clientDataJSON = Buffer.from(JSON.stringify({ type: bend.type ?? 'webauthn.create', challenge: bend.challenge ?? options.challenge, origin: bend.origin ?? origin, crossOrigin: false }));
    const idLength = Buffer.alloc(2);
    idLength.writeUInt16BE(this.credentialId.length);
    const authData = Buffer.concat([sha256(bend.rpId ?? options.rp.id), Buffer.from([this.flags(true)]), this.counterBytes(), Buffer.alloc(16), idLength, this.credentialId, this.coseKey()]);
    const attestationObject = encodeCbor(new Map<string, Cbor>([['fmt', 'none'], ['attStmt', new Map()], ['authData', authData]]));
    return { id: this.id, rawId: this.id, type: 'public-key', response: { clientDataJSON: clientDataJSON.toString('base64url'), attestationObject: attestationObject.toString('base64url'), transports: ['internal'] } };
  }

  /** navigator.credentials.get() for these options; `bend` changes what goes into the response. */
  assert(options: PasskeyRequestOptions, origin: string, bend: { origin?: string; rpId?: string; challenge?: string; type?: string; counter?: number; badSignature?: boolean; userHandle?: string | null; personUnchecked?: boolean } = {}): AssertionResponse {
    this.counter += 1;
    if (bend.counter !== undefined) this.counter = bend.counter;
    const clientDataJSON = Buffer.from(JSON.stringify({ type: bend.type ?? 'webauthn.get', challenge: bend.challenge ?? options.challenge, origin: bend.origin ?? origin, crossOrigin: false }));
    const authData = Buffer.concat([sha256(bend.rpId ?? options.rpId), Buffer.from([this.flags(false) & (bend.personUnchecked ? ~0x04 : 0xff)]), this.counterBytes()]);
    const signed = Buffer.concat([authData, sha256(clientDataJSON)]);
    let signature = this.options.kind === 'ed25519' ? sign(null, signed, this.keys.privateKey) : sign('sha256', signed, this.keys.privateKey);
    if (bend.badSignature) signature = Buffer.from(signature.map((b, i) => (i === signature.length - 1 ? b ^ 1 : b)));
    const userHandle = bend.userHandle === undefined ? this.userHandle : bend.userHandle;
    return {
      id: this.id,
      rawId: this.id,
      type: 'public-key',
      response: { clientDataJSON: clientDataJSON.toString('base64url'), authenticatorData: authData.toString('base64url'), signature: signature.toString('base64url'), userHandle },
    };
  }
}
