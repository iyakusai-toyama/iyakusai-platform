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

const EC = { es256: { alg: -7, crv: 1, curve: 'P-256', hash: 'sha256' }, es384: { alg: -35, crv: 2, curve: 'P-384', hash: 'sha384' } } as const;
const ML_DSA_ALG = { 'ml-dsa-44': -48, 'ml-dsa-65': -49, 'ml-dsa-87': -50 } as const;
export type Kind = keyof typeof EC | keyof typeof ML_DSA_ALG | 'ed25519' | 'rs256';
const isMlDsa = (kind: Kind): kind is keyof typeof ML_DSA_ALG => kind in ML_DSA_ALG;
const isEc = (kind: Kind): kind is keyof typeof EC => kind in EC;

function newKeys(kind: Kind): { publicKey: KeyObject; privateKey: KeyObject } {
  if (isEc(kind)) return generateKeyPairSync('ec', { namedCurve: EC[kind].curve });
  if (kind === 'rs256') return generateKeyPairSync('rsa', { modulusLength: 2048 });
  // @types/node is of Node 22, which has no ML-DSA.
  return generateKeyPairSync(kind as 'ed25519');
}

export class FakeAuthenticator {
  readonly credentialId = randomBytes(32);
  counter = 0;
  readonly kind: Kind;
  private readonly keys: { publicKey: KeyObject; privateKey: KeyObject };
  userHandle: string | null = null;

  constructor(
    readonly options: { kind?: Kind; backupEligible?: boolean; counting?: boolean } = {},
  ) {
    this.kind = options.kind ?? 'es256';
    this.keys = newKeys(this.kind);
  }

  get id(): string {
    return this.credentialId.toString('base64url');
  }

  /** The public key as COSE has it; `bend` replaces, adds or (undefined) takes out members. */
  private coseKey(bend: Record<number, Cbor | undefined> = {}): Buffer {
    const jwk = this.keys.publicKey.export({ format: 'jwk' }) as Record<string, string>;
    const part = (name: string) => Buffer.from(jwk[name]!, 'base64url');
    const { kind } = this;
    const members: [number, Cbor][] = isMlDsa(kind)
      ? [[1, 7], [3, ML_DSA_ALG[kind]], [-1, part('pub')]]
      : isEc(kind)
        ? [[1, 2], [3, EC[kind].alg], [-1, EC[kind].crv], [-2, part('x')], [-3, part('y')]]
        : kind === 'rs256'
          ? [[1, 3], [3, -257], [-1, part('n')], [-2, part('e')]]
          : [[1, 1], [3, -8], [-1, 6], [-2, part('x')]];
    const key = new Map(members);
    for (const [label, value] of Object.entries(bend)) {
      if (value === undefined) key.delete(Number(label));
      else key.set(Number(label), value);
    }
    return encodeCbor(key);
  }

  private sign(data: Buffer, hash: string | null = isEc(this.kind) ? EC[this.kind].hash : this.kind === 'rs256' ? 'sha256' : null): Buffer {
    return sign(hash, data, this.keys.privateKey);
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
  register(options: PasskeyCreationOptions, origin: string, bend: { origin?: string; rpId?: string; challenge?: string; type?: string; cose?: Record<number, Cbor | undefined> } = {}): RegistrationResponse {
    this.userHandle = options.user.id;
    const clientDataJSON = Buffer.from(JSON.stringify({ type: bend.type ?? 'webauthn.create', challenge: bend.challenge ?? options.challenge, origin: bend.origin ?? origin, crossOrigin: false }));
    const idLength = Buffer.alloc(2);
    idLength.writeUInt16BE(this.credentialId.length);
    const authData = Buffer.concat([sha256(bend.rpId ?? options.rp.id), Buffer.from([this.flags(true)]), this.counterBytes(), Buffer.alloc(16), idLength, this.credentialId, this.coseKey(bend.cose)]);
    const attestationObject = encodeCbor(new Map<string, Cbor>([['fmt', 'none'], ['attStmt', new Map()], ['authData', authData]]));
    return { id: this.id, rawId: this.id, type: 'public-key', response: { clientDataJSON: clientDataJSON.toString('base64url'), attestationObject: attestationObject.toString('base64url'), transports: ['internal'] } };
  }

  /** navigator.credentials.get() for these options; `bend` changes what goes into the response. */
  assert(options: PasskeyRequestOptions, origin: string, bend: { origin?: string; rpId?: string; challenge?: string; type?: string; counter?: number; badSignature?: boolean; hash?: string; userHandle?: string | null; personUnchecked?: boolean } = {}): AssertionResponse {
    this.counter += 1;
    if (bend.counter !== undefined) this.counter = bend.counter;
    const clientDataJSON = Buffer.from(JSON.stringify({ type: bend.type ?? 'webauthn.get', challenge: bend.challenge ?? options.challenge, origin: bend.origin ?? origin, crossOrigin: false }));
    const authData = Buffer.concat([sha256(bend.rpId ?? options.rpId), Buffer.from([this.flags(false) & (bend.personUnchecked ? ~0x04 : 0xff)]), this.counterBytes()]);
    const signed = Buffer.concat([authData, sha256(clientDataJSON)]);
    let signature = this.sign(signed, bend.hash);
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
