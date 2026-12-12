// A small CBOR reader (RFC 8949) for what WebAuthn sends: the attestation object and COSE keys. Definite lengths only,
// integers within the safe range, bounded depth and size; anything else is refused rather than guessed.

export class CborError extends Error {}

export type CborValue = number | bigint | boolean | null | undefined | Buffer | string | CborValue[] | Map<CborKey, CborValue>;
export type CborKey = number | string;

const MAX_DEPTH = 8;
const MAX_ITEMS = 1024;

/** Decodes one item from `bytes` at `offset`; returns it and where the next item starts. */
export function decodeCbor(bytes: Buffer, offset = 0, depth = 0): { value: CborValue; next: number } {
  if (depth > MAX_DEPTH) throw new CborError('too deep');
  if (offset >= bytes.length) throw new CborError('truncated');
  const head = bytes[offset]!;
  const major = head >> 5;
  const info = head & 0x1f;
  let at = offset + 1;
  const need = (n: number) => {
    if (at + n > bytes.length) throw new CborError('truncated');
  };
  let length: number;
  if (info < 24) length = info;
  else if (info === 24) {
    need(1);
    length = bytes[at]!;
    at += 1;
  } else if (info === 25) {
    need(2);
    length = bytes.readUInt16BE(at);
    at += 2;
  } else if (info === 26) {
    need(4);
    length = bytes.readUInt32BE(at);
    at += 4;
  } else if (info === 27) {
    need(8);
    const big = bytes.readBigUInt64BE(at);
    if (big > BigInt(Number.MAX_SAFE_INTEGER)) throw new CborError('too large');
    length = Number(big);
    at += 8;
  } else throw new CborError('indefinite or reserved length');

  switch (major) {
    case 0:
      return { value: length, next: at };
    case 1:
      return { value: -1 - length, next: at };
    case 2:
      need(length);
      return { value: Buffer.from(bytes.subarray(at, at + length)), next: at + length };
    case 3:
      need(length);
      try {
        return { value: new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(at, at + length)), next: at + length };
      } catch {
        throw new CborError('text is not UTF-8');
      }
    case 4: {
      if (length > MAX_ITEMS) throw new CborError('too many items');
      const items: CborValue[] = [];
      for (let i = 0; i < length; i++) {
        const item = decodeCbor(bytes, at, depth + 1);
        items.push(item.value);
        at = item.next;
      }
      return { value: items, next: at };
    }
    case 5: {
      if (length > MAX_ITEMS) throw new CborError('too many items');
      const map = new Map<CborKey, CborValue>();
      for (let i = 0; i < length; i++) {
        const key = decodeCbor(bytes, at, depth + 1);
        if (typeof key.value !== 'number' && typeof key.value !== 'string') throw new CborError('map key');
        if (map.has(key.value)) throw new CborError('duplicate key');
        const value = decodeCbor(bytes, key.next, depth + 1);
        map.set(key.value, value.value);
        at = value.next;
      }
      return { value: map, next: at };
    }
    case 7:
      if (info === 20) return { value: false, next: at };
      if (info === 21) return { value: true, next: at };
      if (info === 22) return { value: null, next: at };
      if (info === 23) return { value: undefined, next: at };
      throw new CborError('unsupported simple value');
    default:
      throw new CborError('unsupported major type');
  }
}

/** Decodes exactly one item filling all of `bytes`. */
export function decodeCborWhole(bytes: Buffer): CborValue {
  const { value, next } = decodeCbor(bytes);
  if (next !== bytes.length) throw new CborError('trailing bytes');
  return value;
}
