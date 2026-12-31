import { createPublicKey, verify, type KeyObject } from 'node:crypto';

// ML-DSA (FIPS 204), the post-quantum signature (2026-12-31, docs/post-quantum.md at the repository's root): the ID tokens (oidc/), the
// passkeys (discord-auth/mfa/webauthn.ts) and the assistants' assertions (mcp/client-auth.ts) share what is here.
//
// The names and numbers are RFC 9964's: a JWK is { kty: "AKP", alg, pub }, a COSE key { 1: 7, 3: alg, -1: pub }; the
// signature is over the message itself (no digest first, an empty context). A key says its algorithm itself, so each
// use checks three things agree: the algorithm asked for, the key's own, and the exact lengths of the table below.

export const ML_DSA = {
  'ML-DSA-44': { cose: -48, publicKeyBytes: 1312, signatureBytes: 2420 },
  'ML-DSA-65': { cose: -49, publicKeyBytes: 1952, signatureBytes: 3309 },
  'ML-DSA-87': { cose: -50, publicKeyBytes: 2592, signatureBytes: 4627 },
} as const;

export type MlDsaAlg = keyof typeof ML_DSA;
export const isMlDsaAlg = (v: unknown): v is MlDsaAlg => typeof v === 'string' && Object.hasOwn(ML_DSA, v);

/** Whether a Node key is one of this ML-DSA parameter set (node:crypto calls them 'ml-dsa-87' and so on). */
export const isMlDsaKey = (key: KeyObject, alg: MlDsaAlg): boolean => (key.asymmetricKeyType as string | undefined) === alg.toLowerCase();

/** A raw public key as a Node key. Throws when its length is not the algorithm's, or this Node has no ML-DSA. */
export function mlDsaPublicKey(alg: MlDsaAlg, pub: Buffer): KeyObject {
  if (pub.length !== ML_DSA[alg].publicKeyBytes) throw new Error(`not an ${alg} public key`);
  return createPublicKey({ key: { kty: 'AKP', alg, pub: pub.toString('base64url') }, format: 'jwk' });
}

/** Whether the signature holds. False for a key of another kind or another length of signature. */
export function verifyMlDsa(alg: MlDsaAlg, data: Buffer, key: KeyObject, signature: Buffer): boolean {
  return isMlDsaKey(key, alg) && signature.length === ML_DSA[alg].signatureBytes && verify(null, data, key, signature);
}

/**
 * Whether this Node can do ML-DSA. The image's Node 26 can (its own OpenSSL is 3.5); the oldest Node the app runs on
 * (22.12, package.json) cannot, and there nothing offers it: a passkey it could not check would lock its owner out.
 */
export const mlDsaAvailable: boolean = (() => {
  try {
    return isMlDsaKey(mlDsaPublicKey('ML-DSA-44', Buffer.alloc(ML_DSA['ML-DSA-44'].publicKeyBytes)), 'ML-DSA-44');
  } catch {
    return false;
  }
})();
