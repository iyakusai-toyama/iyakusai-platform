import { generateKeyPairSync, sign } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { isMlDsaAlg, isMlDsaKey, ML_DSA, mlDsaAvailable, mlDsaPublicKey, verifyMlDsa, type MlDsaAlg } from '../../src/server/ml-dsa.js';
import { VECTORS } from '../post-quantum-vectors.js';

const ALGS = Object.keys(ML_DSA) as MlDsaAlg[];
const raw = (s: string) => Buffer.from(s, 'base64url');

describe('ML-DSA names', () => {
  it('knows its three parameter sets and nothing else', () => {
    expect(ALGS.every(isMlDsaAlg)).toBe(true);
    for (const v of ['ML-DSA-88', 'ml-dsa-87', 'toString', '', undefined, null, 87, ['ML-DSA-87']]) expect(isMlDsaAlg(v), String(v)).toBe(false);
  });
});

// Node 26 (the app's image and CI); an older Node has no ML-DSA and the app offers none there.
describe.runIf(mlDsaAvailable)('ML-DSA (FIPS 204) as RFC 9964 has it', () => {
  it.each(ALGS)('checks the RFC\'s example of %s, and not with anything changed', (alg) => {
    const { jwk, jws } = VECTORS.jose[alg];
    const [h, p, s] = jws.split('.') as [string, string, string];
    const key = mlDsaPublicKey(alg, raw(jwk.pub));
    const data = Buffer.from(`${h}.${p}`);
    expect(JSON.parse(raw(h).toString())).toEqual({ alg, kid: jwk.kid });
    expect(verifyMlDsa(alg, data, key, raw(s))).toBe(true);
    expect(verifyMlDsa(alg, Buffer.from(`${h}.${p}x`), key, raw(s))).toBe(false);
    const changed = raw(s);
    changed[100]! ^= 1;
    expect(verifyMlDsa(alg, data, key, changed)).toBe(false);
    expect(verifyMlDsa(alg, data, key, Buffer.concat([raw(s), Buffer.from([0])]))).toBe(false);
    expect(verifyMlDsa(alg, data, key, raw(s).subarray(0, -1))).toBe(false);
  });

  it('keeps each algorithm to its own keys and lengths', () => {
    for (const alg of ALGS) {
      for (const other of ALGS.filter((a) => a !== alg)) {
        const { jwk, jws } = VECTORS.jose[other];
        const [h, p, s] = jws.split('.') as [string, string, string];
        // A good signature of another parameter set, by its own key: not this algorithm's.
        const key = mlDsaPublicKey(other, raw(jwk.pub));
        expect(isMlDsaKey(key, alg)).toBe(false);
        expect(verifyMlDsa(alg, Buffer.from(`${h}.${p}`), key, raw(s))).toBe(false);
        expect(() => mlDsaPublicKey(alg, raw(jwk.pub))).toThrow(`not an ${alg} public key`);
      }
    }
    // Ed25519 signs without a digest too: its key is no ML-DSA key.
    const ed = generateKeyPairSync('ed25519');
    const data = Buffer.from('x');
    expect(verifyMlDsa('ML-DSA-87', data, ed.publicKey, sign(null, data, ed.privateKey))).toBe(false);
  });
});
